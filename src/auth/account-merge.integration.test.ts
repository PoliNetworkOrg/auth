import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ENTRA_ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const ORIGIN = "http://localhost:35441";
const EVENTS_PORT = 35442;

const mocks = vi.hoisted(() => ({
  graph: vi.fn(),
  names: vi.fn(),
  /** Session tokens Better Auth was asked to delete: the test deletes the rows itself. */
  deletedSessions: [] as string[],
}));

vi.mock("../env", () => {
  const url = new URL(
    process.env.ACCOUNT_MERGE_TEST_DATABASE_URL ??
      "postgresql://postgres:test@localhost:55439/auth_security",
  );
  return {
    env: {
      DB_HOST: url.hostname,
      DB_PORT: Number(url.port),
      DB_USER: url.username,
      DB_PASS: url.password,
      DB_NAME: url.pathname.slice(1),
      BETTER_AUTH_URL: "http://localhost:35441",
      BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
      IDP_ADMIN_USER_IDS: ["merge-root", "merge-configured-admin"],
      PN_ENTRA_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      PN_ENTRA_MEMBER_GROUP_ID: "soci",
      PN_ENTRA_OIDC_ADMIN_GROUP_ID: "admins",
      OAUTH_BACKEND_EVENTS_URL: "http://127.0.0.1:35442/internal/events",
      OAUTH_BACKEND_RESOURCE_URI: "https://backend.polinetwork.test",
    },
  };
});
vi.mock("./membership", () => ({
  checkEntraGroupMember: mocks.graph,
  checkPnGroupStates: vi.fn().mockResolvedValue([]),
  listEntraGroupMembers: vi.fn().mockResolvedValue(null),
  readEntraUserNames: mocks.names,
}));
// Session lookup reads test headers; Better Auth's session deletion deletes the rows. The merge,
// its rules, SQL and transactions are real.
vi.mock("./index", () => {
  return {
    auth: {
      $context: Promise.resolve({
        internalAdapter: {
          deleteSessions: async (tokens: string[]) => {
            mocks.deletedSessions.push(...tokens);
            await db.$client.query(`DELETE FROM session WHERE token = ANY($1)`, [tokens]);
          },
        },
      }),
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get("x-test-user");
          const createdAt = headers.get("x-test-session-created") ?? new Date().toISOString();
          return id ? { user: { id }, session: { createdAt: new Date(createdAt) } } : null;
        },
      },
    },
  };
});
// Signing needs Better Auth's key store; the event's claims are what's under test.
vi.mock("better-auth/plugins/jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("better-auth/plugins/jwt")>()),
  signJWT: async (_ctx: unknown, { payload }: { payload: unknown }) => JSON.stringify(payload),
}));
vi.mock("@tanstack/react-start", async (importOriginal) =>
  (await import("./server-fn-harness")).mockReactStart(await importOriginal()),
);
vi.mock(
  "@tanstack/react-start/server",
  async () => (await import("./server-fn-harness")).startServerMock,
);

import { db } from "../db/index";
import { dispatchAccessChanges, dispatchAccountMerges } from "./access-dispatcher";
import { mergeAccounts, type MergeOffer } from "./account-merge";
import { readIdentitySubject } from "./identity-subject";
import { cancelMerge, confirmMerge, getMergeOffer } from "./merge.functions";
import { resolveSubject } from "./merged-subjects";
import { assignRole, saveRole } from "./rbac-store";
import { callServerFn } from "./server-fn-harness";
import { getUserDetail } from "./user-directory";

const root = "merge-root";
const unique = (name: string) => `merge-${name}-${randomUUID().slice(0, 8)}`;
const databaseUrl = process.env.ACCOUNT_MERGE_TEST_DATABASE_URL;

// The dispatcher reads and drains the whole queue, so this suite owns its database.
describe.skipIf(!databaseUrl)("account merges with PostgreSQL", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const offerIdentifiers: string[] = [];
  let telegramIds = 900_000_000;

  async function person(name = "Person") {
    const id = unique("user");
    await pool.query(
      `INSERT INTO "user" (id, name, email, given_name, family_name)
       VALUES ($1, $2, $1 || '@identity.invalid', $2, '')`,
      [id, name],
    );
    return id;
  }

  async function linked(userId: string, providerId: string, issuer: string, subject: string) {
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [randomUUID(), subject, providerId, issuer, userId],
    );
    return { providerId, accountId: subject };
  }

  const google = (userId: string) =>
    linked(userId, "google", "https://accounts.google.com", unique("google"));

  async function entra(userId: string, names?: { given: string; family: string }) {
    const subject = unique("entra");
    await pool.query(
      `INSERT INTO identity_evidence
         (issuer, subject, provider_id, external_id, states, valid_until,
          given_name, family_name, names_checked_at)
       VALUES ($1, $2, 'pn-entra', $3, '{socio}', now() + interval '1 day', $4, $5, now())`,
      [ENTRA_ISSUER, subject, `${subject}-oid`, names?.given ?? null, names?.family ?? null],
    );
    return linked(userId, "pn-entra", ENTRA_ISSUER, subject);
  }

  async function telegram(userId: string) {
    const subject = unique("telegram");
    const telegramId = String(telegramIds++);
    await pool.query(
      `INSERT INTO identity_evidence (issuer, subject, provider_id, states, valid_until, telegram_id)
       VALUES ('https://oauth.telegram.org', $1, 'telegram', '{}', now() + interval '1 day', $2)`,
      [subject, telegramId],
    );
    await linked(userId, "telegram", "https://oauth.telegram.org", subject);
    return telegramId;
  }

  async function polimi(userId: string) {
    const address = `${unique("student")}@mail.polimi.it`;
    await pool.query(
      `INSERT INTO identity_evidence (issuer, subject, provider_id, states, valid_until)
       VALUES ('https://mail.polimi.it', $1, 'polimi-email', '{student}', now() + interval '30 days')`,
      [address],
    );
    await linked(userId, "polimi-email", "https://mail.polimi.it", address);
    return address;
  }

  async function signedIn(userId: string) {
    const token = unique("token");
    await pool.query(
      `INSERT INTO session (id, token, user_id, expires_at, updated_at)
       VALUES ($1, $2, $3, now() + interval '1 day', now())`,
      [randomUUID(), token, userId],
    );
    return token;
  }

  async function giveRole(userId: string, roleId: string, assignedBy: string) {
    await pool.query(
      `INSERT INTO user_role (user_id, role_id, assigned_by, "assignedAt")
       VALUES ($1, $2, $3, now() - interval '1 day')`,
      [userId, roleId, assignedBy],
    );
  }

  /** An offer as `offerMerge` records it after a link's round-trip. */
  async function offer(
    into: string,
    from: string,
    source: { providerId: string; accountId: string },
    options: { callbackURL?: string; expired?: boolean } = {},
  ) {
    const token = randomUUID().replaceAll("-", "");
    const identifier = `account-merge:${token}`;
    const value: MergeOffer = {
      into,
      from,
      source,
      callbackURL: options.callbackURL ?? "/",
    };
    await pool.query(
      `INSERT INTO verification (id, identifier, value, expires_at)
       VALUES ($1, $2, $3, now() + ($4 || ' minutes')::interval)`,
      [randomUUID(), identifier, JSON.stringify(value), options.expired ? -1 : 10],
    );
    offerIdentifiers.push(identifier);
    return token;
  }

  const exists = async (userId: string) =>
    (await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount === 1;
  const providersOf = async (userId: string) =>
    (
      await pool.query<{ provider_id: string }>(
        `SELECT provider_id FROM account WHERE user_id = $1 ORDER BY provider_id`,
        [userId],
      )
    ).rows.map((row) => row.provider_id);
  const rolesOf = async (userId: string) =>
    (
      await pool.query<{ role_id: string; assigned_by: string }>(
        `SELECT role_id, assigned_by FROM user_role WHERE user_id = $1 ORDER BY role_id`,
        [userId],
      )
    ).rows;

  let teamRole: string;
  let otherRole: string;
  let idpRole: string;

  beforeAll(async () => {
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, $1, $1 || '@identity.invalid')
       ON CONFLICT DO NOTHING`,
      [root],
    );
    teamRole = (await saveRole(root, draft(unique("team")))).id;
    otherRole = (await saveRole(root, draft(unique("other")))).id;
    idpRole = (await saveRole(root, draft(unique("operators"), ["idp:users:read"]))).id;
    await pool.query(`DELETE FROM account_merge_outbox`);
  });

  beforeEach(() => {
    mocks.graph.mockReset().mockResolvedValue(false);
    mocks.names.mockReset().mockResolvedValue(null);
  });

  afterAll(async () => {
    try {
      await pool.query(`DELETE FROM "user" WHERE id LIKE 'merge-%'`);
      await pool.query(`DELETE FROM role WHERE key LIKE 'merge-%'`);
      await pool.query(`DELETE FROM identity_evidence WHERE subject LIKE 'merge-%'`);
      await pool.query(`DELETE FROM oauth_client WHERE client_id LIKE 'merge-%'`);
      await pool.query(`DELETE FROM verification WHERE identifier = ANY($1)`, [offerIdentifiers]);
      await pool.query(`DELETE FROM account_merge_outbox`);
    } finally {
      await Promise.all([pool.end(), db.$client.end()]);
    }
  });

  it("merges a PoliNetwork APS user into a Google user, with everything they hold", async () => {
    // A accepted the invite with Google and got the team role; B is their association account.
    const a = await person("Maria Google");
    await google(a);
    await giveRole(a, teamRole, "assigner-of-a");
    const b = await person("Maria APS");
    const source = await entra(b, { given: "Maria", family: "De Luca" });
    const telegramId = await telegram(b);
    const student = await polimi(b);
    await pool.query(
      `INSERT INTO passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up)
       VALUES ($1, 'key', $2, $1, 0, 'multiDevice', true)`,
      [unique("passkey"), b],
    );
    await giveRole(b, teamRole, "assigner-of-b");
    await giveRole(b, otherRole, "other-assigner");
    const client = unique("client");
    await pool.query(
      `INSERT INTO oauth_client (id, client_id, name, redirect_uris, user_id)
       VALUES ($1, $1, 'B app', ARRAY['https://b.example/cb'], $2)`,
      [client, b],
    );
    const session = await signedIn(b);
    // Someone merged into B before is now A too.
    const earlier = unique("earlier");
    await pool.query(`INSERT INTO merged_subject (subject, into_user_id) VALUES ($1, $2)`, [
      earlier,
      b,
    ]);

    await mergeAccounts(await offer(a, b, source), a);

    expect(await exists(b)).toBe(false);
    expect(await providersOf(a)).toEqual(["google", "pn-entra", "polimi-email", "telegram"]);
    // Evidence follows its accounts: A is now the Telegram user and the student.
    const subject = await readIdentitySubject(a, db);
    expect(subject.telegramId).toBe(telegramId);
    expect(subject.states).toContain("student");
    expect(
      (
        await pool.query(`SELECT 1 FROM account WHERE account_id = $1 AND user_id = $2`, [
          student,
          a,
        ])
      ).rowCount,
    ).toBe(1);
    expect((await pool.query(`SELECT 1 FROM passkey WHERE user_id = $1`, [a])).rowCount).toBe(1);
    // A's own assignment stays as it was; B's other role moves with whoever gave it.
    expect(await rolesOf(a)).toEqual(
      [
        { role_id: teamRole, assigned_by: "assigner-of-a" },
        { role_id: otherRole, assigned_by: "other-assigner" },
      ].sort((x, y) => x.role_id.localeCompare(y.role_id)),
    );
    expect(
      (await pool.query(`SELECT user_id FROM oauth_client WHERE client_id = $1`, [client])).rows[0]
        .user_id,
    ).toBe(a);
    expect(mocks.deletedSessions).toContain(session);
    expect((await pool.query(`SELECT 1 FROM session WHERE user_id = $1`, [b])).rowCount).toBe(0);

    // B and whoever was merged into B resolve to A.
    expect(await resolveSubject(b)).toBe(a);
    expect(await resolveSubject(earlier)).toBe(a);
    expect((await getUserDetail(root, b)).id).toBe(a);
    expect((await getUserDetail(root, a)).mergedIds.sort()).toEqual([b, earlier].sort());
    // A role given to B's old ID lands on A.
    const late = (await saveRole(root, draft(unique("late")))).id;
    await assignRole(root, late, b);
    expect((await rolesOf(a)).map((row) => row.role_id)).toContain(late);

    // A's name rules apply: the association's directory names A now.
    const [names] = (
      await pool.query(
        `SELECT given_name, family_name, name_source, name FROM "user" WHERE id = $1`,
        [a],
      )
    ).rows;
    expect(names).toMatchObject({
      given_name: "Maria",
      family_name: "De Luca",
      name_source: "entra",
      name: "Maria De Luca",
    });

    const [event] = (
      await pool.query(`SELECT from_subject, into_subject FROM account_merge_outbox`)
    ).rows;
    expect(event).toEqual({ from_subject: b, into_subject: a });
    const [audit] = (
      await pool.query(
        `SELECT actor_id, before, after FROM rbac_audit_event
         WHERE operation = 'user.merge' AND target_id = $1`,
        [a],
      )
    ).rows;
    expect(audit.actor_id).toBe(a);
    expect(audit.before).toMatchObject({ from: b, into: a, via: "pn-entra" });
    expect(audit.after).toMatchObject({
      providers: ["pn-entra", "polimi-email", "telegram"],
      passkeys: 1,
      rolesAlreadyHeld: [expect.stringMatching(/^merge-team-/)],
      roles: [expect.stringMatching(/^merge-other-/)],
      applications: [client],
    });
    await pool.query(`DELETE FROM account_merge_outbox`);
  });

  it("merges a Google user into a PoliNetwork APS user", async () => {
    // Signed in with PoliNetwork APS first, then opened an invite with Google.
    const a = await person("Luca Rossi");
    await entra(a);
    await telegram(a);
    const b = await person("luca.r");
    const source = await google(b);
    await giveRole(b, teamRole, root);

    await mergeAccounts(await offer(a, b, source), a);

    expect(await exists(b)).toBe(false);
    expect(await providersOf(a)).toEqual(["google", "pn-entra", "telegram"]);
    expect(await rolesOf(a)).toEqual([{ role_id: teamRole, assigned_by: root }]);
    expect(await resolveSubject(b)).toBe(a);
    await pool.query(`DELETE FROM account_merge_outbox`);
  });

  it.each([
    // Each case: A's accounts, then B's, the first of B's being the login that was linked.
    ["google", [google], [entra, google]],
    ["pn-entra", [entra], [entra]],
    ["telegram", [google, telegram], [entra, telegram]],
    ["polimi-email", [google, polimi], [entra, polimi]],
  ] as const)("refuses when both have a different %s account", async (method, mine, theirs) => {
    const a = await person();
    for (const add of mine) await add(a);
    const b = await person();
    const [first, ...rest] = theirs;
    const source = (await first(b)) as { providerId: string; accountId: string };
    for (const add of rest) await add(b);
    await expect(mergeAccounts(await offer(a, b, source), a)).rejects.toMatchObject({
      status: 409,
      refusal: { code: "duplicate", method },
    });
    expect(await exists(b)).toBe(true);
    // Nothing moved.
    expect(await providersOf(a)).toHaveLength(mine.length);
  });

  it("leaves Master Admins and holders of IdP roles to the IT team", async () => {
    const a = await person();
    await google(a);

    // Configured in IDP_ADMIN_USER_IDS.
    const configured = "merge-configured-admin";
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, $1, $1 || '@identity.invalid')
       ON CONFLICT DO NOTHING`,
      [configured],
    );
    const configuredSource = await entra(configured);
    await expect(
      mergeAccounts(await offer(a, configured, configuredSource), a),
    ).rejects.toMatchObject({ refusal: { code: "privileged" } });

    // Given a role with an idp:* permission.
    const operator = await person();
    const operatorSource = await entra(operator);
    await assignRole(root, idpRole, operator);
    await expect(mergeAccounts(await offer(a, operator, operatorSource), a)).rejects.toMatchObject({
      refusal: { code: "privileged" },
    });

    // In the administrators group, or Graph can't tell.
    const groupAdmin = await person();
    const groupSource = await entra(groupAdmin);
    mocks.graph.mockResolvedValue(true);
    await expect(mergeAccounts(await offer(a, groupAdmin, groupSource), a)).rejects.toMatchObject({
      refusal: { code: "privileged" },
    });
    // Someone else, whose groups nobody has asked about yet.
    mocks.graph.mockResolvedValue(null);
    const unknown = await person();
    const unknownSource = await entra(unknown);
    await expect(mergeAccounts(await offer(a, unknown, unknownSource), a)).rejects.toMatchObject({
      refusal: { code: "unverified" },
    });

    // Holding an idp:* permission through a built-in role, here Socio through the Entra group.
    mocks.graph.mockImplementation(async (groupId: string) => groupId === "soci");
    const socio = await person();
    const socioSource = await entra(socio);
    const permission = await pool.query<{ id: string }>(
      `SELECT id FROM permission WHERE key = 'idp:users:read'`,
    );
    const socioRole = await pool.query<{ id: string }>(`SELECT id FROM role WHERE key = 'socio'`);
    const grant = [socioRole.rows[0]!.id, permission.rows[0]!.id];
    await pool.query(
      `INSERT INTO role_permission (role_id, permission_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      grant,
    );
    try {
      await expect(mergeAccounts(await offer(a, socio, socioSource), a)).rejects.toMatchObject({
        refusal: { code: "privileged" },
      });
    } finally {
      await pool.query(
        `DELETE FROM role_permission WHERE role_id = $1 AND permission_id = $2`,
        grant,
      );
    }

    for (const id of [configured, operator, groupAdmin, unknown, socio])
      expect(await exists(id)).toBe(true);
  });

  it("uses an offer once, only for the user who started the link, while it lasts", async () => {
    const a = await person();
    await google(a);
    const someoneElse = await person();
    const b = await person();
    const source = await entra(b);

    const token = await offer(a, b, source);
    await expect(mergeAccounts(token, someoneElse)).rejects.toMatchObject({ status: 410 });
    await expect(mergeAccounts(token, b)).rejects.toMatchObject({ status: 410 });
    await expect(
      mergeAccounts(await offer(a, b, source, { expired: true }), a),
    ).rejects.toMatchObject({ status: 410 });
    expect(await exists(b)).toBe(true);

    // An offer that runs out while Graph is asked is refused under the lock.
    const late = await offer(a, b, source);
    mocks.graph.mockImplementationOnce(async () => {
      await pool.query(
        `UPDATE verification SET expires_at = now() - interval '1 second' WHERE identifier = $1`,
        [`account-merge:${late}`],
      );
      return false;
    });
    await expect(mergeAccounts(late, a)).rejects.toMatchObject({ status: 410 });
    expect(await exists(b)).toBe(true);

    await mergeAccounts(token, a);
    expect(await exists(b)).toBe(false);
    await expect(mergeAccounts(token, a)).rejects.toMatchObject({ status: 410 });
    await pool.query(`DELETE FROM account_merge_outbox`);
  });

  it("asks for a recent sign-in as the user who started the link", async () => {
    const a = await person();
    await google(a);
    const b = await person();
    const source = await entra(b);
    const token = await offer(a, b, source, {
      callbackURL: "/link?method=pn-entra&client_id=nobody&return_to=https%3A%2F%2Fx.example",
    });
    const call = (user: string | null, created = new Date()) =>
      callServerFn(getMergeOffer, {
        headers: {
          ...(user ? { "x-test-user": user } : {}),
          "x-test-session-created": created.toISOString(),
          Origin: ORIGIN,
        },
        data: { offer: token },
      });

    expect((await call(null)).result).toMatchObject({ status: "reauth" });
    expect((await call(b)).result).toMatchObject({ status: "reauth" });
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    expect((await call(a, old)).result).toMatchObject({ status: "reauth" });
    // An application that isn't registered gets nothing back: the page stays on Auth.
    expect((await call(a)).result).toMatchObject({
      status: "confirm",
      method: "pn-entra",
      app: null,
      returnTo: null,
      preview: { into: { id: a }, from: { id: b }, refusal: null },
    });
    const unknown = { headers: { Origin: ORIGIN }, data: { offer: "x".repeat(20) } };
    expect((await callServerFn(getMergeOffer, unknown)).result).toEqual({
      status: "expired",
    });

    const confirm = (created: Date) =>
      callServerFn(confirmMerge, {
        headers: {
          "x-test-user": a,
          "x-test-session-created": created.toISOString(),
          Origin: ORIGIN,
        },
        data: { offer: token },
      });
    expect((await confirm(old)).status).toBe(403);
    expect(await exists(b)).toBe(true);
    const done = await confirm(new Date());
    expect(done.result).toEqual({
      status: "merged",
      next: "/link?method=pn-entra&client_id=nobody&return_to=https%3A%2F%2Fx.example",
    });
    expect(await exists(b)).toBe(false);
    await pool.query(`DELETE FROM account_merge_outbox`);
  });

  it("withdraws an offer on Not now, and only for the user who started it", async () => {
    const a = await person();
    await google(a);
    const b = await person();
    const token = await offer(a, b, await entra(b));
    const as = (user: string) => ({ headers: { "x-test-user": user, Origin: ORIGIN } });

    // Someone else signed in can neither confirm nor withdraw it.
    expect((await callServerFn(confirmMerge, { ...as(b), data: { offer: token } })).status).toBe(
      403,
    );
    await callServerFn(cancelMerge, { ...as(b), data: { offer: token } });
    expect(
      (await callServerFn(getMergeOffer, { ...as(a), data: { offer: token } })).result,
    ).toMatchObject({ status: "confirm" });

    await callServerFn(cancelMerge, { ...as(a), data: { offer: token } });
    expect(
      (await callServerFn(getMergeOffer, { ...as(a), data: { offer: token } })).result,
    ).toEqual({ status: "expired" });
    expect((await callServerFn(confirmMerge, { ...as(a), data: { offer: token } })).status).toBe(
      410,
    );
    expect(await exists(b)).toBe(true);
  });

  it("explains a refusal instead of failing", async () => {
    const a = await person();
    await google(a);
    await telegram(a);
    const b = await person();
    const source = await entra(b);
    await telegram(b);
    const token = await offer(a, b, source);
    const headers = { "x-test-user": a, Origin: ORIGIN };
    expect(
      (await callServerFn(getMergeOffer, { headers, data: { offer: token } })).result,
    ).toMatchObject({ status: "refused", refusal: { code: "duplicate", method: "telegram" } });
    expect((await callServerFn(confirmMerge, { headers, data: { offer: token } })).result).toEqual({
      status: "refused",
      refusal: { code: "duplicate", method: "telegram" },
    });
  });

  describe("account-merged events", () => {
    let server: Server;
    let accept = false;
    const received: { jti: string; events: Record<string, unknown> }[] = [];

    beforeAll(async () => {
      server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk.toString();
        received.push(JSON.parse(body));
        response.writeHead(accept ? 202 : 503).end();
      });
      await new Promise<void>((resolve) => server.listen(EVENTS_PORT, "127.0.0.1", resolve));
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const event = "https://schemas.polinetwork.org/events/account-merged";
    const due = () => pool.query(`UPDATE account_merge_outbox SET next_attempt_at = now()`);

    it("delivers each merge once, in order, retrying with the same jti", async () => {
      await pool.query(`DELETE FROM account_merge_outbox`);
      await pool.query(`DELETE FROM access_outbox`);
      // B into A, then A into C: the second builds on the first.
      const [a, b, c] = [await person(), await person(), await person()];
      await google(a);
      await mergeAccounts(await offer(a, b, await entra(b)), a);
      const aGoogle = await pool.query<{ providerId: string; accountId: string }>(
        `SELECT provider_id AS "providerId", account_id AS "accountId" FROM account
         WHERE user_id = $1 AND provider_id = 'google'`,
        [a],
      );
      await telegram(c);
      // C has no login of its own here, which doesn't matter to the merge.
      await mergeAccounts(await offer(c, a, aGoogle.rows[0]!), c);
      expect(await resolveSubject(b)).toBe(c);
      const { auth } = await import("./index");
      // The merges changed the snapshot too, but that waits until the receiver heard of them.
      expect((await pool.query(`SELECT 1 FROM access_outbox`)).rowCount).toBeGreaterThan(0);
      expect(await dispatchAccessChanges(auth)).toBe(false);
      expect(received).toHaveLength(0);

      // The receiver is down: the first event fails, and the second waits behind it.
      accept = false;
      await dispatchAccountMerges(auth);
      await due();
      await dispatchAccountMerges(auth);
      expect(received.map((entry) => entry.events[event])).toEqual([
        { from: b, into: a },
        { from: b, into: a },
      ]);
      // A retry is a replay: the same event ID, so the receiver handles it once.
      expect(received[1]!.jti).toBe(received[0]!.jti);

      accept = true;
      await due();
      await dispatchAccountMerges(auth);
      await dispatchAccountMerges(auth);
      expect(received.slice(2).map((entry) => entry.events[event])).toEqual([
        { from: b, into: a },
        { from: a, into: c },
      ]);
      expect(received[2]!.jti).toBe(received[0]!.jti);
      expect(received[3]!.jti).not.toBe(received[0]!.jti);

      // Delivered events are gone: nothing is sent again.
      expect((await pool.query(`SELECT 1 FROM account_merge_outbox`)).rowCount).toBe(0);
      expect(await dispatchAccountMerges(auth)).toBe(false);
      expect(received).toHaveLength(4);

      // Now the access change goes out.
      await pool.query(`UPDATE access_outbox SET next_attempt_at = now()`);
      expect(await dispatchAccessChanges(auth)).toBe(true);
      expect(received[4]!.events).toHaveProperty([
        "https://schemas.polinetwork.org/events/access-changed",
      ]);
    });

    it("lets access changes go ahead once a merge event keeps failing", async () => {
      await pool.query(`DELETE FROM account_merge_outbox`);
      await pool.query(`DELETE FROM access_outbox`);
      const [a, b] = [await person(), await person()];
      await google(a);
      await mergeAccounts(await offer(a, b, await entra(b)), a);
      // A second merge queued behind it is never tried, so it never counts as failing either.
      const [c, d] = [await person(), await person()];
      await google(c);
      await mergeAccounts(await offer(c, d, await entra(d)), c);
      const { auth } = await import("./index");
      // A receiver that doesn't know merge events yet refuses them.
      accept = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        await due();
        await dispatchAccountMerges(auth);
      }
      const before = received.length;
      accept = true;
      await pool.query(`UPDATE access_outbox SET next_attempt_at = now()`);
      expect(await dispatchAccessChanges(auth)).toBe(true);
      expect(received.at(-1)!.events).toHaveProperty([
        "https://schemas.polinetwork.org/events/access-changed",
      ]);
      expect(received.length).toBe(before + 1);
      await pool.query(`DELETE FROM account_merge_outbox`);
    });
  });
});

function draft(key: string, permissions: string[] = []) {
  return { key, name: key, description: "", permissions, parents: [] };
}
