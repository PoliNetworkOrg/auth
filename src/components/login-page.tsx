import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { Link2 } from "lucide-react";
import { toast } from "sonner";
import { getClientLogoDark } from "@/auth/account.functions";
import { authClient } from "@/auth/client";
import { usePasskeysUsed, useProviders } from "@/components/access";
import { DevLoginPanel } from "@/components/dev-login";
import { ExpiredSignIn, useSignInExpiry } from "@/components/expired-sign-in";
import { AppLogo } from "@/components/oidc/app-logo";
import { ThemeSwitch } from "@/components/theme-switch";
import { SignInOptions, type SignInMethod } from "@/components/sign-in-options";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { rememberPasskeyDevice } from "@/lib/passkey-device";

/** The provider plugin's answer to a sign-in from a page whose signed query no longer verifies. */
function isInvalidSignature(error: object) {
  return "error" in error && error.error === "invalid_signature";
}

/** Too many attempts: say how long to wait, from the server's `retryAfter`. */
export function rateLimitMessage(error: object) {
  const seconds =
    "retryAfter" in error && typeof error.retryAfter === "number" ? error.retryAfter : null;
  return seconds
    ? `Too many attempts. Wait ${seconds === 1 ? "1 second" : `${seconds} seconds`}, then try again.`
    : "Too many attempts. Wait a minute, then try again.";
}

export function LoginLayout({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div data-login-layout className="flex flex-1 flex-col bg-muted">
      <header className="flex justify-end p-5 sm:p-6">
        <ThemeSwitch />
      </header>
      <main className="flex flex-1 items-center justify-center px-5 pb-20 pt-6 sm:px-6">
        <div className={cn("flex w-full flex-col gap-6", wide ? "max-w-md" : "max-w-sm")}>
          <a
            href="/"
            className="flex items-center gap-3 self-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="PoliNetwork Auth home"
          >
            <img src="/polinetwork-logo.svg" width={36} height={36} alt="" className="size-9" />
            <span className="font-bold tracking-tight">
              PoliNetwork <span className="font-normal text-muted-foreground">Auth</span>
            </span>
          </a>
          {children}
        </div>
      </main>
    </div>
  );
}

/** The app that started an OpenID Connect sign-in, when the page was reached from one. */
type RequestingApp = { name: string; logo: string | null; logoDark?: string | null };

/** Two logos joined by a link glyph: the requesting app and PoliNetwork. */
export function AppHandshake({ app }: { app: RequestingApp | null }) {
  return (
    <div className="flex items-center justify-center gap-3" aria-hidden="true">
      <AppLogo
        name={app?.name ?? "?"}
        logo={app?.logo}
        logoDark={app?.logoDark}
        className="size-14 rounded-2xl text-lg"
      />
      <span className="flex items-center text-muted-foreground">
        <span className="h-px w-4 bg-border" />
        <Link2 className="size-4" />
        <span className="h-px w-4 bg-border" />
      </span>
      <img src="/polinetwork-logo.svg" width={56} height={56} alt="" className="size-14" />
    </div>
  );
}

export function LoginPage({
  callbackURL = "/",
  header,
  footer,
}: {
  callbackURL?: string;
  /** Replaces the heading, for pages that ask to sign in before something else. */
  header?: ReactNode;
  /** Shown under the card, for a way back to where the person came from. */
  footer?: ReactNode;
}) {
  const router = useRouter();
  const available = useProviders().signIn;
  const passkeysUsed = usePasskeysUsed();
  const [busy, setBusy] = useState<string | null>(null);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [requestingApp, setRequestingApp] = useState<RequestingApp | null>(null);
  // Read the signed OAuth query from the router so the server renders the same heading.
  const { searchStr } = useLocation();
  const oauthClientId = useMemo(() => {
    const params = new URLSearchParams(searchStr);
    return params.has("sig") ? params.get("client_id") : null;
  }, [searchStr]);
  const oauthFlow = oauthClientId !== null;
  const expiry = useSignInExpiry(searchStr);

  useEffect(() => {
    setPasskeySupported(window.isSecureContext && !!window.PublicKeyCredential);
  }, []);

  useEffect(() => {
    if (!oauthClientId) return;
    let active = true;
    // The auth client attaches the signed OAuth query, which authorizes this lookup.
    void Promise.all([
      authClient.oauth2.publicClientPrelogin({ client_id: oauthClientId }),
      // Optional: without it the app shows its one logo in both themes.
      getClientLogoDark({ data: { clientId: oauthClientId } }).catch((error: unknown) => {
        console.error(error);
        return null;
      }),
    ])
      .then(([result, logoDark]) => {
        if (active && result.data)
          setRequestingApp({
            name: result.data.client_name ?? "the application",
            logo: result.data.logo_uri ?? null,
            logoDark,
          });
      })
      .catch(() => {
        /* Fall back to a generic heading; the flow still works. */
      });
    return () => {
      active = false;
    };
  }, [oauthClientId]);

  async function signIn(method: SignInMethod) {
    setBusy(method);
    // A sign-in from an expired page can only fail: go back to the application instead, unless
    // the server says the page is still valid.
    if (oauthFlow && expiry.isExpired() && (await expiry.expire())) return;
    try {
      const result =
        method === "passkey"
          ? await authClient.signIn.passkey()
          : await authClient.signIn.social({ provider: method, callbackURL });
      if (result.error) {
        // Stay busy only while the page leaves for the application.
        if (oauthFlow && isInvalidSignature(result.error) && (await expiry.expire())) return;
        toast.error(
          result.error.status === 429
            ? rateLimitMessage(result.error)
            : method === "passkey"
              ? "Passkey sign-in was not completed. Try again, or choose another way to sign in."
              : (result.error.message ?? "Sign-in failed. Please try again."),
        );
      } else if (method === "passkey") {
        // From now on this browser's login page leads with passkey sign-in.
        rememberPasskeyDevice();
        // In an OpenID Connect sign-in the response carries the next step, and the auth client is
        // already navigating there: stay on this page instead of flashing the account page.
        if (oauthFlow && "url" in result.data) return;
        // Otherwise no redirect follows a passkey, so load the page again as the signed-in person.
        await router.invalidate();
      }
    } catch {
      toast.error("Unable to reach the sign-in service. Please try again.");
    }
    setBusy(null);
  }

  if (expiry.state.status !== "active")
    return (
      <LoginLayout wide>
        <ExpiredSignIn state={expiry.state} />
      </LoginLayout>
    );

  return (
    <LoginLayout>
      <Card>
        <CardHeader className="pb-6 pt-8 text-center">
          {header ? (
            header
          ) : oauthFlow ? (
            <>
              <div className="mb-5">
                <AppHandshake app={requestingApp} />
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-balance">
                {requestingApp ? `Sign in to ${requestingApp.name}` : "Sign in to continue"}
              </h1>
              <CardDescription className="text-balance">
                {requestingApp
                  ? "with PoliNetwork Auth, one account for every PoliNetwork application"
                  : "to the application that sent you here, with PoliNetwork Auth"}
              </CardDescription>
            </>
          ) : passkeysUsed ? (
            <>
              <h1 className="text-2xl font-bold tracking-tight">Welcome back</h1>
              <CardDescription>Sign in to your PoliNetwork Auth account</CardDescription>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-bold tracking-tight text-balance">
                Sign in to PoliNetwork Auth
              </h1>
              <CardDescription className="text-balance">
                One account for every PoliNetwork application
              </CardDescription>
            </>
          )}
        </CardHeader>
        <CardContent className="space-y-6 pb-8">
          <SignInOptions
            available={available}
            passkeysFirst={passkeysUsed}
            passkeySupported={passkeySupported}
            busy={busy}
            newcomer={!header}
            onSignIn={(method) => void signIn(method)}
          />
          <p className="text-center text-xs leading-5 text-muted-foreground">
            By continuing, you acknowledge that you have read and understood our{" "}
            <a
              href="https://polinetwork.org/privacy"
              aria-label="privacy policy"
              rel="noreferrer noopener"
              className="underline"
              target="_blank"
            >
              Privacy Policy.
            </a>
          </p>
        </CardContent>
      </Card>
      {footer}
      {import.meta.env.DEV && <DevLoginPanel redirect={callbackURL} />}
    </LoginLayout>
  );
}
