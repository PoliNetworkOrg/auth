import { and, eq } from "drizzle-orm";
import { db } from "@/db/index";
import { oauthClient } from "@/db/schema";
import { linkReturn } from "./link-request";
import { OIDC_CLIENT_REFERENCE } from "./oidc-clients";

/**
 * An enabled application of the shared pool. Clients that agents registered for themselves are
 * left out: anyone can register one, so their redirect URIs vouch for nothing.
 */
async function readPoolClient(clientId: string) {
  const [client] = await db
    .select({
      name: oauthClient.name,
      icon: oauthClient.icon,
      iconDark: oauthClient.iconDark,
      redirectUris: oauthClient.redirectUris,
      disabled: oauthClient.disabled,
    })
    .from(oauthClient)
    .where(
      and(eq(oauthClient.clientId, clientId), eq(oauthClient.referenceId, OIDC_CLIENT_REFERENCE)),
    );
  return client && !client.disabled ? client : null;
}

/** The application and its trusted return address for a request, or neither. */
export async function resolveReturn(data: { clientId?: string; returnTo?: string }) {
  const client = data.clientId ? await readPoolClient(data.clientId) : null;
  return linkReturn(client, data.returnTo);
}
