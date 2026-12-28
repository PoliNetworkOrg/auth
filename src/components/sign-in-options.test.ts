import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { SignInOptions } from "./sign-in-options";

function render(props: Partial<Parameters<typeof SignInOptions>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(SignInOptions, {
      available: ["google", "pn-entra"],
      passkeysFirst: false,
      passkeySupported: true,
      busy: null,
      newcomer: true,
      onSignIn: () => {},
      ...props,
    }),
  );
}

/** The sign-in buttons' labels, in page order. */
function buttons(html: string) {
  return [...html.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map(([, inner]) =>
    inner!.replace(/<[^>]+>/g, "").trim(),
  );
}

function text(html: string) {
  return html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");
}

/** The style of the passkey button, the form's only submit button. */
function passkeyVariant(html: string) {
  const tag = html.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0] ?? "";
  return tag.match(/data-variant="([^"]+)"/)?.[1];
}

describe("sign-in options", () => {
  it("leads with Google and PoliNetwork APS in a browser that hasn't used a passkey", () => {
    const html = render({ passkeysFirst: false });
    expect(buttons(html)).toEqual([
      "Continue with Google",
      "Continue with PoliNetwork APS",
      "Sign in with a passkey",
    ]);
    // A secondary action, not the page's main button.
    expect(passkeyVariant(html)).toBe("ghost");
  });

  it("leads with the passkey in a browser that has used one", () => {
    const html = render({ passkeysFirst: true });
    expect(buttons(html)).toEqual([
      "Sign in with a passkey",
      "Continue with Google",
      "Continue with PoliNetwork APS",
    ]);
    expect(passkeyVariant(html)).toBe("default");
  });

  it("never names Microsoft", () => {
    for (const passkeysFirst of [false, true]) {
      expect(render({ passkeysFirst })).not.toMatch(/microsoft/i);
    }
  });

  it("tells newcomers that continuing creates their account", () => {
    for (const passkeysFirst of [false, true]) {
      expect(text(render({ passkeysFirst }))).toContain(
        "New here? Continue with Google to create your PoliNetwork Auth account. Association members with an @polinetwork.org account use PoliNetwork APS.",
      );
    }
  });

  it("names only the accounts this deployment offers in the newcomer line", () => {
    expect(text(render({ available: ["google"] }))).not.toContain("PoliNetwork APS");
    const aps = text(render({ available: ["pn-entra"] }));
    expect(aps).toContain("New here? Continue with PoliNetwork APS");
    expect(aps).not.toContain("Google");
  });

  it("leaves the newcomer line out where only an existing account fits", () => {
    expect(text(render({ newcomer: false }))).not.toContain("New here?");
    expect(text(render({ available: [] }))).toContain("Account sign-in is currently unavailable.");
    expect(text(render({ available: [] }))).not.toContain("New here?");
  });

  it("points to the right place when this browser can't use passkeys", () => {
    expect(text(render({ passkeysFirst: true, passkeySupported: false }))).toContain(
      "Passkeys aren't available in this browser. Use an account below.",
    );
    const after = text(render({ passkeysFirst: false, passkeySupported: false }));
    expect(after).toContain("Passkeys aren't available in this browser.");
    expect(after).not.toContain("below");
  });
});
