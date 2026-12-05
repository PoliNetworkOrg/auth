import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { validate } from "@/lib/validate";
import { ActionError } from "@/lib/action-error";
import {
  MergeRefused,
  dropMergeOffer,
  mergeAccounts,
  previewMerge,
  readMergeOffer,
  type MergeOffer,
} from "./account-merge";
import { auth } from "./index";
import { resolveReturn } from "./link-client";
import { linkRequestFromPath, type LinkApp, type LinkMethod } from "./link-request";
import { actionMiddleware } from "./middleware";
import { SESSION_FRESH_AGE } from "./post-login";

const offerInput = z.object({ offer: z.string().min(16).max(128) });

/**
 * Where the merge goes back to. Started from `/link`, it's the application that asked, when its
 * return address is trusted (`/link` checks it the same way); from the account page, it's Auth.
 */
async function mergeReturn(offer: MergeOffer) {
  // The login whose round-trip started the merge, for the page to name.
  const via = offer.source.providerId;
  const request = linkRequestFromPath(offer.callbackURL);
  if (!request) return { app: null, returnTo: null, method: null, via, next: offer.callbackURL };
  const { app, returnTo } = await resolveReturn(request);
  return {
    app: app as LinkApp | null,
    returnTo,
    method: request.method as LinkMethod,
    via,
    next: offer.callbackURL,
  };
}

/** The signed-in person, and whether they signed in recently enough to merge accounts. */
async function currentSession() {
  const session = await auth.api.getSession({ headers: getRequest().headers });
  if (!session) return null;
  const age = Date.now() - new Date(session.session.createdAt).getTime();
  return { userId: session.user.id, fresh: age < SESSION_FRESH_AGE * 1000 };
}

/**
 * What `/merge` shows for an offer:
 * - `expired`: no such offer, or it ran out (10 minutes after the provider round-trip);
 * - `reauth`: the person must sign in again as the user the link started from, because they're
 *   signed out, signed in as someone else, or signed in too long ago;
 * - `refused`: the two users can't be merged, and why;
 * - `confirm`: both users and what would move.
 */
export const getMergeOffer = createServerFn({ method: "GET" })
  .middleware([actionMiddleware])
  .validator(validate(offerInput))
  .handler(async ({ data }) => {
    const offer = await readMergeOffer(data.offer);
    if (!offer) return { status: "expired" as const };
    const [session, back] = await Promise.all([currentSession(), mergeReturn(offer)]);
    if (!session || session.userId !== offer.into || !session.fresh)
      return { status: "reauth" as const, ...back };
    const preview = await previewMerge(offer);
    if (!preview) return { status: "expired" as const };
    if (preview.refusal) return { status: "refused" as const, refusal: preview.refusal, ...back };
    return { status: "confirm" as const, preview, ...back };
  });

export type MergeOfferDetails = Awaited<ReturnType<typeof getMergeOffer>>;

/**
 * Merges the other user into the signed-in one. The session must be the one the link started
 * from and fresh; the rules are checked again inside the merge's transaction.
 */
export const confirmMerge = createServerFn({ method: "POST" })
  .middleware([actionMiddleware])
  .validator(validate(offerInput))
  .handler(async ({ data }) => {
    const session = await currentSession();
    if (!session) throw new ActionError(401, "Sign in to continue.");
    if (!session.fresh)
      throw new ActionError(403, "Sign in again to confirm the merge, then try once more.");
    const pending = await readMergeOffer(data.offer);
    if (pending && pending.into !== session.userId)
      throw new ActionError(
        403,
        "You're signed in with another account. Sign in with the account you linked from, then try again.",
      );
    try {
      const { offer } = await mergeAccounts(data.offer, session.userId);
      return { status: "merged" as const, next: offer.callbackURL };
    } catch (error) {
      if (error instanceof MergeRefused)
        return { status: "refused" as const, refusal: error.refusal };
      throw error;
    }
  });

/** **Not now**: withdraws the offer, so the address can't be used again. */
export const cancelMerge = createServerFn({ method: "POST" })
  .middleware([actionMiddleware])
  .validator(validate(offerInput))
  .handler(async ({ data }) => {
    const [offer, session] = await Promise.all([readMergeOffer(data.offer), currentSession()]);
    if (offer && session?.userId === offer.into) await dropMergeOffer(data.offer);
  });
