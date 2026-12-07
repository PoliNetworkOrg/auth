import { describe, expect, it } from "vite-plus/test";
import { PASSKEY_DEVICE_COOKIE } from "@/auth/cookies";
import { passkeyDeviceCookie } from "./passkey-device";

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
