import { describe, expect, it } from "vite-plus/test";
import {
  MERGE_METHODS,
  describeMergeRefusal,
  duplicateMethod,
  isIdpPermission,
  isMergeSource,
  mergeRefusal,
  type MergeMethod,
} from "./account-merge-rules";

const google = (accountId: string) => ({ providerId: "google", accountId });
const entra = (accountId: string) => ({ providerId: "pn-entra", accountId });
const telegram = (accountId: string) => ({ providerId: "telegram", accountId });
const polimi = (accountId: string) => ({ providerId: "polimi-email", accountId });

describe("isMergeSource", () => {
  it("starts a merge only from a login method", () => {
    expect(isMergeSource("google")).toBe(true);
    expect(isMergeSource("pn-entra")).toBe(true);
    // Telegram can't sign in: owning it doesn't prove the other account is yours.
    expect(isMergeSource("telegram")).toBe(false);
    expect(isMergeSource("polimi-email")).toBe(false);
    expect(isMergeSource("passkey")).toBe(false);
  });
});

describe("mergeRefusal", () => {
  it("allows two users whose methods don't overlap, in either direction", () => {
    // Signed in with PoliNetwork APS first, Google later.
    expect(
      mergeRefusal({
        into: [entra("e1"), telegram("t1")],
        from: [google("g1")],
        fromPrivileged: false,
      }),
    ).toBeNull();
    // Accepted the invite with Google, socio too.
    expect(
      mergeRefusal({
        into: [google("g1")],
        from: [entra("e1"), telegram("t1"), polimi("someone@mail.polimi.it")],
        fromPrivileged: false,
      }),
    ).toBeNull();
  });

  it("refuses a duplicate even when the login that started the merge is new to A", () => {
    expect(
      mergeRefusal({
        into: [google("g1"), telegram("t1")],
        from: [entra("e1"), telegram("t2")],
        fromPrivileged: false,
      }),
    ).toEqual({ code: "duplicate", method: "telegram" });
  });

  it("names each duplicate method", () => {
    for (const method of Object.keys(MERGE_METHODS) as MergeMethod[])
      expect(
        mergeRefusal({
          into: [{ providerId: method, accountId: "mine" }],
          from: [{ providerId: method, accountId: "theirs" }],
          fromPrivileged: false,
        }),
      ).toEqual({ code: "duplicate", method });
  });

  it("leaves a privileged account to the IT team, before anything else", () => {
    expect(
      mergeRefusal({ into: [google("g1")], from: [google("g2")], fromPrivileged: true }),
    ).toEqual({ code: "privileged" });
  });

  it("refuses when Entra couldn't confirm the other account's groups", () => {
    expect(
      mergeRefusal({ into: [google("g1")], from: [entra("e1")], fromPrivileged: null }),
    ).toEqual({ code: "unverified" });
  });
});

describe("duplicateMethod", () => {
  it("finds a method held twice, after a move", () => {
    expect(duplicateMethod([google("g1"), telegram("t1"), entra("e1")])).toBeNull();
    expect(duplicateMethod([google("g1"), telegram("t1"), telegram("t2")])).toBe("telegram");
  });
});

describe("isIdpPermission", () => {
  it("matches the IdP's own permissions only", () => {
    expect(isIdpPermission("idp:users:read")).toBe(true);
    expect(isIdpPermission("idp:mcp")).toBe(true);
    expect(isIdpPermission("people:self")).toBe(false);
    expect(isIdpPermission("tg:idp:x")).toBe(false);
  });
});

describe("describeMergeRefusal", () => {
  it("explains a duplicate with the method's name and what to do", () => {
    const copy = describeMergeRefusal({ code: "duplicate", method: "telegram" });
    expect(copy.message).toContain("different Telegram account");
    // Either side may be the one that can unlink it.
    expect(copy.message).toContain("from this account or from the other one");
  });

  it("offers the other direction, or the IT team, for a privileged account", () => {
    const { message } = describeMergeRefusal({ code: "privileged" });
    expect(message).toContain("sign in with that account instead");
    expect(message).toContain("IT team");
  });

  it("asks to retry when Entra didn't answer", () => {
    expect(describeMergeRefusal({ code: "unverified" }).message).toContain("try again");
  });
});
