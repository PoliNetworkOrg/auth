import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const BASE = "http://localhost:35443";

vi.mock("../env", () => {
  const url = new URL(
    process.env.RBAC_TEST_DATABASE_URL ??
      "postgresql://postgres:test@localhost:55439/auth_security",
  );
  return {
    env: {
      DB_HOST: url.hostname,
      DB_PORT: Number(url.port),
      DB_USER: url.username,
      DB_PASS: url.password,
      DB_NAME: url.pathname.slice(1),
      BETTER_AUTH_URL: "http://localhost:35443",
      BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
      IDP_ADMIN_USER_IDS: ["merge-link-root"],
      PN_ENTRA_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      PN_ENTRA_MEMBER_GROUP_ID: "soci",
      // Google is the real provider; only its token endpoint is stood in for below.
      GOOGLE_CLIENT_ID: "google-client",
      GOOGLE_CLIENT_SECRET: "google-secret",
      // Each request comes from its own address, so the rate limits don't join them up.
      AUTH_CLIENT_IP_HEADER: "x-real-ip",
    },
  };
});
vi.mock("./membership", () => ({
  checkEntraGroupMember: vi.fn().mockResolvedValue(false),
  checkPnGroupStates: vi.fn().mockResolvedValue([]),
  listEntraGroupMembers: vi.fn().mockResolvedValue(null),
  readEntraUserNames: vi.fn().mockResolvedValue(null),
}));

/** Who the test provider says the person is at the next callback. */
const next = vi.hoisted(() => ({ subject: "" }));

// Stand-ins for PoliNetwork APS and Telegram, with no network. Each notes the account it verified
// as the real providers do (`recordCallbackAccount`), so the merge offer sees it.
vi.mock("./providers", async (importOriginal) => {
  const original = await importOriginal<typeof import("./providers")>();
  const { recordCallbackAccount } = await import("./callback-account");
  const provider = (providerId: string) => ({
    providerId,
    clientId: `${providerId}-client`,
    clientSecret: `${providerId}-secret`,
    authorizationUrl: "https://idp.example.test/authorize",
    tokenUrl: "https://idp.example.test/token",
    pkce: true,
    disableSignUp: providerId === "telegram",
    getToken: async () => ({ accessToken: "test-access-token", tokenType: "Bearer" }),
    getUserInfo: async () => {
      await recordCallbackAccount(providerId, next.subject);
      return {
        id: next.subject,
        name: "Test Person",
        email: `${providerId}.${next.subject}@identity.invalid`,
        emailVerified: false,
      };
    },
  });
  return { ...original, providers: [provider("pn-entra"), provider("telegram")] };
});

/**
 * Linking a login that belongs to another user, end to end through Better Auth: the link starts
 * from a real session, the provider's callback finds the account taken, and the `after` hook
 * turns Better Auth's error into a merge offer. It covers what the merge's own suite can't: that
 * the account the provider verified is still known when the hook runs.
 */
describe.skipIf(!process.env.RBAC_TEST_DATABASE_URL)("merge offers with PostgreSQL", () => {
  const pool = new Pool({ connectionString: process.env.RBAC_TEST_DATABASE_URL });
  const subjects: string[] = [];
  const offerIdentifiers: string[] = [];

  async function handle(request: Request) {
    const { auth } = await import("./index");
    return auth.handler(request);
  }

  function browser() {
    const cookies = new Map<string, string>();
    const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
    return {
      ip,
      headers: (extra: Record<string, string> = {}) => ({
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        "x-real-ip": ip,
        ...extra,
      }),
      keep(response: Response) {
        for (const cookie of response.headers.getSetCookie()) {
          const [pair] = cookie.split(";");
          const at = pair!.indexOf("=");
          cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
        }
      },
    };
  }
  type Browser = ReturnType<typeof browser>;

  async function post(session: Browser, path: string, body: unknown) {
    const response = await handle(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: session.headers({
          "content-type": "application/json",
          origin: BASE,
          "sec-fetch-site": "same-origin",
        }),
        body: JSON.stringify(body),
      }),
    );
    session.keep(response);
    const { url } = (await response.json()) as { url: string };
    return new URL(url).searchParams.get("state")!;
  }

  /** Comes back from the provider as `subject`; returns where the browser is sent. */
  async function callback(session: Browser, providerId: string, state: string, subject: string) {
    next.subject = subject;
    const url = new URL(`${BASE}/api/auth/callback/${providerId}`);
    url.search = new URLSearchParams({ state, code: "code" }).toString();
    const response = await handle(new Request(url, { headers: session.headers() }));
    session.keep(response);
    const location = new URL(response.headers.get("location") ?? "", BASE);
    const offer = location.searchParams.get("offer");
    if (location.pathname === "/merge" && offer) offerIdentifiers.push(`account-merge:${offer}`);
    expect(response.status).toBe(302);
    return location;
  }

  /** Signs a new browser in with PoliNetwork APS as `subject`, creating the user. */
  async function signIn(subject: string) {
    subjects.push(subject);
    const session = browser();
    const state = await post(session, "/sign-in/social", {
      provider: "pn-entra",
      callbackURL: "/",
    });
    expect((await callback(session, "pn-entra", state, subject)).pathname).toBe("/");
    const [owner] = (
      await pool.query<{ user_id: string }>(
        `SELECT user_id FROM account WHERE provider_id = 'pn-entra' AND account_id = $1`,
        [subject],
      )
    ).rows;
    return { session, userId: owner!.user_id };
  }

  /**
   * Finishes at Telegram's callback, as `subject`, a sign-in started for a login provider, and
   * expects the link-only refusal with no session.
   */
  async function expectTelegramRefused(subject: string) {
    const session = browser();
    const state = await post(session, "/sign-in/social", {
      provider: "pn-entra",
      callbackURL: "/",
    });
    const url = new URL(`${BASE}/api/auth/callback/telegram`);
    url.search = new URLSearchParams({ state, code: "code" }).toString();
    next.subject = subject;
    // The subject as user agent, which sessions keep, to find any session this creates.
    const response = await handle(
      new Request(url, { headers: session.headers({ "user-agent": subject }) }),
    );

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token=");
    const location = new URL(response.headers.get("location") ?? "", BASE);
    expect(location.pathname).toBe("/error");
    expect(location.searchParams.get("error")).toBe("TELEGRAM_LINK_ONLY");
    const { rows } = await pool.query(`SELECT id FROM session WHERE user_agent = $1`, [subject]);
    expect(rows).toEqual([]);
  }

  afterAll(async () => {
    try {
      await pool.query(
        `DELETE FROM "user" WHERE id IN
           (SELECT user_id FROM account WHERE account_id = ANY($1))`,
        [subjects],
      );
      await pool.query(`DELETE FROM verification WHERE identifier = ANY($1)`, [offerIdentifiers]);
    } finally {
      await Promise.all([pool.end(), import("../db/index").then(({ db }) => db.$client.end())]);
    }
  });

  const unique = () => `merge-link-${randomUUID().slice(0, 8)}`;

  // Google's token endpoint answers with an ID token for `next.subject`. Better Auth's Google
  // provider reads the profile from it, and `mapProfileToUser` notes the account.
  beforeAll(() => {
    const fetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://oauth2.googleapis.com/token")) return fetch(input, init);
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const claims = {
        iss: "https://accounts.google.com",
        aud: "google-client",
        sub: next.subject,
        email: `${next.subject}@gmail.test`,
        email_verified: true,
        name: "Test Person",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      };
      return Response.json({
        access_token: "google-access-token",
        token_type: "Bearer",
        expires_in: 300,
        id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`,
      });
    });
  });

  it("offers a merge when the linked login belongs to another user", async () => {
    const a = await signIn(unique());
    const b = await signIn(unique());
    const bSubject = subjects.at(-1)!;
    const callbackURL = "/link?method=pn-entra&client_id=app&return_to=https%3A%2F%2Fapp.test%2F";
    const state = await post(a.session, "/link-social", {
      provider: "pn-entra",
      callbackURL,
      errorCallbackURL: "/link?method=pn-entra&result=failed",
    });
    const location = await callback(a.session, "pn-entra", state, bSubject);

    expect(location.pathname).toBe("/merge");
    const token = location.searchParams.get("offer")!;
    const [row] = (
      await pool.query<{ value: string }>(`SELECT value FROM verification WHERE identifier = $1`, [
        `account-merge:${token}`,
      ])
    ).rows;
    expect(JSON.parse(row!.value)).toEqual({
      into: a.userId,
      from: b.userId,
      source: { providerId: "pn-entra", accountId: bSubject },
      callbackURL,
    });
  });

  it("offers a merge for a Google login, from a PoliNetwork APS account", async () => {
    // Signed in with PoliNetwork APS first, then opened an invite with Google.
    const a = await signIn(unique());
    const google = unique();
    subjects.push(google);
    const b = browser();
    const signUp = await post(b, "/sign-in/social", { provider: "google", callbackURL: "/" });
    expect((await callback(b, "google", signUp, google)).pathname).toBe("/");
    const [owner] = (
      await pool.query<{ user_id: string }>(
        `SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = $1`,
        [google],
      )
    ).rows;
    expect(owner!.user_id).not.toBe(a.userId);

    const state = await post(a.session, "/link-social", { provider: "google", callbackURL: "/" });
    const location = await callback(a.session, "google", state, google);
    expect(location.pathname).toBe("/merge");
    const [row] = (
      await pool.query<{ value: string }>(`SELECT value FROM verification WHERE identifier = $1`, [
        `account-merge:${location.searchParams.get("offer")}`,
      ])
    ).rows;
    expect(JSON.parse(row!.value)).toEqual({
      into: a.userId,
      from: owner!.user_id,
      source: { providerId: "google", accountId: google },
      callbackURL: "/",
    });
  });

  it("doesn't offer a merge for Telegram, which can't sign in", async () => {
    const a = await signIn(unique());
    const b = await signIn(unique());
    const telegram = unique();
    subjects.push(telegram);
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at)
       VALUES ($1, $2, 'telegram', 'https://oauth.telegram.org', $3, now())`,
      [randomUUID(), telegram, b.userId],
    );
    const state = await post(a.session, "/link-social", {
      provider: "telegram",
      callbackURL: "/",
      errorCallbackURL: "/link?method=telegram&result=failed",
    });
    const location = await callback(a.session, "telegram", state, telegram);
    expect(location.pathname).toBe("/link");
    expect(location.searchParams.get("error")).toBe("account_already_linked_to_different_user");
  });

  it("refuses a Telegram callback that completes a sign-in", async () => {
    const owner = await signIn(unique());
    const telegram = unique();
    subjects.push(telegram);
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at)
       VALUES ($1, $2, 'telegram', 'https://oauth.telegram.org', $3, now())`,
      [randomUUID(), telegram, owner.userId],
    );
    await expectTelegramRefused(telegram);
  });

  it("refuses an unknown Telegram identity even if the provider allows sign-ups", async () => {
    const telegram = unique();
    subjects.push(telegram);
    const { auth } = await import("./index");
    const { socialProviders } = await auth.$context;
    const options = socialProviders.find(({ id }) => id === "telegram")!.options!;
    expect(options.disableSignUp).toBe(true);
    options.disableSignUp = false;
    try {
      await expectTelegramRefused(telegram);
    } finally {
      options.disableSignUp = true;
    }
    const { rows } = await pool.query(
      `SELECT id FROM "user" WHERE email = $1
       UNION ALL SELECT id FROM account WHERE account_id = $2`,
      [`telegram.${telegram}@identity.invalid`, telegram],
    );
    expect(rows).toEqual([]);
  });

  it("links Telegram from a live session, and links the same account again", async () => {
    const { session, userId } = await signIn(unique());
    const telegram = unique();
    subjects.push(telegram);
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = await post(session, "/link-social", {
        provider: "telegram",
        callbackURL: "/link?method=telegram",
        errorCallbackURL: "/link?method=telegram&result=failed",
      });
      const location = await callback(session, "telegram", state, telegram);
      expect(location.pathname + location.search).toBe("/link?method=telegram");
      const { rows } = await pool.query(
        `SELECT user_id, provider_id FROM account WHERE account_id = $1`,
        [telegram],
      );
      expect(rows).toEqual([{ user_id: userId, provider_id: "telegram" }]);
    }
  });
});
