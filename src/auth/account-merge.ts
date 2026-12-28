import { randomBytes, randomUUID } from "node:crypto";
import { and, count, eq, gt, sql } from "drizzle-orm";
import { getOAuthState, isAPIError } from "better-auth/api";
import { db } from "../db/index";
import {
  account,
  accountMergeOutbox,
  identityEvidence,
  mergedSubject,
  oauthClient,
  passkey,
  rbacAuditEvent,
  session,
  studentVerificationSend,
  user,
  userRole,
  verification,
} from "../db/schema";
import { authorizationMutationLock } from "../db/security-lock";
import { env } from "../env";
import { signInEmail } from "./account-overview";
import {
  MERGE_OFFER_TTL_MS,
  duplicateMethod,
  isIdpPermission,
  isMergeSource,
  mergeRefusal,
  type MergeAccount,
  type MergeRefusal,
} from "./account-merge-rules";
import { readCallbackAccount } from "./callback-account";
import { readIdentitySubject, refreshIdentityMembership } from "./identity-subject";
import { checkEntraGroupMember } from "./membership";
import { syncNamesQuietly } from "./name-store";
import { resolveAccess, takesHandAssignments, type RbacCatalog } from "./rbac";
import { RbacError, assignedRoleKeys, readCatalog } from "./rbac-store";
import { entraObjectIds } from "./user-deletion";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, "select">;

/**
 * Merging two users: someone signed in as user **A** links a login method that belongs to user
 * **B**, and confirms on `/merge` that B becomes part of A. They own both: they're signed in as
 * A, and the provider round-trip for B's login just happened. Owning any login method of a user
 * already means being able to sign in as them, so this is as strong as signing in twice.
 *
 * Everything of B moves to A (login methods with the evidence they carry, passkeys, roles,
 * applications), B's sessions end, B's subject becomes an alias of A, B is deleted, and the
 * backend hears about it through an `account-merged` event.
 */

/** The audit operation of a merge, on the surviving user. */
export const MERGE_AUDIT_OPERATION = "user.merge";

/** The `verification` rows that hold an offer, keyed by the token in the merge page's address. */
const OFFER_PREFIX = "account-merge:";

/** What the round-trip proved, and where the link wanted to go next. */
export type MergeOffer = {
  /** User A, who started the link and survives the merge. */
  into: string;
  /** User B, who owned the account and is merged away. */
  from: string;
  /** The account whose round-trip proved ownership of B. */
  source: MergeAccount;
  /** Where the link goes on success (`callbackURL`), as a path on this site. */
  callbackURL: string;
};

function pathOf(value: unknown) {
  if (typeof value !== "string") return "/";
  try {
    const url = new URL(value, env.BETTER_AUTH_URL);
    // `//host/…` would leave the site again once the browser reads it as a path.
    if (url.origin !== new URL(env.BETTER_AUTH_URL).origin || url.pathname.startsWith("//"))
      return "/";
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

type CallbackContext = { context: { returned?: unknown } };

function locationOf(returned: unknown) {
  if (!isAPIError(returned) || returned.statusCode !== 302) return null;
  const headers = (returned as { headers?: unknown }).headers;
  if (headers instanceof Headers) return headers.get("location");
  if (headers && typeof headers === "object" && "location" in headers) {
    const location = (headers as Record<string, unknown>).location;
    return typeof location === "string" ? location : null;
  }
  return null;
}

/**
 * Runs after every provider callback. When a link failed because the account belongs to another
 * user, and that account is a login method, it records an offer and returns the merge page to go
 * to instead. Anything else (a sign-in, a success, Telegram, another error) returns null and
 * goes on as before.
 */
export async function offerMerge(ctx: CallbackContext): Promise<string | null> {
  const location = locationOf(ctx.context.returned);
  if (!location) return null;
  let code: string | null;
  try {
    code = new URL(location, env.BETTER_AUTH_URL).searchParams.get("error");
  } catch {
    return null;
  }
  if (code !== "account_already_linked_to_different_user") return null;
  // Only a link has a user who started it; a sign-in can't hit this error.
  const state = await getOAuthState();
  const into = state?.link?.userId;
  if (!state || typeof into !== "string") return null;
  const source = await readCallbackAccount();
  if (!source || !isMergeSource(source.providerId)) return null;
  const [owner] = await db
    .select({ userId: account.userId })
    .from(account)
    .where(and(eq(account.providerId, source.providerId), eq(account.accountId, source.accountId)));
  if (!owner || owner.userId === into) return null;

  const token = randomBytes(24).toString("base64url");
  const offer: MergeOffer = {
    into,
    from: owner.userId,
    source,
    callbackURL: pathOf(state.callbackURL),
  };
  await db.insert(verification).values({
    id: randomUUID(),
    identifier: `${OFFER_PREFIX}${token}`,
    value: JSON.stringify(offer),
    expiresAt: new Date(Date.now() + MERGE_OFFER_TTL_MS),
  });
  return `/merge?offer=${token}`;
}

function parseOffer(value: string): MergeOffer | null {
  try {
    const offer = JSON.parse(value) as Partial<MergeOffer>;
    if (
      typeof offer.into === "string" &&
      typeof offer.from === "string" &&
      typeof offer.source?.providerId === "string" &&
      typeof offer.source.accountId === "string" &&
      typeof offer.callbackURL === "string"
    )
      return offer as MergeOffer;
  } catch {
    // A row this code didn't write: no offer.
  }
  return null;
}

/** The offer behind `token`, while it lasts, or null. */
export async function readMergeOffer(token: string, reader: Reader = db) {
  const [row] = await reader
    .select({ value: verification.value, expiresAt: verification.expiresAt })
    .from(verification)
    .where(eq(verification.identifier, `${OFFER_PREFIX}${token}`));
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  return parseOffer(row.value);
}

/** Withdraws an offer: after **Not now**, or once it's been used. */
export async function dropMergeOffer(token: string, reader: Pick<typeof db, "delete"> = db) {
  await reader.delete(verification).where(eq(verification.identifier, `${OFFER_PREFIX}${token}`));
}

/**
 * Whether user B holds IdP administration: a configured Master Admin, or someone whose roles
 * carry any `idp:*` permission, whether given by hand or through a built-in role such as
 * Direttivo. Merging them would hand those rights to A without anyone deciding to, so the IT
 * team does it by hand. Group membership comes from the short-lived cache: warm it with
 * `refreshIdentityMembership` first.
 */
async function heldPrivileged(userId: string, catalog: RbacCatalog, reader: Reader) {
  if (env.IDP_ADMIN_USER_IDS.includes(userId)) return true;
  const subject = await readIdentitySubject(userId, reader);
  const held = resolveAccess(catalog, [
    ...(await assignedRoleKeys(userId, catalog, reader)),
    ...subject.roleKeys,
  ]);
  return held.permissions.some(isIdpPermission);
}

/**
 * Whether any of B's PoliNetwork APS accounts is in the administrators group, which makes them a
 * Master Admin. Asked of Graph now, not from a cache; null when it can't answer.
 */
async function adminGroupMember(objectIds: readonly string[]) {
  const groupId = env.PN_ENTRA_OIDC_ADMIN_GROUP_ID;
  if (!groupId) return false;
  for (const objectId of objectIds) {
    const member = await checkEntraGroupMember(groupId, objectId);
    if (member === null) return null;
    if (member) return true;
  }
  return false;
}

/** `fromPrivileged` for `mergeRefusal`: a known privilege wins over an unanswered check. */
function privilegeOf(hand: boolean, group: boolean | null) {
  if (hand || group === true) return true;
  return group;
}

/** What the merge page shows about one of the two users. */
async function describeUser(userId: string, catalog: RbacCatalog, reader: Reader) {
  const [person] = await reader
    .select({ id: user.id, name: user.name, image: user.image, createdAt: user.createdAt })
    .from(user)
    .where(eq(user.id, userId));
  if (!person) return null;
  const [accounts, [passkeys], applications, roles] = await Promise.all([
    reader
      .select({
        providerId: account.providerId,
        accountId: account.accountId,
        idToken: account.idToken,
        email: identityEvidence.email,
        telegramUsername: identityEvidence.telegramUsername,
        validUntil: identityEvidence.validUntil,
      })
      .from(account)
      .leftJoin(
        identityEvidence,
        and(
          eq(account.issuer, identityEvidence.issuer),
          eq(account.accountId, identityEvidence.subject),
          eq(account.providerId, identityEvidence.providerId),
        ),
      )
      .where(eq(account.userId, userId)),
    reader.select({ count: count() }).from(passkey).where(eq(passkey.userId, userId)),
    reader
      .select({ name: oauthClient.name })
      .from(oauthClient)
      .where(eq(oauthClient.userId, userId)),
    reader.select({ roleId: userRole.roleId }).from(userRole).where(eq(userRole.userId, userId)),
  ]);
  const rolesById = new Map(catalog.roles.map((role) => [role.id, role]));
  return {
    id: person.id,
    name: person.name,
    image: person.image,
    createdAt: person.createdAt.toISOString(),
    accounts: accounts.map((entry) => ({
      providerId: entry.providerId,
      accountId: entry.accountId,
      label:
        entry.providerId === "telegram"
          ? entry.telegramUsername
            ? `@${entry.telegramUsername}`
            : null
          : entry.providerId === "polimi-email"
            ? entry.accountId
            : signInEmail(entry.email, entry.idToken),
      /** Until when the evidence proves its state, for a Polimi email (student status). */
      validUntil:
        entry.providerId === "polimi-email" ? (entry.validUntil?.toISOString() ?? null) : null,
    })),
    passkeys: passkeys?.count ?? 0,
    applications: applications.map((entry) => entry.name ?? "Unnamed application"),
    roles: roles.flatMap((entry) => {
      const role = rolesById.get(entry.roleId);
      return role && takesHandAssignments(role)
        ? [{ id: role.id, key: role.key, name: role.name }]
        : [];
    }),
  };
}

export type MergeParty = NonNullable<Awaited<ReturnType<typeof describeUser>>>;

export type MergePreview = {
  into: MergeParty;
  from: MergeParty;
  source: MergeAccount;
  /** Roles of B that A already holds: they aren't added twice. */
  rolesAlreadyHeld: string[];
  refusal: MergeRefusal | null;
};

/** Both users and what would move, or why they can't be merged. Null when either is gone. */
export async function previewMerge(offer: MergeOffer): Promise<MergePreview | null> {
  const catalog = await readCatalog(db);
  const [into, from] = await Promise.all([
    describeUser(offer.into, catalog, db),
    describeUser(offer.from, catalog, db),
  ]);
  if (!into || !from) return null;
  if (!from.accounts.some((entry) => sameAccount(entry, offer.source))) return null;
  await refreshIdentityMembership(offer.from);
  const [hand, group] = await Promise.all([
    heldPrivileged(offer.from, catalog, db),
    entraObjectIds(offer.from, db).then(adminGroupMember),
  ]);
  const held = new Set(into.roles.map((role) => role.id));
  return {
    into,
    from,
    source: offer.source,
    rolesAlreadyHeld: from.roles.filter((role) => held.has(role.id)).map((role) => role.key),
    refusal: mergeRefusal({
      into: into.accounts,
      from: from.accounts,
      fromPrivileged: privilegeOf(hand, group),
    }),
  };
}

function sameAccount(a: MergeAccount, b: MergeAccount) {
  return a.providerId === b.providerId && a.accountId === b.accountId;
}

/** Why a merge was refused, for `/merge` to explain. */
export class MergeRefused extends RbacError {
  constructor(readonly refusal: MergeRefusal) {
    super(409, "These two accounts can't be merged.");
  }
}

async function accountsOf(userId: string, reader: Reader) {
  return reader
    .select({ providerId: account.providerId, accountId: account.accountId })
    .from(account)
    .where(eq(account.userId, userId));
}

/**
 * Merges B into A, as the offer behind `token` says, in one transaction:
 * - B's accounts (with the evidence they carry), passkeys and applications move to A;
 * - B's roles move to A, except those A already holds, each keeping who gave it;
 * - B's subject becomes an alias of A, and the aliases of earlier merges into B follow it;
 * - B's sessions end (with the apps' tokens from them), and B is deleted;
 * - an audit event and an `account-merged` event record it.
 *
 * The rules are checked again inside the transaction, under the same lock as every other change
 * to accounts and roles. `sessionUserId` must be A: the caller checks the session is fresh.
 */
export async function mergeAccounts(token: string, sessionUserId: string) {
  const offer = await readMergeOffer(token);
  if (!offer || offer.into !== sessionUserId)
    throw new RbacError(410, "This merge expired. Link the account again to start over.");
  // Graph is asked before the transaction, like every other check that needs it.
  await refreshIdentityMembership(offer.from).catch(() => undefined);
  const objectIds = await entraObjectIds(offer.from, db);
  const group = await adminGroupMember(objectIds);

  const result = await db.transaction(
    async (tx) => {
      await tx.execute(authorizationMutationLock);
      // Still unexpired now that the lock is held: Graph or the lock may have taken a while.
      const [used] = await tx
        .delete(verification)
        .where(
          and(
            eq(verification.identifier, `${OFFER_PREFIX}${token}`),
            // The column holds UTC without a zone, so compare in the app, as `readMergeOffer` does.
            gt(verification.expiresAt, new Date()),
          ),
        )
        .returning({ id: verification.id });
      if (!used)
        throw new RbacError(410, "This merge expired. Link the account again to start over.");

      // Better Auth links accounts without the lock above. Locking both users' rows makes a link
      // to either wait for the merge (its foreign key check needs the row), so the accounts read
      // next are the ones that move, and B's are the ones whose privilege was checked.
      const [into, from] = await Promise.all([
        tx.select({ id: user.id }).from(user).where(eq(user.id, offer.into)).for("update"),
        tx
          .select({ id: user.id, createdAt: user.createdAt })
          .from(user)
          .where(eq(user.id, offer.from))
          .for("update"),
      ]);
      if (!into[0] || !from[0])
        throw new RbacError(410, "One of the two accounts no longer exists.");
      const [intoAccounts, fromAccounts] = await Promise.all([
        accountsOf(offer.into, tx),
        accountsOf(offer.from, tx),
      ]);
      if (!fromAccounts.some((entry) => sameAccount(entry, offer.source)))
        throw new RbacError(410, "That login no longer belongs to the other account.");
      // An Entra account linked to B while Graph was being asked hasn't been checked.
      if ((await entraObjectIds(offer.from, tx)).join(" ") !== objectIds.join(" "))
        throw new RbacError(409, "The other account changed while checking. Try again.");
      const catalog = await readCatalog(tx);
      const refusal = mergeRefusal({
        into: intoAccounts,
        from: fromAccounts,
        fromPrivileged: privilegeOf(await heldPrivileged(offer.from, catalog, tx), group),
      });
      if (refusal) throw new MergeRefused(refusal);

      await tx.execute(sql`select set_config('polinetwork.actor_id', ${offer.into}, true)`);
      const moved = await moveEverything(tx, catalog, offer.from, offer.into);
      // Better Auth links accounts without this lock, so one may have reached B after the check:
      // check what A ended up with, and that nothing of B's was left behind.
      const duplicate = duplicateMethod(await accountsOf(offer.into, tx));
      if (duplicate) throw new MergeRefused({ code: "duplicate", method: duplicate });
      if ((await accountsOf(offer.from, tx)).length)
        throw new RbacError(409, "The other account changed while merging. Try again.");

      // Earlier merges into B now resolve to A, then B itself does.
      await tx
        .update(mergedSubject)
        .set({ intoUserId: offer.into })
        .where(eq(mergedSubject.intoUserId, offer.from));
      await tx.insert(mergedSubject).values({ subject: offer.from, intoUserId: offer.into });
      await tx.insert(accountMergeOutbox).values({
        eventId: `account-merged-${randomUUID()}`,
        fromSubject: offer.from,
        intoSubject: offer.into,
      });
      await tx.insert(rbacAuditEvent).values({
        id: randomUUID(),
        actorId: offer.into,
        operation: MERGE_AUDIT_OPERATION,
        targetId: offer.into,
        // Identifiers and kinds only: what the person's other audit entries already hold.
        before: {
          from: offer.from,
          into: offer.into,
          fromCreatedAt: from[0].createdAt.toISOString(),
          via: offer.source.providerId,
        },
        after: moved,
      });

      // Through Better Auth's adapter, like a deletion, so the OAuth provider's hooks revoke the
      // apps' tokens from those sessions. It commits on its own: a merge that fails after this
      // leaves B signed out but not merged, which is the safe direction.
      const sessions = await tx
        .select({ token: session.token })
        .from(session)
        .where(eq(session.userId, offer.from));
      if (sessions.length) {
        const { auth } = await import("./index");
        const context = await auth.$context;
        await context.internalAdapter.deleteSessions(sessions.map((entry) => entry.token));
      }
      // Refresh tokens, consents and anything else of B's left go with it.
      await tx.delete(user).where(eq(user.id, offer.from));
      return { offer, moved };
    },
    { isolationLevel: "read committed" },
  );
  // A's name rules apply from now on: a PoliNetwork APS account that came from B sets A's names.
  await syncNamesQuietly(offer.into);
  return result;
}

/** Moves B's accounts, passkeys, roles and applications to A. Returns what moved. */
async function moveEverything(tx: Transaction, catalog: RbacCatalog, from: string, into: string) {
  const roleKeys = new Map(catalog.roles.map((role) => [role.id, role.key]));
  const [fromRoles, intoRoles] = await Promise.all([
    tx
      .select({
        roleId: userRole.roleId,
        assignedBy: userRole.assignedBy,
        assignedAt: userRole.assignedAt,
      })
      .from(userRole)
      .where(eq(userRole.userId, from)),
    tx.select({ roleId: userRole.roleId }).from(userRole).where(eq(userRole.userId, into)),
  ]);
  const held = new Set(intoRoles.map((row) => row.roleId));
  const added = fromRoles.filter((row) => !held.has(row.roleId));
  if (added.length)
    await tx.insert(userRole).values(added.map((row) => ({ ...row, userId: into })));

  const accounts = await tx
    .update(account)
    .set({ userId: into })
    .where(eq(account.userId, from))
    .returning({ providerId: account.providerId });
  const passkeys = await tx
    .update(passkey)
    .set({ userId: into })
    .where(eq(passkey.userId, from))
    .returning({ id: passkey.id });
  const applications = await tx
    .update(oauthClient)
    .set({ userId: into })
    .where(eq(oauthClient.userId, from))
    .returning({ clientId: oauthClient.clientId });
  // Codes sent to B still count toward A's daily limit.
  await tx
    .update(studentVerificationSend)
    .set({ userId: into })
    .where(eq(studentVerificationSend.userId, from));

  const key = (roleId: string) => roleKeys.get(roleId) ?? roleId;
  return {
    providers: accounts.map((entry) => entry.providerId).sort(),
    passkeys: passkeys.length,
    roles: added.map((row) => key(row.roleId)).sort(),
    rolesAlreadyHeld: fromRoles
      .filter((row) => held.has(row.roleId))
      .map((row) => key(row.roleId))
      .sort(),
    applications: applications.map((entry) => entry.clientId).sort(),
  };
}
