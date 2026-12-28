import { Building2, Fingerprint, LoaderCircle } from "lucide-react";
import { GoogleIcon } from "@/components/google-icon";
import { Button } from "@/components/ui/button";

/**
 * The accounts the login page offers, in order. The PoliNetwork APS label never says
 * Microsoft: only the association's own tenant signs in, and a "Microsoft" button would send
 * people to try their personal or Polimi Microsoft accounts.
 */
export const SIGN_IN_PROVIDERS = [
  { id: "google", name: "Google" },
  { id: "pn-entra", name: "PoliNetwork APS" },
] as const;

export type SignInMethod = "passkey" | (typeof SIGN_IN_PROVIDERS)[number]["id"];

type SignInOptionsProps = {
  /** Provider ids this deployment can sign in with. */
  available: readonly string[];
  /** This browser has used a passkey before: lead with it. Otherwise it follows the accounts. */
  passkeysFirst: boolean;
  passkeySupported: boolean;
  busy: string | null;
  /** Tell people without an account that continuing creates one. */
  newcomer: boolean;
  onSignIn: (method: SignInMethod) => void;
};

/**
 * The sign-in buttons. Most people reaching the page have never signed in and have no
 * passkey, so Google and PoliNetwork APS come first unless this browser has used a passkey.
 */
export function SignInOptions(props: SignInOptionsProps) {
  const { passkeysFirst } = props;
  return passkeysFirst ? (
    <>
      <PasskeyForm {...props} />
      <Divider label="Or continue with" />
      <Accounts {...props} />
    </>
  ) : (
    <>
      <Accounts {...props} />
      <Divider label="Or" />
      <PasskeyForm {...props} />
    </>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span>{label}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

function PasskeyForm({ passkeysFirst, passkeySupported, busy, onSignIn }: SignInOptionsProps) {
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && passkeySupported) onSignIn("passkey");
      }}
      aria-label="Passkey sign-in"
    >
      <Button
        type="submit"
        variant={passkeysFirst ? "default" : "ghost"}
        className="h-11 w-full"
        disabled={!!busy || !passkeySupported}
        aria-describedby="passkey-help"
      >
        {busy === "passkey" ? (
          <LoaderCircle className="animate-spin" aria-hidden="true" />
        ) : (
          <Fingerprint aria-hidden="true" />
        )}
        {busy === "passkey" ? "Waiting for your passkey…" : "Sign in with a passkey"}
      </Button>
      <p id="passkey-help" className="text-center text-xs leading-5 text-muted-foreground">
        {passkeySupported
          ? "Use a passkey you've already added to your account."
          : passkeysFirst
            ? "Passkeys aren't available in this browser. Use an account below."
            : "Passkeys aren't available in this browser."}
      </p>
    </form>
  );
}

function Accounts({ available, busy, newcomer, onSignIn }: SignInOptionsProps) {
  const offered = SIGN_IN_PROVIDERS.filter((provider) => available.includes(provider.id));
  return (
    <div className="space-y-3">
      {offered.map((provider) => (
        <Button
          key={provider.id}
          type="button"
          variant="outline"
          className="h-11 w-full bg-card"
          disabled={!!busy}
          onClick={() => onSignIn(provider.id)}
        >
          {busy === provider.id ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : provider.id === "google" ? (
            <GoogleIcon />
          ) : (
            <Building2 aria-hidden="true" />
          )}
          Continue with {provider.name}
        </Button>
      ))}
      {offered.length === 0 ? (
        <p className="text-center text-sm text-muted-foreground">
          Account sign-in is currently unavailable.
        </p>
      ) : newcomer ? (
        <NewcomerHint offered={offered.map((provider) => provider.id)} />
      ) : null}
    </div>
  );
}

/**
 * There is no separate sign-up: the first sign-in with Google or PoliNetwork APS creates the
 * account. Matches the invite email, which asks soci to use their PoliNetwork account and
 * everyone else any Google account.
 */
function NewcomerHint({ offered }: { offered: readonly string[] }) {
  const google = offered.includes("google");
  const aps = offered.includes("pn-entra");
  return (
    <p className="pt-1 text-center text-xs leading-5 text-muted-foreground text-pretty">
      <span className="font-medium text-foreground">New here?</span>{" "}
      {google
        ? "Continue with Google to create your PoliNetwork Auth account."
        : "Continue with PoliNetwork APS, using your @polinetwork.org account, to create your PoliNetwork Auth account."}
      {google && aps
        ? " Association members with an @polinetwork.org account use PoliNetwork APS."
        : null}
    </p>
  );
}
