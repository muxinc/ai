import { APICallError } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ai", async importOriginal => ({
  ...(await importOriginal<typeof import("ai")>()),
  embed: vi.fn(),
}));

vi.mock("../../src/lib/mux-assets", () => ({
  getAssetDurationSecondsFromAsset: vi.fn(),
  getPlaybackIdForAsset: vi.fn(),
}));

vi.mock("../../src/lib/providers", () => ({
  createEmbeddingModelFromConfig: vi.fn(),
  resolveEmbeddingModelConfig: vi.fn(),
}));

vi.mock("../../src/lib/workflow-credentials", () => ({
  resolveMuxSigningContext: vi.fn(),
}));

vi.mock("../../src/primitives/transcripts", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/primitives/transcripts")>()),
  fetchTranscriptForAsset: vi.fn(),
}));

const { embed } = await import("ai");
const { MuxAiError } = await import("../../src/lib/mux-ai-error");
const { getAssetDurationSecondsFromAsset, getPlaybackIdForAsset } = await import("../../src/lib/mux-assets");
const { createEmbeddingModelFromConfig, resolveEmbeddingModelConfig } = await import("../../src/lib/providers");
const { resolveMuxSigningContext } = await import("../../src/lib/workflow-credentials");
const { fetchTranscriptForAsset } = await import("../../src/primitives/transcripts");
const { generateEmbeddings } = await import("../../src/workflows/embeddings");

function openAIError(statusCode: number, error: { type: string; code?: string }) {
  return new APICallError({
    message: "OpenAI says something about https://example.test/?sig=SECRET",
    url: "https://api.openai.com/v1/embeddings",
    requestBodyValues: {},
    statusCode,
    responseHeaders: { "x-request-id": "req_123" },
    responseBody: JSON.stringify({ error: { message: "free text", param: null, ...error } }),
    isRetryable: statusCode === 429 || statusCode >= 500,
  });
}

beforeEach(() => {
  vi.resetAllMocks();

  vi.mocked(getPlaybackIdForAsset).mockResolvedValue({
    asset: { id: "asset-123" },
    playbackId: "playback-123",
    policy: "public",
  } as any);
  vi.mocked(getAssetDurationSecondsFromAsset).mockReturnValue(120);
  vi.mocked(resolveMuxSigningContext).mockResolvedValue(undefined);
  vi.mocked(resolveEmbeddingModelConfig).mockReturnValue({ provider: "openai", modelId: "text-embedding-3-small" } as any);
  vi.mocked(createEmbeddingModelFromConfig).mockResolvedValue({} as any);
  vi.mocked(fetchTranscriptForAsset).mockResolvedValue({
    track: { id: "text-track" },
    transcriptText: "The important part is that every output starts from the same evidence.",
  } as any);
  vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2], usage: { tokens: 3 } } as any);
});

describe("generateEmbeddings classified errors", () => {
  const modelFacts = { call: "generate_embedding", provider: "openai", model: "text-embedding-3-small", assetId: "asset-123" };

  it("opts in to classified errors from the shared helpers", async () => {
    await generateEmbeddings("asset-123", { scope: { startTime: 10 } });

    expect(vi.mocked(resolveEmbeddingModelConfig).mock.calls[0][1]).toEqual({ classifiedErrors: true });
    expect(vi.mocked(getPlaybackIdForAsset).mock.calls[0][3]).toEqual({ classifiedErrors: true });
    expect(vi.mocked(fetchTranscriptForAsset).mock.calls[0][2]).toMatchObject({ required: true, classifiedErrors: true });
    expect(vi.mocked(createEmbeddingModelFromConfig).mock.calls[0][3]).toEqual({ classifiedErrors: true });
  });

  it("codes a scope that starts after the asset ends as invalid_scope", async () => {
    await expect(generateEmbeddings("asset-123", { scope: { startTime: 200 } })).rejects.toMatchObject({
      code: "invalid_scope",
      source: "request",
      facts: { reason: "empty_range", startTime: 200 },
    });
  });

  it("codes an unknown chunking strategy as invalid_parameter, without echoing it", async () => {
    const error = await generateEmbeddings("asset-123", { chunkingStrategy: { type: "sentence" } as any }).catch(e => e);

    expect(error).toMatchObject({
      code: "invalid_parameter",
      source: "request",
      facts: { parameter: "chunkingStrategy.type", reason: "not_allowed", allowed: ["token", "vtt"], inputs: ["chunkingStrategy"] },
    });
    expect(error.facts).not.toHaveProperty("value");
    expect(getPlaybackIdForAsset).not.toHaveBeenCalled();
  });

  it("codes a signed asset without signing keys as signing_credentials_missing", async () => {
    vi.mocked(getPlaybackIdForAsset).mockResolvedValue({ asset: { id: "asset-123" }, playbackId: "playback-123", policy: "signed" } as any);

    await expect(generateEmbeddings("asset-123")).rejects.toMatchObject({ code: "signing_credentials_missing", source: "internal" });
  });

  it.each([
    ["token", "   ", undefined],
    ["vtt", "WEBVTT\n\n", { type: "vtt", maxTokens: 500 }],
  ] as const)("codes a transcript with nothing to chunk (%s strategy) as transcript_empty", async (_, transcriptText, chunkingStrategy) => {
    vi.mocked(fetchTranscriptForAsset).mockResolvedValue({ track: { id: "text-track" }, transcriptText } as any);

    await expect(generateEmbeddings("asset-123", chunkingStrategy ? { chunkingStrategy } : {})).rejects.toMatchObject({
      code: "transcript_empty",
      source: "asset",
      facts: { assetId: "asset-123", trackId: "text-track" },
    });
    expect(embed).not.toHaveBeenCalled();
  });

  it("classifies a failed embedding call, naming the call and chunk", async () => {
    vi.mocked(embed).mockRejectedValue(new Error("socket hang up"));

    const error = await generateEmbeddings("asset-123").catch(e => e);

    expect(MuxAiError.is(error)).toBe(true);
    expect(error.facts).toMatchObject({ ...modelFacts, chunkId: "chunk-0" });
  });

  it("keeps a rate-limited call step-retried and a rejected key fatal", async () => {
    vi.useFakeTimers();
    vi.mocked(embed).mockRejectedValue(openAIError(429, { type: "requests", code: "rate_limit_exceeded" }));
    const rateLimited = generateEmbeddings("asset-123").catch(e => e);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    expect(await rateLimited).toMatchObject({ source: "upstream", dependency: "ai_provider", transient: true });

    vi.mocked(embed).mockRejectedValue(openAIError(401, { type: "invalid_request_error", code: "invalid_api_key" }));
    await expect(generateEmbeddings("asset-123")).rejects.toMatchObject({ code: "provider_credentials_rejected", transient: false });
  });

  it("rethrows the failed chunk's own classified error, with every settled chunk's usage", async () => {
    vi.mocked(embed)
      .mockResolvedValueOnce({ embedding: [0.1, 0.2], usage: { tokens: 7 } } as any)
      .mockRejectedValueOnce(openAIError(401, { type: "invalid_request_error", code: "invalid_api_key" }));
    const chunkingStrategy = { type: "token", maxTokens: 8, overlap: 0 } as const;

    const error = await generateEmbeddings("asset-123", { chunkingStrategy }).catch(e => e);

    expect(error).toMatchObject({ code: "provider_credentials_rejected", facts: { ...modelFacts, chunkId: "chunk-1" } });
    expect(error.usage).toMatchObject({ inputTokens: 7 });
  });

  it("counts a failed chunk's own usage once", async () => {
    vi.mocked(embed)
      .mockResolvedValueOnce({ embedding: [0.1, 0.2], usage: { tokens: 7 } } as any)
      .mockRejectedValueOnce(Object.assign(openAIError(401, { type: "invalid_request_error", code: "invalid_api_key" }), { usage: { inputTokens: 5, totalTokens: 5 } }));
    const chunkingStrategy = { type: "token", maxTokens: 8, overlap: 0 } as const;

    const error = await generateEmbeddings("asset-123", { chunkingStrategy }).catch(e => e);

    expect(error.usage).toMatchObject({ inputTokens: 12 });
  });

  it("classifies a chunk step that fails before the model call as internal", async () => {
    vi.mocked(createEmbeddingModelFromConfig).mockRejectedValue(new TypeError("credentials provider broke"));

    const error = await generateEmbeddings("asset-123").catch(e => e);

    expect(error).toMatchObject({ type: "server_error", source: "internal", facts: modelFacts });
  });

  it("keeps provider text and signed URLs out of facts", async () => {
    vi.mocked(embed).mockRejectedValue(openAIError(400, { type: "invalid_request_error" }));

    const error = await generateEmbeddings("asset-123").catch(e => e);

    expect(JSON.stringify(error.facts)).not.toContain("SECRET");
    expect(JSON.stringify(error.facts)).not.toContain("free text");
  });
});
