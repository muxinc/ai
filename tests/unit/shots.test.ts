import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getShotsForAsset,
  requestShotsForAsset,
  waitForShotsForAsset,
} from "../../src/primitives/shots";

const MOCK_PENDING_RESPONSE = {
  status: "pending" as const,
  created_at: "1773108428",
};

const MOCK_ERRORED_RESPONSE = {
  status: "errored" as const,
  created_at: "1773108428",
  errors: {
    type: "arbitrary string",
    messages: ["string", "array"],
  },
};

const MOCK_COMPLETED_RESPONSE = {
  status: "completed" as const,
  created_at: "1773108428",
  shots_manifest_url: "https://stream.mux.com/aicontext/test-asset/shots.json?signature=test",
};

const MOCK_SHOTS_MANIFEST = {
  shots: [
    {
      start_time: 0.0416667,
      shot_preview_image_url: "https://stream.mux.com/aicontext/test-asset/shot_0.webp?signature=first",
    },
    {
      start_time: 2.75,
      shot_preview_image_url: "https://stream.mux.com/aicontext/test-asset/shot_1.webp?signature=second",
    },
  ],
};

vi.mock("../../src/lib/client-factory", () => ({
  getMuxClientFromEnv: vi.fn(),
}));

const mockRetrieveShots = vi.fn();
const mockGenerateShots = vi.fn();
const mockFetch = vi.fn();
const mockCreateClient = vi.fn(() => ({
  video: { assets: { retrieveShots: mockRetrieveShots, generateShots: mockGenerateShots } },
}));

const { getMuxClientFromEnv } = await import("../../src/lib/client-factory");

/** Mux answered, but with something unusable: step-retried, as the plain errors before were. */
function unusableResponse(call: string, facts: Record<string, unknown>) {
  return { code: "dependency_response_failed", type: "processing_error", source: "upstream", dependency: "mux_video", transient: true, retryable: true, facts: { call, ...facts } };
}

beforeEach(() => {
  vi.resetAllMocks();
  mockCreateClient.mockImplementation(() => ({
    video: { assets: { retrieveShots: mockRetrieveShots, generateShots: mockGenerateShots } },
  }));
  vi.stubGlobal("fetch", mockFetch);
  vi.mocked(getMuxClientFromEnv).mockResolvedValue({
    createClient: mockCreateClient,
  } as any);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("requestShotsForAsset", () => {
  it("returns transformed pending result", async () => {
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);

    const result = await requestShotsForAsset("test-asset-123");

    expect(result).toEqual({
      status: "pending",
      createdAt: "1773108428",
    });
  });

  it("calls generateShots with the asset ID and an empty body", async () => {
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);

    await requestShotsForAsset("test-asset-123");

    expect(mockGenerateShots).toHaveBeenCalledWith("test-asset-123", {});
  });

  it("passes credentials through to the mux client factory", async () => {
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    const credentials = {
      muxTokenId: "token-id",
      muxTokenSecret: "token-secret",
    };

    await requestShotsForAsset("test-asset-123", { credentials });

    expect(getMuxClientFromEnv).toHaveBeenCalledWith(credentials);
  });
});

describe("getShotsForAsset", () => {
  it("returns transformed pending result", async () => {
    mockRetrieveShots.mockResolvedValue(MOCK_PENDING_RESPONSE);

    const result = await getShotsForAsset("test-asset-123");

    expect(result).toEqual({
      status: "pending",
      createdAt: "1773108428",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fetches and transforms completed shots from a manifest URL", async () => {
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(MOCK_SHOTS_MANIFEST),
    });

    const result = await getShotsForAsset("test-asset-123");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://stream.mux.com/aicontext/test-asset/shots.json?signature=test",
    );
    expect(result).toEqual({
      status: "completed",
      createdAt: "1773108428",
      shots: [
        {
          startTime: 0.0416667,
          imageUrl: "https://stream.mux.com/aicontext/test-asset/shot_0.webp?signature=first",
        },
        {
          startTime: 2.75,
          imageUrl: "https://stream.mux.com/aicontext/test-asset/shot_1.webp?signature=second",
        },
      ],
    });
  });

  it("falls back to the deprecated image_url field with a warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        shots: [
          {
            start_time: 0.0416667,
            image_url: "https://stream.mux.com/aicontext/test-asset/shot_0.webp?signature=legacy",
          },
        ],
      }),
    });

    const result = await getShotsForAsset("test-asset-123");

    expect(result).toEqual({
      status: "completed",
      createdAt: "1773108428",
      shots: [
        {
          startTime: 0.0416667,
          imageUrl: "https://stream.mux.com/aicontext/test-asset/shot_0.webp?signature=legacy",
        },
      ],
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("image_url"));
  });

  it("returns transformed errored result", async () => {
    mockRetrieveShots.mockResolvedValue(MOCK_ERRORED_RESPONSE);

    const result = await getShotsForAsset("test-asset-123");

    expect(result).toEqual({
      status: "errored",
      createdAt: "1773108428",
      error: {
        type: "arbitrary string",
        messages: ["string", "array"],
      },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("calls retrieveShots with the asset ID", async () => {
    mockRetrieveShots.mockResolvedValue(MOCK_PENDING_RESPONSE);

    await getShotsForAsset("test-asset-123");

    expect(mockRetrieveShots).toHaveBeenCalledWith("test-asset-123");
  });

  it("returns skipped and deleted as terminal results", async () => {
    // Live payload for an audio-only asset; `id` is returned but not typed by the SDK.
    mockRetrieveShots.mockResolvedValue({ status: "skipped", id: "fxZCiiucFNyeQ7b7XPYzUYQ6O2p8IXC8g4sGxfku9yum971YOHZWnQ", created_at: "1790966334" });
    await expect(getShotsForAsset("test-asset-123")).resolves.toEqual({ status: "skipped", createdAt: "1790966334" });

    mockRetrieveShots.mockResolvedValue({ status: "deleted", created_at: "1773108428" });
    await expect(getShotsForAsset("test-asset-123")).resolves.toEqual({ status: "deleted", createdAt: "1773108428" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("codes a status this library does not handle as an unusable Mux response", async () => {
    mockRetrieveShots.mockResolvedValue({ status: "unexpected", created_at: "1773108428" });
    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject(unusableResponse("get_shots", { reason: "unsupported_status", shotsStatus: "unexpected" }));
  });

  it("codes a completed response without a manifest URL as an unusable Mux response", async () => {
    mockRetrieveShots.mockResolvedValue({ status: "completed", created_at: "1773108428" });

    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject(unusableResponse("get_shots", { reason: "manifest_url_missing" }));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("classifies a failed shots fetch with the Mux Video API rules", async () => {
    mockRetrieveShots.mockRejectedValue(Object.assign(new Error("Service Unavailable"), { status: 503 }));

    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject({
      code: "dependency_server_error",
      dependency: "mux_video",
      transient: true,
      facts: { call: "get_shots", status: 503, assetId: "test-asset-123" },
    });
  });

  it.each([
    [503, "dependency_server_error", true],
    [404, "dependency_not_found", false],
  ])("classifies a manifest fetch answered %i by its status", async (status, code, transient) => {
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue(new Response("nope", { status }));

    const error = await getShotsForAsset("test-asset-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code, dependency: "mux_video", transient, facts: { call: "fetch_shots_manifest", status } });
    // The manifest URL is signed: it stays out of facts.
    expect(JSON.stringify((error as { facts: unknown }).facts)).not.toContain("signature");
  });

  it("retries a manifest fetch that got no response", async () => {
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockRejectedValue(new TypeError("fetch failed"));

    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject({
      code: "dependency_no_response",
      dependency: "mux_video",
      transient: true,
      facts: { call: "fetch_shots_manifest" },
    });
  });

  it.each([
    ["isn't JSON", "not json"],
    ["has no shots array", JSON.stringify({ shots: "nope" })],
  ])("codes a manifest that %s as an unusable Mux response", async (_label, body) => {
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }));

    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject(unusableResponse("fetch_shots_manifest", { reason: "manifest_invalid" }));
  });

  it.each([
    ["start_time", { shots: [{ start_time: 0, shot_preview_image_url: "https://example.com/0.webp" }, { start_time: "x", shot_preview_image_url: "https://example.com/1.webp" }] }, "1"],
    ["shot_preview_image_url", { shots: [{ start_time: 0 }] }, "0"],
  ])("codes a manifest shot with an invalid %s as an unusable Mux response", async (field, manifest, index) => {
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue(new Response(JSON.stringify(manifest), { status: 200 }));

    await expect(getShotsForAsset("test-asset-123")).rejects.toMatchObject(unusableResponse("fetch_shots_manifest", { reason: "manifest_invalid", field, index }));
  });
});

describe("requestShotsForAsset failures", () => {
  it("codes a request that doesn't leave shots pending as an unusable Mux response", async () => {
    mockGenerateShots.mockResolvedValue({ status: "deleted", created_at: "1773108428" });

    await expect(requestShotsForAsset("test-asset-123")).rejects.toMatchObject(
      unusableResponse("request_shots", { reason: "unexpected_status", shotsStatus: "deleted", assetId: "test-asset-123" }),
    );
  });

  it("classifies a failed request with the Mux Video API rules", async () => {
    mockGenerateShots.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));

    await expect(requestShotsForAsset("test-asset-123")).rejects.toMatchObject({
      code: "account_credentials_rejected",
      dependency: "mux_video",
      transient: false,
      facts: { call: "request_shots", status: 401, assetId: "test-asset-123" },
    });
  });
});

describe("waitForShotsForAsset", () => {
  it("requests shots and polls until completed", async () => {
    vi.useFakeTimers();
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    mockRetrieveShots
      .mockResolvedValueOnce(MOCK_PENDING_RESPONSE)
      .mockResolvedValueOnce(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(MOCK_SHOTS_MANIFEST),
    });

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 100,
      maxAttempts: 5,
    });
    const expectation = expect(promise).resolves.toEqual({
      status: "completed",
      createdAt: "1773108428",
      shots: [
        {
          startTime: 0.0416667,
          imageUrl: "https://stream.mux.com/aicontext/test-asset/shot_0.webp?signature=first",
        },
        {
          startTime: 2.75,
          imageUrl: "https://stream.mux.com/aicontext/test-asset/shot_1.webp?signature=second",
        },
      ],
    });

    await vi.runAllTimersAsync();
    await expectation;

    expect(mockGenerateShots).toHaveBeenCalledTimes(1);
    expect(mockRetrieveShots).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("continues polling when shots were already requested previously", async () => {
    vi.useFakeTimers();
    mockGenerateShots.mockRejectedValue({
      status: 400,
      error: {
        error: {
          type: "invalid_parameters",
          messages: ["Shots generation has already been requested"],
        },
      },
      message: "400 invalid_parameters",
    });
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(MOCK_SHOTS_MANIFEST),
    });

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 100,
      maxAttempts: 3,
    });
    const expectation = expect(promise).resolves.toMatchObject({
      status: "completed",
    });

    await vi.runAllTimersAsync();
    await expectation;

    expect(mockGenerateShots).toHaveBeenCalledTimes(1);
    expect(mockRetrieveShots).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("can poll without creating a request first", async () => {
    vi.useFakeTimers();
    mockRetrieveShots.mockResolvedValue(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(MOCK_SHOTS_MANIFEST),
    });

    const promise = waitForShotsForAsset("test-asset-123", {
      createIfMissing: false,
      pollIntervalMs: 100,
      maxAttempts: 3,
    });
    const expectation = expect(promise).resolves.toMatchObject({
      status: "completed",
    });

    await vi.runAllTimersAsync();
    await expectation;
    expect(mockGenerateShots).not.toHaveBeenCalled();
    expect(mockRetrieveShots).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("throws a timeout error when shots never complete", async () => {
    vi.useFakeTimers();
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    mockRetrieveShots.mockResolvedValue(MOCK_PENDING_RESPONSE);

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 100,
      maxAttempts: 3,
    });
    const expectation = expect(promise).rejects.toMatchObject({
      code: "shots_generation_timeout",
      facts: { assetId: "test-asset-123", attempts: 3, lastStatus: "pending" },
    });

    await vi.runAllTimersAsync();
    await expectation;
    expect(mockRetrieveShots).toHaveBeenCalledTimes(3);
  });

  it("throws immediately when shots enter an errored terminal state", async () => {
    vi.useFakeTimers();
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    mockRetrieveShots.mockResolvedValue(MOCK_ERRORED_RESPONSE);

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 100,
      maxAttempts: 3,
    });
    const expectation = expect(promise).rejects.toMatchObject({ code: "shots_generation_failed", facts: { assetId: "test-asset-123" } });

    await vi.runAllTimersAsync();
    await expectation;
    expect(mockRetrieveShots).toHaveBeenCalledTimes(1);
  });

  it("throws a validation error instead of polling when shots are skipped", async () => {
    vi.useFakeTimers();
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    mockRetrieveShots.mockResolvedValue({ status: "skipped", created_at: "1790966334" });

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 100,
      maxAttempts: 3,
    });
    const expectation = expect(promise).rejects.toMatchObject({
      code: "shots_generation_skipped",
      type: "validation_error",
      source: "asset",
      retryable: false,
      facts: { assetId: "test-asset-123" },
    });

    await vi.runAllTimersAsync();
    await expectation;
    expect(mockRetrieveShots).toHaveBeenCalledTimes(1);
  });

  it("enforces a minimum poll interval when zero is provided", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    mockGenerateShots.mockResolvedValue(MOCK_PENDING_RESPONSE);
    mockRetrieveShots
      .mockResolvedValueOnce(MOCK_PENDING_RESPONSE)
      .mockResolvedValueOnce(MOCK_COMPLETED_RESPONSE);
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(MOCK_SHOTS_MANIFEST),
    });

    const promise = waitForShotsForAsset("test-asset-123", {
      pollIntervalMs: 0,
      maxAttempts: 2,
    });
    const expectation = expect(promise).resolves.toMatchObject({
      status: "completed",
    });

    await vi.runAllTimersAsync();
    await expectation;

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
