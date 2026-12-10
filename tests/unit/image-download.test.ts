import { afterEach, describe, expect, it, vi } from "vitest";

import { downloadImageAsBase64, downloadImagesAsBase64 } from "../../src/lib/image-download";
import { MuxAiError } from "../../src/lib/mux-ai-error";

const SIGNED_URL = "https://image.mux.com/playback-123/storyboard.jpg?token=secret-token";
const NO_RETRIES = { retries: 0 };
const CLASSIFIED = { call: "fetch_storyboard" };

function stubFetch(response: Response | Error) {
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (response instanceof Error) {
      throw response;
    }
    return response;
  }));
}

describe("downloadImageAsBase64", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the image as a data URI", async () => {
    stubFetch(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }));

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).resolves.toMatchObject({
      base64Data: "data:image/jpeg;base64,AQID",
      sizeBytes: 3,
    });
  });

  it("raises a missing base64 encoder as an internal error, not a Mux download failure", async () => {
    stubFetch(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("btoa", undefined);

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).rejects.toMatchObject({
      type: "server_error",
      source: "internal",
      transient: false,
      facts: { missing: "btoa" },
    });
  });

  it("names the call fetch_image by default", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(new Response("missing", { status: 404, statusText: "Not Found" }));

    const error = await downloadImageAsBase64(SIGNED_URL, NO_RETRIES).catch(e => e);

    expect(MuxAiError.is(error)).toBe(true);
    expect(error).toMatchObject({ dependency: "mux_video", facts: { call: "fetch_image", status: 404 } });
  });

  it("classifies an HTTP failure as Mux Video's, with the status and no URL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(new Response("missing", { status: 404, headers: { "x-request-id": "req-1" } }));

    const error = await downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED).catch(e => e);

    expect(error).toMatchObject({
      source: "asset",
      dependency: "mux_video",
      transient: false,
      facts: { call: "fetch_storyboard", status: 404, requestId: "req-1" },
    });
    expect(JSON.stringify({ message: error.message, facts: error.facts })).not.toContain("secret-token");
  });

  it("classifies a 5xx that outlasted the download's retries as transient", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(new Response("down", { status: 503 }));

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).rejects.toMatchObject({
      source: "upstream",
      dependency: "mux_video",
      transient: true,
      facts: { call: "fetch_storyboard", status: 503 },
    });
  });

  it("classifies a network failure as no response, so transient", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(new TypeError("fetch failed"));

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).rejects.toMatchObject({
      source: "upstream",
      dependency: "mux_video",
      transient: true,
      facts: { call: "fetch_storyboard" },
    });
  });

  it("classifies a timed-out download as a transient timeout_error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(Object.assign(new Error("aborted"), { name: "AbortError" }));

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).rejects.toMatchObject({
      type: "timeout_error",
      source: "upstream",
      dependency: "mux_video",
      transient: true,
      facts: { call: "fetch_storyboard" },
    });
  });

  it.each([
    ["not_image", new Response("<html></html>", { headers: { "content-type": "text/html" } }), { contentType: "text/html" }],
    ["empty", new Response(new Uint8Array(), { headers: { "content-type": "image/jpeg" } }), {}],
  ] as const)("codes a %s response as image_response_invalid", async (reason, response, facts) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(response);

    await expect(downloadImageAsBase64(SIGNED_URL, NO_RETRIES, CLASSIFIED)).rejects.toMatchObject({
      code: "image_response_invalid",
      source: "upstream",
      dependency: "mux_video",
      // The download stops at the first such reply, so the step runner retries it.
      transient: true,
      retryable: true,
      facts: { call: "fetch_storyboard", reason, ...facts },
    });
  });

  it.each([
    ["a 404", new Response("missing", { status: 404 }), 1],
    ["a 408", new Response("timeout", { status: 408 }), 3],
    ["a 429", new Response("slow down", { status: 429 }), 3],
    ["a 503", new Response("down", { status: 503 }), 3],
    ["a network failure", new TypeError("fetch failed"), 3],
    // Transient, so the step runner retries it, but the download stops at the first one.
    ["a non-image reply", new Response("<html></html>", { headers: { "content-type": "text/html" } }), 1],
  ] as const)("retries %s in the download's own loop only when its error is transient", async (_, response, attempts) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(response);

    const error = await downloadImageAsBase64(SIGNED_URL, { retries: 2, retryDelay: 1, maxRetryDelay: 1 }, CLASSIFIED).catch(e => e);

    expect(error).toBeInstanceOf(MuxAiError);
    expect(fetch).toHaveBeenCalledTimes(attempts);
    // Only retried failures are logged, and never with the URL's signed token.
    expect(warn).toHaveBeenCalledTimes(attempts === 1 ? 0 : attempts + attempts - 1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
  });
});

describe("downloadImagesAsBase64", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("passes the opt-in to each download", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(new Response("missing", { status: 404 }));

    const error = await downloadImagesAsBase64([SIGNED_URL], NO_RETRIES, 5, { call: "fetch_thumbnail" }).catch(e => e);

    expect(error).toMatchObject({ dependency: "mux_video", facts: { call: "fetch_thumbnail", status: 404 } });
  });
});
