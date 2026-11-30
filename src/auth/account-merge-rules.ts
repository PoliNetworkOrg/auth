// Shared by the server and the browser: keep this file free of server-only imports.

/**
 * When two users can be merged, and how the page explains it when they can't. The merge itself
 * is in `account-merge.ts`; these rules are kept apart so they can be tested on their own.
 */

/** The methods a person has at most one of, with how the page names them. */
export const MERGE_METHODS = {
  google: "Google",
  "pn-entra": "PoliNetwork APS",
  telegram: "Telegram",
  "polimi-email": "Polimi email",
} as const;

export type MergeMethod = keyof typeof MERGE_METHODS;

/**
 * The login methods whose round-trip can start a merge. Owning one already means being able to
 * sign in as its user, so finishing it is as strong as signing in twice. Telegram can't be used
 * to sign in, so owning someone's Telegram proves less, and it never starts a merge: the person
 * links that user's Google or PoliNetwork APS instead, which merges their Telegram too.
 */
export const MERGE_SOURCES = ["google", "pn-entra"] as const;

export function isMergeSource(providerId: string): providerId is (typeof MERGE_SOURCES)[number] {
  return (MERGE_SOURCES as readonly string[]).includes(providerId);
}

/** How long the person has to confirm after the provider round-trip, in milliseconds. */
export const MERGE_OFFER_TTL_MS = 10 * 60 * 1000;

export type MergeRefusal =
  /** Both users have a different account of the same method; a person has at most one. */
  | { code: "duplicate"; method: MergeMethod }
  /** The other user is a Master Admin or was given a role with IdP rights: merged by hand. */
  | { code: "privileged" }
  /** Microsoft Entra couldn't confirm the other user's groups right now. */
  | { code: "unverified" };

/** A linked account, as far as the rules need it. */
export type MergeAccount = { providerId: string; accountId: string };

/**
 * Why `from` can't be merged into `into`, or null when it can. `fromPrivileged` is whether the
 * user merged away holds IdP administration (see `heldPrivileged` and `adminGroupMember` in
 * `account-merge.ts`), or null when that couldn't be confirmed.
 */
export function mergeRefusal(input: {
  into: readonly MergeAccount[];
  from: readonly MergeAccount[];
  fromPrivileged: boolean | null;
}): MergeRefusal | null {
  if (input.fromPrivileged === null) return { code: "unverified" };
  if (input.fromPrivileged) return { code: "privileged" };
  for (const method of Object.keys(MERGE_METHODS) as MergeMethod[]) {
    const mine = input.into.filter((entry) => entry.providerId === method);
    const theirs = input.from.filter((entry) => entry.providerId === method);
    // The same account can't be on both users: the database keys it to one.
    if (mine.length && theirs.length) return { code: "duplicate", method };
  }
  return null;
}

/** The first method `accounts` hold more than one of, or null. */
export function duplicateMethod(accounts: readonly MergeAccount[]): MergeMethod | null {
  for (const method of Object.keys(MERGE_METHODS) as MergeMethod[])
    if (accounts.filter((entry) => entry.providerId === method).length > 1) return method;
  return null;
}

/** Whether a permission is one of the IdP's own: holding any of these makes a merge manual. */
export function isIdpPermission(key: string) {
  return key.startsWith("idp:");
}

export type MergeRefusalCopy = { title: string; message: string };

/** What the merge page says when the two users can't be merged. */
export function describeMergeRefusal(refusal: MergeRefusal): MergeRefusalCopy {
  switch (refusal.code) {
    case "duplicate": {
      const method = MERGE_METHODS[refusal.method];
      return {
        title: "These accounts can't be merged yet",
        message: `Both have a different ${method} account linked, and a person can only have one. Unlink one of the two first, from this account or from the other one after signing in with it, then try again. If neither can be unlinked, ask the IT team.`,
      };
    }
    case "privileged":
      return {
        title: "This account can't be merged into yours",
        message:
          "The other account administers PoliNetwork Auth, so it can't be merged into another one. If both are yours, sign in with that account instead and link this account's login there: this one is then merged into it. Or ask the IT team.",
      };
    case "unverified":
      return {
        title: "We couldn't check the other account",
        message:
          "Microsoft Entra didn't confirm the other account's PoliNetwork groups. Wait a minute, then try again.",
      };
  }
}
