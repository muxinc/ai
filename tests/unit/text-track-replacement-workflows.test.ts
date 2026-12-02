import { beforeEach, describe, expect, it, vi } from "vitest";

import { muxVideoCallError } from "../../src/lib/mux-video-errors.ts";

vi.mock("ai", async importOriginal => ({
  ...(await importOriginal<object>()),
  generateText: vi.fn(),
}));

vi.mock("../../src/lib/mux-assets", () => ({
  getAssetDurationSecondsFromAsset: vi.fn(),
  getPlaybackIdForAsset: vi.fn(),
}));

vi.mock("../../src/lib/mux-tracks", async importOriginal => ({
  ...(await importOriginal<object>()),
  createTextTrackOnMux: vi.fn(),
  fetchVttFromMux: vi.fn(),
  replaceAndCreateTextTrack: vi.fn(),
  replaceSourceTrack: vi.fn(),
}));

vi.mock("../../src/lib/storage-adapter", () => ({
  createPresignedGetUrlWithStorageAdapter: vi.fn(),
  putObjectWithStorageAdapter: vi.fn(),
}));

vi.mock("../../src/lib/workflow-credentials", () => ({
  resolveMuxClient: vi.fn(),
  resolveMuxSigningContext: vi.fn(),
  resolveWorkflowCredentials: async () => ({}),
}));

vi.mock("../../src/lib/providers", async importOriginal => ({
  ...(await importOriginal<object>()),
  createLanguageModelFromConfig: vi.fn(),
  resolveLanguageModelConfig: vi.fn(),
}));

vi.mock("../../src/env", () => ({
  default: {
    S3_ENDPOINT: "https://s3.example.test",
    S3_REGION: "auto",
    S3_BUCKET: "bucket",
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
  },
}));

const { generateText } = await import("ai");
const { getAssetDurationSecondsFromAsset, getPlaybackIdForAsset } = await import("../../src/lib/mux-assets");
const { createTextTrackOnMux, fetchVttFromMux, replaceAndCreateTextTrack, replaceSourceTrack } = await import("../../src/lib/mux-tracks");
const { createPresignedGetUrlWithStorageAdapter, putObjectWithStorageAdapter } = await import("../../src/lib/storage-adapter");
const { resolveMuxClient, resolveMuxSigningContext } = await import("../../src/lib/workflow-credentials");
const { createLanguageModelFromConfig, resolveLanguageModelConfig } = await import("../../src/lib/providers");
const { translateCaptions } = await import("../../src/workflows/translate-captions");
const { editCaptions } = await import("../../src/workflows/edit-captions");
const { toPublicError } = await import("../../src/lib/public-error");
type MuxAiError = import("../../src/lib/mux-ai-error").MuxAiError;

const VTT = [
  "WEBVTT",
  "",
  "00:00:00.000 --> 00:00:02.000",
  "Hello there",
  "",
].join("\n");

const SOURCE_TRACK = { id: "track-en", type: "text", text_type: "subtitles", status: "ready", language_code: "en", name: "English", text_source: "uploaded", closed_captions: true, passthrough: "customer-tag" };
const ASR_ES_TRACK = { id: "track-es-asr", type: "text", text_type: "subtitles", status: "ready", language_code: "es", name: "Spanish CC", text_source: "generated_vod" };

function mockAsset(tracks: unknown[]) {
  vi.mocked(getPlaybackIdForAsset).mockResolvedValue({
    asset: { id: "asset-1", tracks },
    playbackId: "pb-1",
    policy: "public",
  } as any);
}

async function captureRejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected promise to reject");
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mockAsset([SOURCE_TRACK]);
  vi.mocked(getAssetDurationSecondsFromAsset).mockReturnValue(10);
  vi.mocked(resolveMuxSigningContext).mockResolvedValue(undefined);
  vi.mocked(fetchVttFromMux).mockResolvedValue(VTT);
  vi.mocked(putObjectWithStorageAdapter).mockResolvedValue(undefined);
  vi.mocked(createPresignedGetUrlWithStorageAdapter).mockResolvedValue("https://s3.example.test/presigned.vtt");
  vi.mocked(resolveLanguageModelConfig).mockReturnValue({ provider: "openai", modelId: "gpt-test" } as any);
  vi.mocked(createLanguageModelFromConfig).mockResolvedValue({ provider: "openai.responses", modelId: "gpt-test" } as any);
  vi.mocked(generateText).mockResolvedValue({
    finishReason: "stop",
    output: { translations: ["Hola"] },
    text: JSON.stringify({ translations: ["Hola"] }),
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  } as any);
});

describe("translateCaptions text track replacement", () => {
  const OPTIONS = { provider: "openai" as const };

  it("rejects a source track with no language as caption_track_language_missing", async () => {
    mockAsset([{ ...SOURCE_TRACK, language_code: undefined }]);

    const error = await captureRejection(translateCaptions("asset-1", "track-en", "es", OPTIONS));

    expect(error).toMatchObject({ code: "caption_track_language_missing", source: "asset", facts: { trackId: "track-en" } });
    expect(toPublicError(error as MuxAiError)).toMatchObject({ code: "caption_track_language_missing", facts: { trackId: "track-en" } });
    expect(vi.mocked(generateText)).not.toHaveBeenCalled();
  });

  it("rejects before translating when a target-language track exists and the policy is fail", async () => {
    mockAsset([SOURCE_TRACK, ASR_ES_TRACK]);

    const error = await captureRejection(translateCaptions("asset-1", "track-en", "es", OPTIONS));

    expect(error).toMatchObject({
      code: "track_replacement_blocked",
      facts: { reason: "policy_fail", conflictingTracks: [expect.objectContaining({ id: "track-es-asr", name: "Spanish CC" })] },
    });
    expect(vi.mocked(generateText)).not.toHaveBeenCalled();
    expect(vi.mocked(replaceAndCreateTextTrack)).not.toHaveBeenCalled();
  });

  it("names the track after the language, tags it, and reports replaced tracks", async () => {
    mockAsset([SOURCE_TRACK, ASR_ES_TRACK]);
    vi.mocked(replaceAndCreateTextTrack).mockResolvedValue({
      kind: "created",
      trackId: "track-es-new",
      deleted: [{ id: "track-es-asr", name: "Spanish CC", languageCode: "es", textSource: "generated_vod" }],
    });

    const result = await translateCaptions("asset-1", "track-en", "es", { ...OPTIONS, replaceExistingTracks: "replace_generated" });

    expect(vi.mocked(replaceAndCreateTextTrack)).toHaveBeenCalledWith(expect.objectContaining({
      assetId: "asset-1",
      target: { languageCode: "es", name: "Spanish (Auto-translated)" },
      policy: "replace_generated",
      presignedUrl: "https://s3.example.test/presigned.vtt",
      passthrough: JSON.stringify({ mux_ai: { workflow: "translate-captions" } }),
    }));
    expect(result.uploadedTrackId).toBe("track-es-new");
    expect(result.replacedTracks?.map(t => t.id)).toEqual(["track-es-asr"]);
  });

  it("honours trackName and trackPassthrough", async () => {
    vi.mocked(replaceAndCreateTextTrack).mockResolvedValue({ kind: "created", trackId: "t", deleted: [] });

    await translateCaptions("asset-1", "track-en", "es", { ...OPTIONS, trackName: "Español", trackPassthrough: "{\"robots\":{}}" });

    expect(vi.mocked(replaceAndCreateTextTrack)).toHaveBeenCalledWith(expect.objectContaining({
      target: { languageCode: "es", name: "Español" },
      passthrough: "{\"robots\":{}}",
    }));
  });

  it("fails the workflow instead of swallowing a blocked or failed create", async () => {
    vi.mocked(replaceAndCreateTextTrack).mockResolvedValueOnce({
      kind: "blocked",
      code: "policy_fail",
      reason: "late conflict",
      tracks: [],
      conflictsOnLanguage: true,
      deleted: [],
    });
    const blocked = await captureRejection(translateCaptions("asset-1", "track-en", "es", OPTIONS));
    expect(blocked).toMatchObject({ code: "track_replacement_blocked", facts: { reason: "policy_fail", conflictingTracks: [] } });

    vi.mocked(replaceAndCreateTextTrack).mockResolvedValueOnce({
      kind: "create_failed",
      reason: "boom",
      deleted: [],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", Object.assign(new Error("boom"), { status: 503 })),
    });
    const failed = await captureRejection(translateCaptions("asset-1", "track-en", "es", OPTIONS));
    expect((failed as MuxAiError).facts).not.toHaveProperty("deletedTracks");
    expect(failed).toMatchObject({ source: "upstream", dependency: "mux_video", facts: { call: "create_track", status: 503, assetId: "asset-1", languageCode: "es" } });
    expect((failed as any).causes).toEqual([expect.objectContaining({ message: "boom", status: 503 })]);
    expect(vi.mocked(replaceAndCreateTextTrack)).toHaveBeenLastCalledWith(expect.objectContaining({ classifiedErrors: true }));
  });

  it("names the tracks already deleted when the create fails after deletions", async () => {
    vi.mocked(replaceAndCreateTextTrack).mockResolvedValueOnce({
      kind: "create_failed",
      reason: "boom",
      deleted: [{ id: "track-es-asr", name: "Spanish CC", languageCode: "es", textSource: "generated_vod" }],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", new Error("boom")),
    });

    const failed = await captureRejection(translateCaptions("asset-1", "track-en", "es", { ...OPTIONS, replaceExistingTracks: "replace_generated" }));

    expect(failed).toMatchObject({ facts: { deletedTracks: [expect.objectContaining({ id: "track-es-asr", name: "Spanish CC" })] } });
  });

  it("rejects an over-long trackPassthrough before doing any work", async () => {
    const error = await captureRejection(translateCaptions("asset-1", "track-en", "es", { ...OPTIONS, trackPassthrough: "x".repeat(256) }));
    expect(error).toMatchObject({ code: "invalid_parameter", facts: { parameter: "trackPassthrough", reason: "too_long", length: 256, maxLength: 255 } });
    expect(vi.mocked(getPlaybackIdForAsset)).not.toHaveBeenCalled();
  });
});

describe("editCaptions source track replacement", () => {
  const OPTIONS = { replacements: [{ find: "Hello", replace: "Hi" }] };

  it("replaces only the source track by default, under its name, carrying closed_captions", async () => {
    mockAsset([SOURCE_TRACK, { ...ASR_ES_TRACK, id: "track-en-cc", language_code: "en", name: "English CC" }]);
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "created",
      trackId: "track-en-edited",
      deleted: [{ id: "track-en", name: "English", languageCode: "en", textSource: "uploaded" }],
    });

    const result = await editCaptions("asset-1", "track-en", OPTIONS);

    expect(vi.mocked(replaceSourceTrack)).toHaveBeenCalledWith(expect.objectContaining({
      sourceTrackId: "track-en",
      target: { languageCode: "en", name: "English" },
      policy: "replace",
      closedCaptions: true,
      passthrough: JSON.stringify({ mux_ai: { workflow: "edit-captions" } }),
    }));
    expect(result.uploadedTrackId).toBe("track-en-edited");
    expect(result.replacedTracks?.map(t => t.id)).toEqual(["track-en"]);
    expect(vi.mocked(replaceAndCreateTextTrack)).not.toHaveBeenCalled();
    expect(vi.mocked(createTextTrackOnMux)).not.toHaveBeenCalled();
  });

  it("rejects before editing when another track already uses the target name under replace", async () => {
    mockAsset([SOURCE_TRACK, { ...ASR_ES_TRACK, id: "track-clean", language_code: "fr", name: "English (clean)" }]);

    const error = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, trackName: "English (clean)" }));

    expect(error).toMatchObject({
      code: "track_replacement_blocked",
      facts: { reason: "name_collision", trackName: "English (clean)", conflictingTracks: [expect.objectContaining({ id: "track-clean", name: "English (clean)" })] },
    });
    expect(vi.mocked(replaceSourceTrack)).not.toHaveBeenCalled();
  });

  it("requires a distinct trackName under fail and adds the edit alongside the source", async () => {
    const missing = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, replaceExistingTracks: "fail" }));
    expect(missing).toMatchObject({ code: "invalid_parameter", facts: { parameter: "trackName", reason: "required_with", with: "replaceExistingTracks", withValue: "fail" } });

    vi.mocked(replaceSourceTrack).mockResolvedValue({ kind: "created", trackId: "t", deleted: [] });
    mockAsset([SOURCE_TRACK, { ...ASR_ES_TRACK, id: "track-en-cc", language_code: "en", name: "English CC" }]);
    await editCaptions("asset-1", "track-en", { ...OPTIONS, replaceExistingTracks: "fail", trackName: "English (clean)" });
    expect(vi.mocked(replaceSourceTrack)).toHaveBeenCalledWith(expect.objectContaining({
      sourceTrackId: "track-en",
      target: { languageCode: "en", name: "English (clean)" },
      policy: "fail",
    }));
  });

  it("rejects fail with a trackName equal to the source name, ignoring case and whitespace", async () => {
    const error = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, replaceExistingTracks: "fail", trackName: " english " }));
    expect(error).toMatchObject({ code: "track_replacement_blocked", facts: { reason: "name_collision", trackName: " english " } });
    // The kept source is the conflicting track, so end users see which track and are asked for another name.
    expect(toPublicError(error as MuxAiError)).toMatchObject({
      code: "track_replacement_blocked",
      facts: {
        reason: "name_collision",
        trackName: " english ",
        conflictingTracks: [expect.objectContaining({ id: "track-en", name: "English" })],
      },
    });
    expect(vi.mocked(generateText)).not.toHaveBeenCalled();
    expect(vi.mocked(replaceSourceTrack)).not.toHaveBeenCalled();
  });

  it("rejects before editing when fail would collide with another track's name", async () => {
    mockAsset([SOURCE_TRACK, { ...ASR_ES_TRACK, id: "track-clean", name: "English (clean)" }]);

    const error = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, replaceExistingTracks: "fail", trackName: "English (clean)" }));

    expect(error).toMatchObject({
      code: "track_replacement_blocked",
      facts: { reason: "name_collision", trackName: "English (clean)", conflictingTracks: [expect.objectContaining({ id: "track-clean", name: "English (clean)" })] },
    });
    expect(vi.mocked(replaceSourceTrack)).not.toHaveBeenCalled();
  });

  it("rejects the policies that only apply to workflows without a source track", async () => {
    const error = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, replaceExistingTracks: "replace_all" as never }));
    expect(error).toMatchObject({
      code: "invalid_parameter",
      facts: { parameter: "replaceExistingTracks", reason: "not_allowed", allowed: ["replace", "fail"], value: "replace_all" },
    });
    expect(vi.mocked(getPlaybackIdForAsset)).not.toHaveBeenCalled();
  });

  it("rejects mixing deprecated options with the new ones", async () => {
    const error = await captureRejection(editCaptions("asset-1", "track-en", { ...OPTIONS, deleteOriginalTrack: true, trackName: "X" }));
    expect(error).toMatchObject({ code: "invalid_parameter", facts: { parameter: "deleteOriginalTrack", reason: "conflicts_with", with: ["trackName"] } });
  });

  it("keeps the previous create-then-delete behaviour when deprecated options are used", async () => {
    vi.mocked(createTextTrackOnMux).mockResolvedValue("track-en-suffixed");
    vi.mocked(resolveMuxClient).mockResolvedValue({
      createClient: async () => ({ video: { assets: { deleteTrack: vi.fn().mockResolvedValue(undefined) } } }),
    } as any);

    const result = await editCaptions("asset-1", "track-en", { ...OPTIONS, deleteOriginalTrack: true, trackNameSuffix: "clean" });

    expect(vi.mocked(createTextTrackOnMux)).toHaveBeenCalledWith(
      "asset-1",
      "en",
      "English (clean)",
      "https://s3.example.test/presigned.vtt",
      undefined,
      { closedCaptions: true, passthrough: JSON.stringify({ mux_ai: { workflow: "edit-captions" } }) },
    );
    expect(vi.mocked(replaceSourceTrack)).not.toHaveBeenCalled();
    expect(result.uploadedTrackId).toBe("track-en-suffixed");
  });

  it("restores the source track from the original VTT when the create fails after the source was deleted", async () => {
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "create_failed",
      reason: "Mux exploded",
      deleted: [{ id: "track-en", name: "English", languageCode: "en" }],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", Object.assign(new Error("Mux exploded"), { status: 500 })),
    });
    vi.mocked(createTextTrackOnMux).mockResolvedValue("track-en-restored");

    const error = await captureRejection(editCaptions("asset-1", "track-en", OPTIONS));

    expect(error).toMatchObject({
      source: "upstream",
      dependency: "mux_video",
      facts: { call: "create_track", status: 500, sourceRestored: true, restoredTrackId: "track-en-restored" },
    });
    expect(vi.mocked(putObjectWithStorageAdapter)).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: VTT, key: expect.stringContaining("-original-") }),
      undefined,
      { classifiedErrors: true },
    );
    expect(vi.mocked(createTextTrackOnMux)).toHaveBeenCalledWith(
      "asset-1",
      "en",
      "English",
      "https://s3.example.test/presigned.vtt",
      undefined,
      { closedCaptions: true, passthrough: "customer-tag" },
    );
  });

  it("restores the source when the retry is blocked after the source was already deleted", async () => {
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "blocked",
      code: "name_collision",
      reason: "a track named English appeared",
      tracks: [{ id: "late", name: "English", languageCode: "fr", textSource: "uploaded" }],
      conflictsOnLanguage: false,
      deleted: [{ id: "track-en", name: "English", languageCode: "en" }],
    });
    vi.mocked(createTextTrackOnMux).mockResolvedValue("track-en-restored");

    const error = await captureRejection(editCaptions("asset-1", "track-en", OPTIONS));

    expect(error).toMatchObject({
      code: "track_replacement_blocked",
      facts: {
        reason: "name_collision",
        conflictingTracks: [expect.objectContaining({ id: "late", name: "English" })],
        sourceRestored: true,
        restoredTrackId: "track-en-restored",
      },
    });
  });

  it("keeps a failed restore's raw error out of the message", async () => {
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "create_failed",
      reason: "Mux exploded",
      deleted: [{ id: "track-en", name: "English", languageCode: "en" }],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", new Error("Mux exploded")),
    });
    vi.mocked(createTextTrackOnMux).mockRejectedValue(new Error("secret restore detail"));

    const error = await captureRejection(editCaptions("asset-1", "track-en", OPTIONS));

    expect(error.message).not.toContain("secret restore detail");
    expect(error).toMatchObject({ facts: { sourceRestored: false, restoreError: "secret restore detail" } });
  });

  it("keeps a classified restore failure's facts and Mux's own text", async () => {
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "create_failed",
      reason: "Mux exploded",
      deleted: [{ id: "track-en", name: "English", languageCode: "en" }],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", new Error("Mux exploded")),
    });
    vi.mocked(createTextTrackOnMux).mockRejectedValue(muxVideoCallError(
      "Failed to create the text track on Mux",
      "create_track",
      Object.assign(new Error("400 track url unreachable"), { status: 400, headers: new Headers({ "x-request-id": "req-restore" }) }),
      { assetId: "asset-1" },
    ));

    const error = await captureRejection(editCaptions("asset-1", "track-en", OPTIONS));

    expect(error).toMatchObject({
      facts: {
        sourceRestored: false,
        restoreError: expect.stringContaining("track url unreachable"),
        restoreFailure: { call: "create_track", status: 400, requestId: "req-restore", assetId: "asset-1" },
      },
    });
  });

  it("does not attempt a restore when the source was not deleted", async () => {
    vi.mocked(replaceSourceTrack).mockResolvedValue({
      kind: "create_failed",
      reason: "nope",
      deleted: [],
      error: muxVideoCallError("Mux create_track failed while writing the text track", "create_track", Object.assign(new Error("nope"), { status: 400 })),
    });

    const error = await captureRejection(editCaptions("asset-1", "track-en", OPTIONS));

    expect(error).toMatchObject({ code: "dependency_request_rejected", dependency: "mux_video", facts: { call: "create_track", status: 400, assetId: "asset-1", trackId: "track-en" } });
    expect((error as MuxAiError).facts).not.toHaveProperty("sourceRestored");
    expect(vi.mocked(replaceSourceTrack)).toHaveBeenLastCalledWith(expect.objectContaining({ classifiedErrors: true }));
    expect(vi.mocked(createTextTrackOnMux)).not.toHaveBeenCalled();
  });
});

describe("editCaptions profanity detection provider options", () => {
  const OPTIONS = { provider: "openai" as const, autoCensorProfanity: {}, uploadToMux: false, uploadToS3: false };

  beforeEach(() => {
    vi.mocked(createLanguageModelFromConfig).mockResolvedValue({ provider: "openai.responses", modelId: "gpt-6-luna" } as any);
    vi.mocked(generateText).mockResolvedValue({
      finishReason: "stop",
      output: { profanity: [] },
      text: JSON.stringify({ profanity: [] }),
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    } as any);
  });

  it("skips reasoning on OpenAI models that support it", async () => {
    await editCaptions("asset-1", "track-en", OPTIONS);

    expect(vi.mocked(generateText).mock.calls[0][0].providerOptions).toEqual({ openai: { reasoningEffort: "none" } });
  });

  it("uses caller provider options in place of the default", async () => {
    const providerOptions = { openai: { reasoningEffort: "medium" } };

    await editCaptions("asset-1", "track-en", { ...OPTIONS, providerOptions });

    expect(vi.mocked(generateText).mock.calls[0][0].providerOptions).toEqual(providerOptions);
  });
});
