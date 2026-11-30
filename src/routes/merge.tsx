import { createFileRoute } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import {
  AppWindow,
  ArrowUp,
  BadgeCheck,
  Clock,
  GitMerge,
  KeyRound,
  LoaderCircle,
  LogIn,
  ShieldCheck,
  UserRoundX,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import { MERGE_METHODS, describeMergeRefusal, type MergeRefusal } from "@/auth/account-merge-rules";
import type { MergeParty, MergePreview } from "@/auth/account-merge";
import {
  withLinkOutcome,
  type LinkApp,
  type LinkMethod,
  type LinkOutcome,
} from "@/auth/link-request";
import {
  cancelMerge,
  confirmMerge,
  getMergeOffer,
  type MergeOfferDetails,
} from "@/auth/merge.functions";
import { LoginLayout, LoginPage } from "@/components/login-page";
import { Actions, Notice } from "@/components/notice";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription } from "@/components/ui/card";
import { UserAvatar } from "@/components/user-avatar";
import { errorMessage } from "@/lib/action-error";

const searchSchema = z.object({
  offer: z.string().min(16).max(128).optional().catch(undefined),
});

/**
 * Where linking a login that belongs to another PoliNetwork account leads: an offer to merge that
 * account into the one the person is signed in with (`src/auth/account-merge.ts`). The address
 * carries only the offer's token, which works for the person who started the link, signed in
 * recently, for 10 minutes. Nothing changes until they confirm.
 */
export const Route = createFileRoute("/merge")({
  head: () => ({
    meta: [{ title: "Merge accounts · PoliNetwork Auth" }, { name: "robots", content: "noindex" }],
  }),
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({ offer: search.offer }),
  loader: ({ deps }): Promise<MergeOfferDetails> | MergeOfferDetails =>
    deps.offer ? getMergeOffer({ data: { offer: deps.offer } }) : { status: "expired" },
  component: MergePage,
});

/** Where the page leads back to: the application that asked through `/link`, if any. */
type Back = {
  app: LinkApp | null;
  returnTo: string | null;
  method: LinkMethod | null;
  /** The login whose round-trip started the merge. */
  via: string;
};

/** Where a way back goes: the application with `outcome`, when it asked, or the account page. */
function backHref(back: Back | null, outcome: LinkOutcome) {
  return back?.returnTo ? withLinkOutcome(back.returnTo, outcome) : "/";
}

function backLabel(back: Back | null) {
  return back?.returnTo && back.app ? `Back to ${back.app.name}` : "Your account";
}

function MergePage() {
  const data = Route.useLoaderData();
  const { offer } = Route.useSearch();
  // After a refusal found only on confirming, or a merge with nowhere else to go.
  const [result, setResult] = useState<
    { status: "refused"; refusal: MergeRefusal } | { status: "merged"; name: string } | null
  >(null);
  const back = data.status === "expired" ? null : data;

  if (result?.status === "merged")
    return (
      <Notice icon={<BadgeCheck />} title="Accounts merged">
        Everything from {result.name} is now part of your PoliNetwork account.
        <Actions>
          <Button asChild className="h-11">
            <a href="/">Your account</a>
          </Button>
        </Actions>
      </Notice>
    );
  if (result?.status === "refused") return <Refused refusal={result.refusal} back={back} />;

  switch (data.status) {
    case "expired":
      return (
        <Notice icon={<Clock />} title="This merge expired">
          For your security, a merge has to be confirmed within a few minutes of linking the
          account. Link it again to start over.
          <Actions>
            <Button asChild className="h-11">
              <a href="/">Your account</a>
            </Button>
          </Actions>
        </Notice>
      );
    case "refused":
      return <Refused refusal={data.refusal} back={data} />;
    case "reauth":
      return <Reauth offer={offer!} back={data} />;
    case "confirm":
      return <Confirm offer={offer!} data={data} onResult={setResult} />;
  }
}

function Refused({ refusal, back }: { refusal: MergeRefusal; back: Back | null }) {
  const copy = describeMergeRefusal(refusal);
  return (
    <Notice icon={<UserRoundX />} title={copy.title}>
      {copy.message}
      <Actions>
        {/* Entra didn't answer: the offer still stands, so the same page can check again. */}
        {refusal.code === "unverified" ? (
          <>
            <Button type="button" className="h-11" onClick={() => window.location.reload()}>
              Try again
            </Button>
            <Button asChild variant="outline" className="h-11 bg-card">
              <a href={backHref(back, { error: "failed" })}>{backLabel(back)}</a>
            </Button>
          </>
        ) : (
          <Button asChild className="h-11">
            <a href={backHref(back, { error: "account_in_use" })}>{backLabel(back)}</a>
          </Button>
        )}
      </Actions>
    </Notice>
  );
}

/** Merging needs a recent sign-in as the account the link started from. */
function Reauth({ offer, back }: { offer: string; back: Back }) {
  const method = Object.hasOwn(MERGE_METHODS, back.via)
    ? MERGE_METHODS[back.via as keyof typeof MERGE_METHODS]
    : null;
  return (
    <LoginPage
      callbackURL={`/merge?offer=${encodeURIComponent(offer)}`}
      header={
        <>
          <div className="mx-auto flex size-14 items-center justify-center text-muted-foreground [&>svg]:size-6">
            <LogIn />
          </div>
          <h1 className="mt-5 text-2xl font-bold tracking-tight text-balance">
            Sign in again to merge accounts
          </h1>
          <CardDescription>
            For your security, merging two accounts needs a recent sign-in. Sign in with the account
            you were using when you linked {method ?? "the other login"}: it's the one that stays.
          </CardDescription>
        </>
      }
      footer={
        <Button asChild variant="ghost" className="h-11 self-center">
          <a href={backHref(back, { error: "cancelled" })}>Not now</a>
        </Button>
      }
    />
  );
}

function Confirm({
  offer,
  data,
  onResult,
}: {
  offer: string;
  data: Extract<MergeOfferDetails, { status: "confirm" }>;
  onResult: (
    result: { status: "refused"; refusal: MergeRefusal } | { status: "merged"; name: string },
  ) => void;
}) {
  const [busy, setBusy] = useState<"merge" | "cancel" | null>(null);
  const { preview } = data;
  const { into, from } = preview;
  const sourceName = MERGE_METHODS[preview.source.providerId as keyof typeof MERGE_METHODS];
  const sourceLabel = from.accounts.find(
    (entry) =>
      entry.providerId === preview.source.providerId &&
      entry.accountId === preview.source.accountId,
  )?.label;

  async function merge() {
    setBusy("merge");
    try {
      const result = await confirmMerge({ data: { offer } });
      if (result.status === "refused") return onResult(result);
      // From `/link`: its page checks the link and goes back to the application.
      if (data.method) {
        window.location.assign(result.next);
        return;
      }
      onResult({ status: "merged", name: from.name });
    } catch (cause) {
      toast.error(errorMessage(cause, "Unable to merge the accounts. Please try again."));
    }
    setBusy(null);
  }

  async function cancel() {
    setBusy("cancel");
    await cancelMerge({ data: { offer } }).catch(() => undefined);
    window.location.assign(backHref(data, { error: "cancelled" }));
  }

  return (
    <LoginLayout wide>
      <Card>
        <CardContent className="space-y-6 px-6 pt-8 pb-8 sm:px-8">
          <div className="mx-auto flex size-14 items-center justify-center rounded-2xl border bg-background text-primary [&>svg]:size-6">
            <GitMerge aria-hidden="true" />
          </div>
          <div className="text-center">
            <h1 className="text-2xl font-bold tracking-tight text-balance">
              Merge your two PoliNetwork accounts?
            </h1>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              The {sourceName} account you just linked
              {sourceLabel ? (
                <>
                  {" "}
                  (<span className="font-medium text-foreground">{sourceLabel}</span>)
                </>
              ) : null}{" "}
              already belongs to another PoliNetwork account. If both accounts are yours, merge
              them: you keep the one you're signed in with, and everything from the other moves into
              it.
            </p>
          </div>

          <div className="space-y-2">
            <Party party={into} caption="You're signed in with this one. It stays." />
            <div className="flex justify-center text-muted-foreground">
              <ArrowUp className="size-4" aria-hidden="true" />
            </div>
            <Party party={from} caption="Merged into it, then removed." />
          </div>

          <Moves preview={preview} />

          <ul className="space-y-2 text-sm leading-6 text-muted-foreground">
            <li>
              The other account stops existing, and it's signed out everywhere. PoliNetwork's
              services are told it's now you.
            </li>
            <li>
              {from.accounts.some((entry) => entry.providerId === "pn-entra")
                ? "Your name will come from PoliNetwork APS, as the association's directory has it, and you won't be able to edit it here."
                : `Your name stays ${into.name}.`}
            </li>
          </ul>

          <div className="grid gap-3 sm:grid-cols-2">
            <Button
              type="button"
              variant="outline"
              className="h-11 bg-card"
              disabled={busy !== null}
              onClick={() => void cancel()}
            >
              {busy === "cancel" && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              Not now
            </Button>
            <Button
              type="button"
              className="h-11"
              disabled={busy !== null}
              onClick={() => void merge()}
            >
              {busy === "merge" ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <GitMerge aria-hidden="true" />
              )}
              Merge accounts
            </Button>
          </div>
        </CardContent>
      </Card>
    </LoginLayout>
  );
}

function methodsOf(party: MergeParty) {
  return party.accounts
    .map((entry) => MERGE_METHODS[entry.providerId as keyof typeof MERGE_METHODS])
    .filter(Boolean)
    .join(" · ");
}

function Party({ party, caption }: { party: MergeParty; caption: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border bg-muted/40 p-3">
      <div className="size-9 shrink-0 overflow-hidden rounded-full border bg-background text-xs font-semibold text-muted-foreground">
        <UserAvatar name={party.name} image={party.image} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{party.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {methodsOf(party) || "No linked accounts"}
          {" · since "}
          {new Date(party.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
        </p>
        <p className="text-xs text-muted-foreground">{caption}</p>
      </div>
    </div>
  );
}

/** Everything that moves from the other account, grouped the way the account page shows it. */
function Moves({ preview }: { preview: MergePreview }) {
  const { from } = preview;
  const logins = from.accounts.filter(
    (entry) => entry.providerId === "google" || entry.providerId === "pn-entra",
  );
  const verified = from.accounts.filter(
    (entry) => entry.providerId === "telegram" || entry.providerId === "polimi-email",
  );
  const held = new Set(preview.rolesAlreadyHeld);
  const newRoles = from.roles.filter((role) => !held.has(role.key));
  const keptRoles = from.roles.filter((role) => held.has(role.key));

  const rows: { icon: ReactNode; title: string; items: string[] }[] = [
    {
      icon: <LogIn />,
      title: "Ways to sign in",
      items: logins.map(
        (entry) =>
          `${MERGE_METHODS[entry.providerId as keyof typeof MERGE_METHODS]}${entry.label ? ` · ${entry.label}` : ""}`,
      ),
    },
    {
      icon: <BadgeCheck />,
      title: "Verified accounts",
      items: verified.map((entry) =>
        entry.providerId === "telegram"
          ? `Telegram${entry.label ? ` · ${entry.label}` : ""}`
          : `Polimi email · ${entry.label}${
              entry.validUntil && new Date(entry.validUntil) > new Date()
                ? ` (student until ${new Date(entry.validUntil).toLocaleDateString(undefined, { dateStyle: "medium" })})`
                : ""
            }`,
      ),
    },
    {
      icon: <KeyRound />,
      title: "Passkeys",
      items: from.passkeys ? [from.passkeys === 1 ? "1 passkey" : `${from.passkeys} passkeys`] : [],
    },
    {
      icon: <ShieldCheck />,
      title: "Roles",
      items: [
        ...newRoles.map((role) => role.name),
        ...(keptRoles.length
          ? [`Already yours, kept once: ${keptRoles.map((role) => role.name).join(", ")}`]
          : []),
      ],
    },
    { icon: <AppWindow />, title: "Applications", items: from.applications },
  ].filter((row) => row.items.length > 0);

  return (
    <section aria-labelledby="merge-moves" className="rounded-xl border p-4">
      <h2 id="merge-moves" className="text-sm font-semibold">
        What moves to your account
      </h2>
      <ul className="mt-3 space-y-3">
        {rows.map((row) => (
          <li key={row.title} className="flex gap-3">
            <div className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">{row.icon}</div>
            <div className="min-w-0">
              <p className="text-sm font-medium">{row.title}</p>
              {row.items.map((item) => (
                <p key={item} className="text-xs break-words text-muted-foreground">
                  {item}
                </p>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
