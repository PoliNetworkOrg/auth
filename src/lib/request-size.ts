/**
 * The largest request body this app reads. The largest real one is the application form: up to
 * 100 redirect URIs and a 20,000-character JWKS (`oidc.functions.ts`). Everything else, Better
 * Auth's forms, passkey responses and token requests, is far smaller.
 */
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;

/**
 * Whether the request's body is at most `limit` bytes. It reads a clone, and stops as soon as
 * the limit is passed, so a request with no `Content-Length` (chunked) is measured too, and the
 * body stays readable for whoever handles the request next.
 */
export async function withinRequestSize(request: Request, limit: number) {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > limit) return false;
  if (!request.body) return true;

  const reader = request.clone().body?.getReader();
  if (!reader) return true;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      size += value.byteLength;
      if (size > limit) return false;
    }
  } finally {
    // The other branch of the tee belongs to the handler; awaiting the cancel could wait on it.
    void reader.cancel().catch((error: unknown) => console.error(error));
  }
}

/** The answer to a body over the limit, as text so the server function client can show it. */
export function requestTooLarge() {
  return new Response("The request is too large.", {
    status: 413,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
