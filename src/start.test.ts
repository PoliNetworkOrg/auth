import { flattenMiddlewares } from "@tanstack/react-start";
import { describe, expect, it, vi } from "vite-plus/test";

const ORIGIN = "https://auth.test";

vi.mock("@/env", () => ({ env: { BETTER_AUTH_URL: ORIGIN } }));
vi.mock("@tanstack/react-start/server", () => ({ getResponseStatus: () => 200 }));

type Context = Record<string, unknown> & { request: Request; response?: Response };
type Server = (ctx: Context & { next: () => Promise<Context> }) => unknown;

/**
 * Runs the request middleware of `src/start.ts` as Start does, in front of a handler that reads
 * the whole body, as server functions and Better Auth's routes do.
 */
async function serve(request: Request, handlerType: "serverFn" | "router") {
  const { startInstance } = await import("./start");
  const { requestMiddleware = [] } = await startInstance.getOptions();
  const servers = flattenMiddlewares(requestMiddleware as never)
    .map((middleware) => (middleware as { options: { server?: Server } }).options.server)
    .filter((server): server is Server => server !== undefined);
  let read: number | undefined;
  const ctx: Context = {
    request,
    pathname: new URL(request.url).pathname,
    handlerType,
    context: {},
  };
  const run = async (index: number): Promise<Context> => {
    const server = servers[index];
    if (!server) {
      read = (await request.arrayBuffer()).byteLength;
      return { ...ctx, response: new Response("ok") };
    }
    const out = await server({ ...ctx, next: () => run(index + 1) });
    return out instanceof Response ? { ...ctx, response: out } : (out as Context);
  };
  const { response } = await run(0);
  return { status: response!.status, read };
}

function post(path: string, size: number) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ padding: "a".repeat(size) }),
  });
}

describe("request body size", () => {
  it.each([
    ["a server function", "/_serverFn/abc", "serverFn"],
    ["a Better Auth route", "/api/auth/passkey/verify-authentication", "router"],
  ] as const)("refuses a 300 KiB body sent to %s", async (_, path, handlerType) => {
    const { status, read } = await serve(post(path, 300 * 1024), handlerType);
    expect(status).toBe(413);
    expect(read).toBeUndefined();
  });

  it.each([
    ["a server function", "/_serverFn/abc", "serverFn"],
    ["a Better Auth route", "/api/auth/passkey/verify-authentication", "router"],
  ] as const)("passes a 200 KB body on to %s", async (_, path, handlerType) => {
    const { status, read } = await serve(post(path, 200_000), handlerType);
    expect(status).toBe(200);
    expect(read).toBeGreaterThan(200_000);
  });
});
