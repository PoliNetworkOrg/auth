import { getOAuthState } from "better-auth/api";

/** The provider account a callback verified: what Better Auth keys accounts by. */
export type CallbackAccount = { providerId: string; accountId: string };

/**
 * The account each provider callback verified, kept for the callback's `after` hook. When a link
 * fails because that account belongs to another user, Better Auth only reports the code; this is
 * what tells `offerMerge` which account the person just proved they own. Keyed by the callback's
 * OAuth state, which lives exactly as long as the request, like `recordProviderError`.
 */
const callbackAccounts = new WeakMap<object, CallbackAccount>();

/**
 * Called by each provider with the subject Better Auth will key the account by: Google's `sub`
 * (its `accountSubject`), and the verified ID token's `sub` for our OpenID Connect providers.
 */
export async function recordCallbackAccount(providerId: string, accountId: unknown) {
  if (typeof accountId !== "string" || !accountId) return;
  const state = await getOAuthState();
  if (state) callbackAccounts.set(state, { providerId, accountId });
}

export async function readCallbackAccount() {
  const state = await getOAuthState();
  return state ? (callbackAccounts.get(state) ?? null) : null;
}
