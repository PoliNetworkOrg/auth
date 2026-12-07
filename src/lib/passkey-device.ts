import {
  PASSKEY_DEVICE_COOKIE,
  PASSKEY_DEVICE_MAX_AGE,
  PASSKEY_UNSUPPORTED_COOKIE,
} from "@/auth/cookies";

/**
 * A `document.cookie` assignment for one of the passkey device flags. Without `maxAge` the
 * cookie lasts for the browser session; `0` removes it.
 */
export function deviceFlagCookie(name: string, protocol: string, maxAge?: number) {
  const secure = protocol === "https:" ? "; Secure" : "";
  const lifetime = maxAge === undefined ? "" : `; Max-Age=${maxAge}`;
  return `${name}=${maxAge === 0 ? "" : "1"}; Path=/${lifetime}; SameSite=Lax${secure}`;
}

/** The `document.cookie` assignment that marks this browser as using passkeys. */
export function passkeyDeviceCookie(protocol: string) {
  return deviceFlagCookie(PASSKEY_DEVICE_COOKIE, protocol, PASSKEY_DEVICE_MAX_AGE);
}

/**
 * Remembers in this browser that its person signs in with a passkey, so the login page leads
 * with it next time. Call after a passkey sign-in or registration succeeds.
 */
export function rememberPasskeyDevice() {
  document.cookie = passkeyDeviceCookie(window.location.protocol);
}

/** Forgets it again, once the account has no passkey left to sign in with. */
export function forgetPasskeyDevice() {
  document.cookie = deviceFlagCookie(PASSKEY_DEVICE_COOKIE, window.location.protocol, 0);
}

/**
 * Remembers for the rest of the browser session that this browser can't create passkeys, so
 * its sign-ins skip the passkey offer (`PASSKEY_UNSUPPORTED_COOKIE`).
 */
export function rememberPasskeysUnsupported() {
  document.cookie = deviceFlagCookie(PASSKEY_UNSUPPORTED_COOKIE, window.location.protocol);
}
