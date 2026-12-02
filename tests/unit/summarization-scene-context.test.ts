import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(),
  Output: {
    object: vi.fn(() => ({})),
  },
}));

vi.mock("../../src/lib/mux-assets", () => ({
  getAssetDurationSecondsFromAsset: vi.fn(),
  getPlaybackIdForAsset: vi.fn(),
  getVideoTrackDurationSecondsFromAsset: vi.fn(),
  isAudioOnlyAsset: vi.fn(),
}));

vi.mock("../../src/lib/providers", () => ({
  createLanguageModelFromConfig: vi.fn(),
  resolveLanguageModelConfig: vi.fn(),
}));

vi.mock("../../src/lib/workflow-credentials", () => ({
  resolveMuxSigningContext: vi.fn(),
}));

vi.mock("../../src/primitives/storyboards", () => ({
  getStoryboardUrl: vi.fn(),
}));

vi.mock("../../src/primitives/transcripts", () => ({
  fetchTranscriptForAsset: vi.fn(),
  getReadyTextTracks: vi.fn(() => []),
  getReliableLanguageCode: vi.fn(),
}));

const { generateText } = await import("ai");
const {
  getAssetDurationSecondsFromAsset,
  getPlaybackIdForAsset,
  getVideoTrackDurationSecondsFromAsset,
  isAudioOnlyAsset,
} = await import("../../src/lib/mux-assets");
const { createLanguageModelFromConfig, resolveLanguageModelConfig } = await import("../../src/lib/providers");
const { resolveMuxSigningContext } = await import("../../src/lib/workflow-credentials");
const { getStoryboardUrl } = await import("../../src/primitives/storyboards");
const { fetchTranscriptForAsset } = await import("../../src/primitives/transcripts");
const { getSummaryAndTags } = await import("../../src/workflows/summarization");

type GenerateTextRequest = Parameters<typeof generateText>[0];

/** The parts of the request's first (user) message. */
function userContent(request: GenerateTextRequest) {
  const content = request.messages?.[0]?.content;
  if (!Array.isArray(content)) {
    throw new TypeError("Expected the first message to have content parts.");
  }
  return content;
}

/** The text of the request's first message part. */
function promptText(request: GenerateTextRequest): string {
  const part = userContent(request)[0];
  if (part?.type !== "text") {
    throw new TypeError("Expected the first message part to be text.");
  }
  return part.text;
}

const sceneContext = [
  {
    scene_index: 0,
    start_ms: 0,
    end_ms: 30_000,
    title: "Problem introduction",
    audible_narrative: "The presenter explains why independent analysis disagrees.",
    visual_narrative: "A diagram shows disconnected processing stages.",
    blended_narrative: "The presenter uses a diagram to introduce the problem.",
    notable_audible_concepts: ["shared evidence"],
    notable_visual_concepts: ["workflow diagram"],
    shot_count: 3,
  },
  {
    scene_index: 1,
    start_ms: 30_000,
    end_ms: 60_000,
    title: "Unified workflow",
    blended_narrative: "The disconnected stages converge into one pipeline.",
  },
];

beforeEach(() => {
  vi.resetAllMocks();

  vi.mocked(getPlaybackIdForAsset).mockResolvedValue({
    asset: {
      id: "asset-123",
      duration: 120,
      tracks: [{ type: "video", duration: 120 }],
    },
    playbackId: "playback-123",
    policy: "public",
  } as any);
  vi.mocked(getAssetDurationSecondsFromAsset).mockReturnValue(120);
  vi.mocked(getVideoTrackDurationSecondsFromAsset).mockReturnValue(120);
  vi.mocked(isAudioOnlyAsset).mockReturnValue(false);
  vi.mocked(resolveMuxSigningContext).mockResolvedValue(undefined);
  vi.mocked(resolveLanguageModelConfig).mockReturnValue({
    provider: "openai",
    modelId: "test-model",
  } as any);
  vi.mocked(createLanguageModelFromConfig).mockResolvedValue({ provider: "openai.responses", modelId: "test-model" } as any);
  vi.mocked(fetchTranscriptForAsset).mockResolvedValue({
    track: { id: "text-track", language_code: "en", status: "ready", type: "text" },
    transcriptText: "The important part is that every output starts from the same evidence.",
  } as any);
  vi.mocked(getStoryboardUrl).mockResolvedValue("https://image.example/storyboard.jpg");
  vi.mocked(generateText).mockResolvedValue({
    finishReason: "stop",
    output: {
      title: "Building Reliable Video Workflows",
      description: "A presenter connects separate analysis stages into one shared workflow.",
      keywords: ["video workflows", "shared evidence"],
    },
    text: JSON.stringify({
      title: "Building Reliable Video Workflows",
      description: "A presenter connects separate analysis stages into one shared workflow.",
      keywords: ["video workflows", "shared evidence"],
    }),
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: 0,
      cachedInputTokens: 0,
    },
  } as any);
});

describe("summarization scene context", () => {
  it("augments the storyboard and transcript with ordered scene context", async () => {
    const result = await getSummaryAndTags("asset-123", {
      sceneContext,
    });

    expect(getStoryboardUrl).toHaveBeenCalledOnce();
    expect(result.storyboardUrl).toBe("https://image.example/storyboard.jpg");

    const request = vi.mocked(generateText).mock.calls[0][0];
    expect(request.system).toContain("Ordered scene context");
    expect(request.system).toContain("Use all provided evidence together");
    expect(userContent(request)).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("<scene_context format=\"json\" order=\"scene_index_ascending\">"),
      }),
      {
        type: "image",
        image: "https://image.example/storyboard.jpg",
      },
    ]);
    expect(promptText(request)).toContain(JSON.stringify(sceneContext));
    expect(promptText(request)).toContain(
      "The important part is that every output starts from the same evidence.",
    );
    expect(promptText(request)).toContain("Follow scene_index order");
  });

  it("combines scene context with a scoped storyboard when requested", async () => {
    await getSummaryAndTags("asset-123", {
      sceneContext,
      scope: { startTime: 10, endTime: 100 },
    });

    expect(getStoryboardUrl).toHaveBeenCalledWith(
      "playback-123",
      640,
      false,
      undefined,
      { startTime: 10, endTime: 100 },
    );

    const request = vi.mocked(generateText).mock.calls[0][0];
    expect(userContent(request)).toEqual([
      expect.objectContaining({ type: "text", text: expect.stringContaining("<scene_context") }),
      {
        type: "image",
        image: "https://image.example/storyboard.jpg",
      },
    ]);
  });

  it("preserves the storyboard prompt path when scene context is absent", async () => {
    await getSummaryAndTags("asset-123");

    expect(getStoryboardUrl).toHaveBeenCalledOnce();
    const request = vi.mocked(generateText).mock.calls[0][0];
    expect(request.system).toContain("storyboard interpretation");
    expect(request.system).not.toContain("ordered scene context");
    expect(promptText(request)).not.toContain("<scene_context");
    expect(promptText(request)).toContain(
      "Analyze the storyboard frames and generate metadata that captures the essence of the video content.",
    );
  });

  it("combines scene context and storyboard when the transcript is omitted", async () => {
    await getSummaryAndTags("asset-123", {
      includeTranscript: false,
      sceneContext,
    });

    expect(fetchTranscriptForAsset).not.toHaveBeenCalled();
    expect(getStoryboardUrl).toHaveBeenCalledOnce();
    const request = vi.mocked(generateText).mock.calls[0][0];
    expect(userContent(request)).toEqual([
      expect.objectContaining({ type: "text", text: expect.stringContaining("<scene_context") }),
      {
        type: "image",
        image: "https://image.example/storyboard.jpg",
      },
    ]);
    expect(promptText(request)).not.toContain("<transcript");
  });
});

describe("summarization reasoning provider options", () => {
  beforeEach(() => {
    vi.mocked(createLanguageModelFromConfig).mockResolvedValue({ provider: "openai.responses", modelId: "gpt-6-luna" } as any);
  });

  it.each([false, true])("skips reasoning on OpenAI models that support it (audio only: %s)", async (audioOnly) => {
    vi.mocked(isAudioOnlyAsset).mockReturnValue(audioOnly);

    await getSummaryAndTags("asset-123");

    expect(vi.mocked(generateText).mock.calls[0][0].providerOptions).toEqual({ openai: { reasoningEffort: "none" } });
  });

  it("keeps provider defaults on models not known to support none", async () => {
    vi.mocked(createLanguageModelFromConfig).mockResolvedValue({ provider: "openai.responses", modelId: "gpt-5-mini" } as any);

    await getSummaryAndTags("asset-123");

    expect(vi.mocked(generateText).mock.calls[0][0].providerOptions).toBeUndefined();
  });

  it("uses caller provider options in place of the default", async () => {
    const providerOptions = { openai: { reasoningEffort: "medium" } };

    await getSummaryAndTags("asset-123", { providerOptions });

    expect(vi.mocked(generateText).mock.calls[0][0].providerOptions).toEqual(providerOptions);
  });
});
