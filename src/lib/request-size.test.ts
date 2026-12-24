import { describe, expect, it } from "vite-plus/test";

import { MAX_REQUEST_BODY_BYTES, requestTooLarge, withinRequestSize } from "./request-size";

const CHUNK = 16 * 1024;

/** A POST whose body is `total` bytes, streamed in chunks, counting how much was pulled. */
function streamedRequest(total: number, { declareLength }: { declareLength: boolean }) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= total) return controller.close();
        const size = Math.min(CHUNK, total - pulled);
        pulled += size;
        controller.enqueue(new Uint8Array(size).fill(97));
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://localhost/api/auth/sign-in/social", {
    method: "POST",
    body,
    headers: declareLength ? { "content-length": String(total) } : {},
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => pulled };
}

describe("withinRequestSize", () => {
  it("refuses a declared length over the limit without reading the body", async () => {
    const { request, pulled } = streamedRequest(MAX_REQUEST_BODY_BYTES + 1, {
      declareLength: true,
    });
    expect(await withinRequestSize(request, MAX_REQUEST_BODY_BYTES)).toBe(false);
    expect(pulled()).toBe(0);
  });

  it("refuses a body with no declared length once it passes the limit", async () => {
    const { request, pulled } = streamedRequest(40 * 1024 * 1024, { declareLength: false });
    expect(await withinRequestSize(request, MAX_REQUEST_BODY_BYTES)).toBe(false);
    expect(pulled()).toBeGreaterThan(MAX_REQUEST_BODY_BYTES);
    expect(pulled()).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES + 4 * CHUNK);
  });

  it("accepts a body at the limit and leaves it readable", async () => {
    const { request } = streamedRequest(MAX_REQUEST_BODY_BYTES, { declareLength: false });
    expect(await withinRequestSize(request, MAX_REQUEST_BODY_BYTES)).toBe(true);
    expect((await request.arrayBuffer()).byteLength).toBe(MAX_REQUEST_BODY_BYTES);
  });

  it("accepts a request with no body", async () => {
    const request = new Request("http://localhost/api/auth/sign-out", { method: "POST" });
    expect(await withinRequestSize(request, MAX_REQUEST_BODY_BYTES)).toBe(true);
  });
});

describe("requestTooLarge", () => {
  it("answers 413 with a text body", async () => {
    const response = requestTooLarge();
    expect(response.status).toBe(413);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await response.text()).not.toBe("");
  });
});
