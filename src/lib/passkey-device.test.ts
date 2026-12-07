import { describe, expect, it } from "vite-plus/test";
import { PASSKEY_DEVICE_COOKIE, PASSKEY_UNSUPPORTED_COOKIE } from "@/auth/cookies";
import { deviceFlagCookie, passkeyDeviceCookie } from "./passkey-device";

describe("passkey device flag", () => {
  it("stores only a flag, for as long as browsers keep a cookie", () => {
    expect(passkeyDeviceCookie("https:")).toBe(
      `${PASSKEY_DEVICE_COOKIE}=1; Path=/; Max-Age=34560000; SameSite=Lax; Secure`,
    );
  });

  it("drops Secure on plain-HTTP development servers", () => {
    expect(passkeyDeviceCookie("http:")).not.toContain("Secure");
  });
});

describe("device flag cookies", () => {
  it("removes a flag with an empty value that expires at once", () => {
    expect(deviceFlagCookie(PASSKEY_DEVICE_COOKIE, "https:", 0)).toBe(
      `${PASSKEY_DEVICE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
    );
  });

  it("keeps the passkey-unsupported flag for the browser session only", () => {
    expect(deviceFlagCookie(PASSKEY_UNSUPPORTED_COOKIE, "http:")).toBe(
      `${PASSKEY_UNSUPPORTED_COOKIE}=1; Path=/; SameSite=Lax`,
    );
  });
});
