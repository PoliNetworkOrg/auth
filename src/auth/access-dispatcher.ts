import { signJWT } from "better-auth/plugins/jwt";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { accessOutbox, accountMergeOutbox } from "../db/schema";
import { env } from "../env";
import type { auth } from "./index";
import { jwtOptions } from "./jwt-options";

type Auth = typeof auth;
const EVENT = "https://schemas.polinetwork.org/events/access-changed";
/** One user merged into another (`src/auth/account-merge.ts`): `{ from, into }`, both subjects. */
export const ACCOUNT_MERGED_EVENT = "https://schemas.polinetwork.org/events/account-merged";
/**
 * How many times a merge event is tried before access changes stop waiting for it. A merge
 * also changes the access snapshot (A gains B's roles, B disappears), and a receiver should
 * usually hear of the merge first, so it can repoint what it keys on B before it reads a snapshot
 * without B. Not always: its scheduled poll can read the snapshot before any event arrives. A receiver that keeps refusing the event (one that doesn't know it yet) must not
 * hold every access change back, so after about a minute of retries they go ahead.
 */
export const MERGE_PRIORITY_ATTEMPTS = 5;
// Longer than signing plus the request timeout, so a crashed sender's rows are retried.
const LEASE = sql`now() + interval '30 seconds'`;

/** Claims due rows under a lease and commits, so no lock or connection is held while sending. */
async function claimAccessChanges() {
  return db.transaction(async (transaction) => {
    const rows = await transaction
      .select({ id: accessOutbox.id, attempts: accessOutbox.attempts })
      .from(accessOutbox)
      .where(
        and(eq(accessOutbox.projection, "backend"), lte(accessOutbox.nextAttemptAt, sql`now()`)),
      )
      .orderBy(asc(accessOutbox.id))
      .limit(1_000)
      .for("update", { skipLocked: true });
    if (!rows.length) return null;
    const ids = rows.map((row) => row.id);
    await transaction
      .update(accessOutbox)
      .set({ attempts: sql`${accessOutbox.attempts} + 1`, nextAttemptAt: LEASE })
      .where(inArray(accessOutbox.id, ids));
    return { ids, attempts: Math.max(...rows.map((row) => row.attempts)) + 1 };
  });
}

/**
 * Signs one Security Event Token (RFC 8417) for the backend and posts it to its events endpoint.
 * True only when the backend accepted it (202); anything else is retried later.
 */
async function deliverEvent(
  identityProvider: Auth,
  eventId: string,
  events: Record<string, Record<string, unknown>>,
) {
  const endpoint = env.OAUTH_BACKEND_EVENTS_URL;
  const audience = env.OAUTH_BACKEND_RESOURCE_URI;
  if (!endpoint || !audience) return false;
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = await signJWT(
      { context: await identityProvider.$context } as Parameters<typeof signJWT>[0],
      {
        options: jwtOptions,
        payload: {
          iss: new URL("/api/auth", env.BETTER_AUTH_URL).href,
          aud: audience,
          jti: eventId,
          iat: now,
          exp: now + 60,
          events,
        },
        header: { typ: "secevent+jwt" },
        signingAlgorithm: "EdDSA",
      },
    );
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/secevent+jwt" },
      body: token,
      signal: AbortSignal.timeout(8_000),
    });
    return response.status === 202;
  } catch {
    // A missing receiver, timeout, or signing error leaves the work durable for retry.
    return false;
  }
}

/** The wait before attempt `attempts + 1`, as an SQL timestamp. */
function retryAfter(attempts: number) {
  const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6));
  return sql`now() + interval '${sql.raw(String(delay))} milliseconds'`;
}

/**
 * Whether a merge event is still being tried, and access changes should wait behind it. Only the
 * oldest merge is ever sent (`dispatchAccountMerges`), so only its attempts count: the ones
 * queued behind it never gain any while it keeps failing.
 */
async function mergeEventsFirst() {
  const [oldest] = await db
    .select({ attempts: accountMergeOutbox.attempts })
    .from(accountMergeOutbox)
    .orderBy(asc(accountMergeOutbox.seq))
    .limit(1);
  return !!oldest && oldest.attempts < MERGE_PRIORITY_ATTEMPTS;
}

/** Sends one event for every claimed row; competing IdP instances claim disjoint rows. */
export async function dispatchAccessChanges(identityProvider: Auth): Promise<boolean> {
  const endpoint = env.OAUTH_BACKEND_EVENTS_URL;
  const audience = env.OAUTH_BACKEND_RESOURCE_URI;
  if (!endpoint || !audience) return false;
  if (await mergeEventsFirst()) return false;
  const claimed = await claimAccessChanges();
  if (!claimed) return false;

  const { ids, attempts } = claimed;
  const eventId = `access-${ids[0]}`;
  const delivered = await deliverEvent(identityProvider, eventId, {
    [EVENT]: { projection: "backend" },
  });

  const pending = and(eq(accessOutbox.projection, "backend"), eq(accessOutbox.attempts, 0));
  if (delivered) {
    await db.transaction(async (transaction) => {
      await transaction.delete(accessOutbox).where(inArray(accessOutbox.id, ids));
      // Changes queued during delivery waited behind its lease; announce them now.
      await transaction
        .update(accessOutbox)
        .set({ nextAttemptAt: sql`now()` })
        .where(pending);
    });
    return true;
  }

  const retryAt = retryAfter(attempts);
  const [kept, ...merged] = ids;
  await db.transaction(async (transaction) => {
    // Every row announces the same projection, so one retry covers them all.
    if (merged.length)
      await transaction.delete(accessOutbox).where(inArray(accessOutbox.id, merged));
    await transaction
      .update(accessOutbox)
      .set({ attempts, nextAttemptAt: retryAt })
      .where(eq(accessOutbox.id, kept!));
    await transaction
      .update(accessOutbox)
      .set({ nextAttemptAt: sql`greatest(${accessOutbox.nextAttemptAt}, ${retryAt})` })
      .where(pending);
  });
  console.warn("Access-change delivery deferred.", { eventId, attempts });
  return true;
}

/**
 * Sends the oldest `account-merged` event, if it's due. Merges go out one at a time, in the order
 * they happened, and a failed one holds back the later ones: a merge of A into C must not reach
 * the backend before the merge of B into A it builds on. The row is claimed under a lease, so
 * competing IdP instances never send the same event at once; a retry sends the same `jti`.
 */
export async function dispatchAccountMerges(identityProvider: Auth): Promise<boolean> {
  if (!env.OAUTH_BACKEND_EVENTS_URL || !env.OAUTH_BACKEND_RESOURCE_URI) return false;
  const claimed = await db.transaction(async (transaction) => {
    const [row] = await transaction
      .select({
        seq: accountMergeOutbox.seq,
        eventId: accountMergeOutbox.eventId,
        fromSubject: accountMergeOutbox.fromSubject,
        intoSubject: accountMergeOutbox.intoSubject,
        attempts: accountMergeOutbox.attempts,
        // The database's clock, like the leases: replicas' clocks may disagree.
        due: sql<boolean>`${accountMergeOutbox.nextAttemptAt} <= now()`,
      })
      .from(accountMergeOutbox)
      .orderBy(asc(accountMergeOutbox.seq))
      .limit(1)
      .for("update", { skipLocked: true });
    // Another instance holds the oldest row, or it isn't due: nothing to send now. Checking the
    // oldest row rather than the oldest due one keeps the order.
    if (!row || !row.due) return null;
    const [oldest] = await transaction
      .select({ seq: accountMergeOutbox.seq })
      .from(accountMergeOutbox)
      .orderBy(asc(accountMergeOutbox.seq))
      .limit(1);
    if (oldest?.seq !== row.seq) return null;
    await transaction
      .update(accountMergeOutbox)
      .set({ attempts: sql`${accountMergeOutbox.attempts} + 1`, nextAttemptAt: LEASE })
      .where(eq(accountMergeOutbox.seq, row.seq));
    return { ...row, attempts: row.attempts + 1 };
  });
  if (!claimed) return false;

  const delivered = await deliverEvent(identityProvider, claimed.eventId, {
    [ACCOUNT_MERGED_EVENT]: { from: claimed.fromSubject, into: claimed.intoSubject },
  });
  if (delivered) {
    await db.delete(accountMergeOutbox).where(eq(accountMergeOutbox.seq, claimed.seq));
    return true;
  }
  await db
    .update(accountMergeOutbox)
    .set({ nextAttemptAt: retryAfter(claimed.attempts) })
    .where(eq(accountMergeOutbox.seq, claimed.seq));
  console.warn("Account-merge delivery deferred.", {
    eventId: claimed.eventId,
    attempts: claimed.attempts,
  });
  return true;
}

/** Called once by the production server after auth has been configured. */
export function startAccessDispatcher(identityProvider: Auth) {
  if (!env.OAUTH_BACKEND_EVENTS_URL || !env.OAUTH_BACKEND_RESOURCE_URI) return;
  let active = false;
  const tick = async () => {
    if (active) return;
    active = true;
    try {
      // Each queue on its own: a failure in one never holds the other back. Merges first, so
      // the receiver hears of a merge before the access change it causes.
      await dispatchAccountMerges(identityProvider).catch(() =>
        console.error("Account-merge dispatcher failed; pending events remain queued."),
      );
      await dispatchAccessChanges(identityProvider).catch(() =>
        console.error("Access-change dispatcher failed; pending rows remain queued."),
      );
    } finally {
      active = false;
    }
  };
  const timer = setInterval(() => void tick(), 1_000);
  timer.unref();
  void tick();
}
