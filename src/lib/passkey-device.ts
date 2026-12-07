import { PASSKEY_DEVICE_COOKIE, PASSKEY_DEVICE_MAX_AGE } from "@/auth/cookies";

/** The `document.cookie` assignment that marks this browser as using passkeys. */
export function passkeyDeviceCookie(protocol: string) {
  const secure = protocol === "https:" ? "; Secure" : "";
  return `${PASSKEY_DEVICE_COOKIE}=1; Path=/; Max-Age=${PASSKEY_DEVICE_MAX_AGE}; SameSite=Lax${secure}`;
}

/**
 * Remembers in this browser that its person signs in with a passkey, so the login page leads
 * with it next time. Call after a passkey sign-in or registration succeeds.
 */
export function rememberPasskeyDevice() {
  document.cookie = passkeyDeviceCookie(window.location.protocol);
}
