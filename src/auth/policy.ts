export type IdentityEvidence = {
  providerId: string;
  states: string[];
  validUntil: Date;
  telegramId: string | null;
};

/** Which provider is trusted to prove which state. Evidence from anywhere else is ignored. */
const STATE_PROVIDERS: Record<string, string> = {
  socio: "pn-entra",
  direttivo: "pn-entra",
  student: "polimi-email",
};

/** The states a person's linked accounts currently prove, plus their Telegram identity. */
export function identityStates(evidence: IdentityEvidence[], now = new Date()) {
  const states = new Set<string>();
  let telegramId: string | null = null;
  for (const proof of evidence) {
    if (proof.providerId === "telegram") telegramId = proof.telegramId;
    if (proof.validUntil <= now) continue;
    for (const state of proof.states)
      if (STATE_PROVIDERS[state] === proof.providerId) states.add(state);
  }
  return { states: [...states].sort(), telegramId };
}

/** What `/api/identity`, the ID token, and UserInfo report about a person. */
export type IdentityClaims = {
  states: string[];
  roles: string[];
  permissions: string[];
  telegramId: string | null;
};

export function oidcIdentityClaims(claimName: string, claims: IdentityClaims) {
  return {
    [claimName]: claims,
    polinetwork_states: claims.states.join(" "),
    polinetwork_roles: claims.roles.join(" "),
    polinetwork_permissions: claims.permissions.join(" "),
    // The same permissions as an array, for consumers that match a list claim, such as
    // oauth2-proxy's groups claim. Unlike `groups`, these are permissions, not roles.
    polinetwork_permission_list: claims.permissions,
    polinetwork_telegram_id: claims.telegramId ?? "",
    // The conventional claim for apps that map groups to policies, such as Cloudflare Access.
    groups: claims.roles,
  };
}

/** The user fields the standard OIDC `profile` and `email` scopes describe. */
export type StandardClaimsUser = {
  name?: string | null;
  email?: string | null;
  emailVerified?: boolean | null;
  image?: string | null;
};

/**
 * Standard `profile`/`email` claims for the ID token. Better Auth only returns them
 * from UserInfo, but relying parties that read just the ID token (Flux Web UI) need
 * them there too (OIDC Core §5.4).
 */
export function standardIdTokenClaims(user: StandardClaimsUser, scopes: string[]) {
  const claims: Record<string, string | boolean> = {};
  if (scopes.includes("profile")) {
    if (user.name) claims.name = user.name;
    if (user.image) claims.picture = user.image;
  }
  if (scopes.includes("email") && user.email) {
    claims.email = user.email;
    claims.email_verified = Boolean(user.emailVerified);
  }
  return claims;
}

export function hasAppRole(roles: unknown, required: string) {
  return (
    Array.isArray(roles) &&
    roles.every((role) => typeof role === "string") &&
    roles.includes(required)
  );
}

export function hasPolimiStudentDomain(email: string) {
  return email.split("@").at(-1) === "mail.polimi.it";
}

/**
 * Whether an Entra ID token belongs to a member of the tenant rather than a B2B guest.
 * Guests sign in with their home address but get tokens from our tenant, so the issuer and
 * `tid` checks pass for them. Needs the `acct` optional claim (0 member, 1 guest) on the app
 * registration; a token without it is refused.
 */
export function isEntraMember(acct: unknown) {
  return acct === 0;
}

export function isLoginProvider(providerId: string) {
  return providerId === "google" || providerId === "pn-entra";
}

export function isLinkOnlyProvider(providerId: unknown) {
  return providerId === "telegram";
}

/**
 * Better Auth's `validateUserInfo` answer for link-only providers: they may only link an account,
 * so every other action is refused, including any that Better Auth adds later. Other providers,
 * and methods without one, are never refused here.
 */
export function linkOnlyRefusal(source: {
  action: string;
  oauth?: { providerId: string } | undefined;
}) {
  return isLinkOnlyProvider(source.oauth?.providerId) && source.action !== "link-account"
    ? { error: "TELEGRAM_LINK_ONLY" }
    : undefined;
}
