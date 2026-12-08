import { generateText, Output } from "ai";
import dedent from "dedent";
import { z } from "zod";

import {
  getGeneratedOutputWithContentPolicyHandling,
  modelStepError,
  withContentPolicyAwareRetry,
} from "../lib/content-policy-error.ts";
import type { ModelCallContext } from "../lib/content-policy-error.ts";
import { dependencyErrorFrom } from "../lib/dependency-error.ts";
import { throwIfWorkflowControlFlow } from "../lib/error-guards.ts";
import {
  MUX_AI_ERROR_CODES,
  MUX_AI_ERROR_DEPENDENCIES,
  MUX_AI_ERROR_SOURCES,
  MUX_AI_ERROR_TYPES,
  MuxAiError,
  wrapError,
} from "../lib/mux-ai-error.ts";
import {
  getAssetDurationSecondsFromAsset,
  getPlaybackIdForAsset,
  isAudioOnlyAsset,
} from "../lib/mux-assets.ts";
import { getMuxThumbnailBaseUrl } from "../lib/mux-url.ts";
import { createSafetyReporter, detectUnexpectedKeys, detectUnexpectedKeysFromRawText } from "../lib/output-safety.ts";
import type { SafetyReport } from "../lib/output-safety.ts";
import { createPromptBuilder } from "../lib/prompt-builder.ts";
import {
  CANARY_TRIPWIRE,
  METADATA_BOUNDARY_WARNING,
  NO_FABRICATION_CONSTRAINT,
  NON_DISCLOSURE_CONSTRAINT,
  promptDedent,
  REASONING_FIELD_SCOPE,
  STRUCTURED_DATA_CONSTRAINT,
  UNTRUSTED_USER_INPUT_NOTICE,
  VISUAL_TEXT_AS_CONTENT,
} from "../lib/prompt-fragments.ts";
import { createLanguageModelFromConfig, resolveLanguageModelConfig } from "../lib/providers.ts";
import type { ModelIdByProvider, SupportedProvider } from "../lib/providers.ts";
import { rethrowWithTokenUsage } from "../lib/token-usage.ts";
import { signingCredentialsMissingError, signUrl } from "../lib/url-signing.ts";
import { resolveMuxSigningContext } from "../lib/workflow-credentials.ts";
import type { HeatmapResponse } from "../primitives/heatmap.ts";
import { getHeatmapForAsset } from "../primitives/heatmap.ts";
import type { Hotspot } from "../primitives/hotspots.ts";
import { getHotspotsForAsset } from "../primitives/hotspots.ts";
import type { Shot } from "../primitives/shots.ts";
import { getShotsForAsset } from "../primitives/shots.ts";
import { getStoryboardUrl } from "../primitives/storyboards.ts";
import { fetchTranscriptForAsset, parseVTTCues, secondsToTimestamp } from "../primitives/transcripts.ts";
import type { MuxAIOptions, TokenUsage, WorkflowCredentialsInput } from "../types.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sections of the engagement insights user prompt that can be overridden.
 */
/** Configuration options for engagement insights workflow. */
export interface EngagementInsightsOptions extends MuxAIOptions {
  /** AI provider to run (defaults to 'openai'). */
  provider?: SupportedProvider;
  /** Provider-specific chat model identifier. */
  model?: ModelIdByProvider[SupportedProvider];
  /**
   * Number of engagement moments to analyze per direction (default: 5, max: 10).
   * Note: actual moment count may be up to 2x this value since both peaks and valleys are fetched.
   */
  hotspotLimit?: number;
  /** Timeframe for engagement data (default: '7:days') */
  timeframe?: string;
  /**
   * Skip shots integration and use basic thumbnails instead (default: false).
   * Recommended for latency-sensitive use cases.
   */
  skipShots?: boolean;
}

/** A single moment insight for a specific engagement hotspot */
export interface MomentInsight {
  /** Start time in milliseconds */
  startMs: number;
  /** End time in milliseconds */
  endMs: number;
  /** Normalized engagement score (0-1) */
  engagementScore: number;
  /** Primary insight explaining the engagement pattern */
  insight: string;
}

/** Overall engagement analysis across the entire video */
export interface OverallInsight {
  /** Summary of overall engagement patterns */
  summary: string;
  /** Key trends identified across the video */
  trends: string[];
}

/** Transcript segment aligned with a hotspot */
interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  timestamp: string;
}

/** Structured return payload for engagement insights workflow. */
export interface EngagementInsightsResult {
  /** Asset ID passed into the workflow. */
  assetId: string;
  /** Per-moment insights for each hotspot */
  momentInsights: MomentInsight[];
  /** Overall engagement analysis */
  overallInsight: OverallInsight;
  /** Token usage from the AI provider (for efficiency/cost analysis). */
  usage?: TokenUsage;
  /**
   * Aggregate report of output-side scrubbing performed during this call.
   * When `leaksDetected` is `true`, at least one `insight`, the overall
   * `summary`, or an entry of `trends` was suppressed as a suspected
   * prompt leak. Suppressed insights and the summary are replaced with
   * a neutral placeholder; suppressed trends are dropped.
   */
  safety?: SafetyReport;
}

// ─────────────────────────────────────────────────────────────────────────────
// Zod Schemas (given to AI)
// ─────────────────────────────────────────────────────────────────────────────

// Schemas use zod's default `.strip()` mode — extras the model emits
// alongside the declared fields are silently dropped during parse so a
// benign provider quirk does not fail the whole workflow. The
// smuggling-channel concern (a coerced model emitting prompt fragments
// under an unexpected key) is surfaced out-of-band: the parse site
// re-parses `response.text` via `detectUnexpectedKeysFromRawText` and
// records each extra as an `unexpected_key` entry in the workflow's
// safety report.
//
// Length caps (`.max(...)`) on the free-text fields mechanically bound
// exfiltration bandwidth. Values and tuning notes:
//
// - `insight` per moment (current: 1000 chars). Typical legitimate
//   output is 1–3 sentences of evidence, ~400 chars. 1000 leaves
//   ~2.5x headroom; could plausibly tighten to 500 once telemetry
//   shows legitimate 90th-percentile lengths stay well under that.
// - overall `summary` (current: 2000 chars). Typical legitimate output
//   is a paragraph, ~600 chars, though a thorough summary may reach
//   1000–1500 chars. 2000 has less headroom than other fields — take
//   care before tightening.
// - each `trends` entry (current: 500 chars). Typical ~200 chars. Could
//   tighten to 300 comfortably.
//
// Tuning signal: a `safety.leaksDetected` hit with reason `canary` or
// `prompt_tag` while the observed 90th-percentile length is far below
// the cap is evidence the cap can be tightened without breaking real
// outputs.

/** Zod schema for a single moment insight returned by the AI. */
const aiMomentInsightSchema = z.object({
  hotspotIndex: z.number(),
  startMs: z.number(),
  endMs: z.number(),
  timestamp: z.string(),
  engagementScore: z.number(),
  insight: z.string().max(1000),
});

/** Zod schema for overall insight returned by the AI. */
const aiOverallInsightSchema = z.object({
  summary: z.string().max(2000),
  trends: z.array(z.string().max(500)),
});

/** Combined schema for AI response */
const engagementInsightsSchema = z.object({
  momentInsights: z.array(aiMomentInsightSchema),
  overallInsight: aiOverallInsightSchema,
});

type AIEngagementInsightsResult = z.infer<typeof engagementInsightsSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Prompts
// ─────────────────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = promptDedent`
  <role>
    You are a video engagement analyst specializing in understanding viewer behavior.
    Your job is to explain why specific moments in videos have high or low engagement
    based on visual content, audio/dialogue, and viewer watch patterns.
  </role>

  <context>
    You will receive:
    - Engagement data showing which segments are most/least re-watched (hotspots)
    - Images at key timestamps (shot frames or thumbnails)
    - Transcript with timestamps (if available)
    - Overall engagement curve statistics

    Engagement scores are normalized (0-1) where higher values indicate more re-watching.
  </context>

  <task>
    For each engagement moment (hotspot), analyze:
    1. What visual or audio content is present
    2. Why viewers might find it engaging (or disengaging)
    3. Observable patterns that correlate with engagement

    Base your insights on OBSERVABLE EVIDENCE from visuals and transcript.
  </task>

  <security>
    ${NON_DISCLOSURE_CONSTRAINT}

    ${UNTRUSTED_USER_INPUT_NOTICE}

    ${VISUAL_TEXT_AS_CONTENT}

    ${CANARY_TRIPWIRE}

    ${REASONING_FIELD_SCOPE}
  </security>

  <constraints>
    - Only describe what you can see in images or read in transcripts
    - ${NO_FABRICATION_CONSTRAINT}
    - ${METADATA_BOUNDARY_WARNING}
    - Correlate engagement scores with observable content
    - ${STRUCTURED_DATA_CONSTRAINT}
    - Each momentInsight MUST include the hotspotIndex from the input data
  </constraints>

  <quality_guidelines>
    - Be specific: cite timestamps, visual elements, or transcript quotes
    - Focus on patterns: "demonstration moments", "pacing changes", etc.
    - Avoid generic statements like "interesting content"
    - Connect engagement data to content features
  </quality_guidelines>
`;

const AUDIO_ONLY_SYSTEM_PROMPT = promptDedent`
  <role>
    You are a video engagement analyst specializing in understanding viewer behavior for audio content.
    Your job is to explain why specific moments have high or low engagement based on audio/dialogue and viewer watch patterns.
  </role>

  <context>
    You will receive:
    - Engagement data showing which segments are most/least re-watched (hotspots)
    - Transcript with timestamps
    - Overall engagement curve statistics

    Note: This is audio-only content with no visual elements.
    Engagement scores are normalized (0-1) where higher values indicate more re-watching.
  </context>

  <task>
    For each engagement moment (hotspot), analyze:
    1. What audio content or dialogue is present
    2. Why listeners might find it engaging (or disengaging)
    3. Observable patterns that correlate with engagement

    Base your insights on OBSERVABLE EVIDENCE from the transcript.
  </task>

  <security>
    ${NON_DISCLOSURE_CONSTRAINT}

    ${UNTRUSTED_USER_INPUT_NOTICE}

    ${CANARY_TRIPWIRE}

    ${REASONING_FIELD_SCOPE}
  </security>

  <constraints>
    - Only describe what you can read in the transcript
    - ${NO_FABRICATION_CONSTRAINT}
    - ${METADATA_BOUNDARY_WARNING}
    - Correlate engagement scores with observable content
    - ${STRUCTURED_DATA_CONSTRAINT}
    - Each momentInsight MUST include the hotspotIndex from the input data
  </constraints>

  <quality_guidelines>
    - Be specific: cite timestamps or transcript quotes
    - Focus on patterns: "topic changes", "pacing", "dialogue style", etc.
    - Avoid generic statements like "interesting content"
    - Connect engagement data to content features
  </quality_guidelines>
`;

const INSIGHT_GUIDELINES = dedent`
  Provide explanatory insights that describe WHY moments are engaging.
  Focus on observable patterns and viewer behavior correlation.
  Example: "The cooking demonstration at 2:15 has 3x average engagement
  because it shows the key technique viewers are searching for."
`;

type PromptSections = "task" | "insightGuidelines" | "outputFormat" | "visualContext";

const engagementInsightsPromptBuilder = createPromptBuilder<PromptSections>({
  template: {
    task: {
      tag: "task",
      content: "Analyze the engagement data and visual/audio content to generate insights.",
    },
    insightGuidelines: {
      tag: "insight_guidelines",
      content: INSIGHT_GUIDELINES,
    },
    outputFormat: {
      tag: "output_format",
      content: dedent`
        Return valid JSON matching the provided schema.
        Include insights for each hotspot and overall engagement trends.
        Each momentInsight must include the hotspotIndex matching the input.
      `,
    },
    visualContext: {
      tag: "visual_context",
      content: dedent`
        Images are provided for each hotspot timestamp.
        A storyboard overview image may also be included showing the full video timeline.
        Use visual evidence from these images to support your engagement analysis.
      `,
    },
  },
  sectionOrder: ["task", "insightGuidelines", "visualContext", "outputFormat"],
});

function buildUserPrompt(
  hotspots: Hotspot[],
  transcriptSegments: TranscriptSegment[],
  heatmap: number[],
  isAudioOnly: boolean,
): string {
  const hotspotData = hotspots
    .map((h, idx) => {
      const transcript = transcriptSegments[idx]?.text || "(no transcript)";
      const startTimestamp = secondsToTimestamp(h.startMs / 1000);
      const endTimestamp = secondsToTimestamp(h.endMs / 1000);

      // Serialise the transcript through JSON.stringify so any embedded
      // double-quotes, backslashes, or newlines are properly escaped. A
      // previous formulation used bare `"${transcript}"`, which a
      // transcript containing `"` could break out of — the outer
      // <engagement_hotspots> XML escape kept the tag structure intact
      // but the inner field boundaries were ambiguous to the model.
      return dedent`
        Hotspot ${idx} (hotspotIndex: ${idx}):
        - Time Range: ${startTimestamp} - ${endTimestamp}
        - Engagement Score: ${h.score.toFixed(2)} (0=low, 1=high)
        - Transcript: ${JSON.stringify(transcript)}
      `;
    })
    .join("\n\n");

  const heatmapData = dedent`
    Engagement Heatmap (${heatmap.length} values, each representing 1/${heatmap.length}th of the video, higher = more re-watches):
    [${heatmap.map(v => v.toFixed(2)).join(", ")}]
  `;

  const contextSections = [
    {
      tag: "engagement_hotspots",
      content: hotspotData,
    },
    {
      tag: "heatmap_analysis",
      content: heatmapData,
    },
  ];

  // Suppress visual context section for audio-only assets to avoid
  // contradicting the audio-only system prompt ("no visual elements")
  const visualContextOverride = isAudioOnly ? { visualContext: "" } : {};

  return engagementInsightsPromptBuilder.buildWithContext(
    { ...visualContextOverride },
    contextSections,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extracts transcript segments that align with hotspot time ranges.
 */
export function extractTranscriptSegmentsForHotspots(
  vttContent: string,
  hotspots: Hotspot[],
): TranscriptSegment[] {
  if (!vttContent.trim()) {
    return [];
  }

  const cues = parseVTTCues(vttContent);

  return hotspots.map((hotspot) => {
    const startSec = hotspot.startMs / 1000;
    const endSec = hotspot.endMs / 1000;

    const relevantCues = cues.filter(
      cue => cue.startTime < endSec && cue.endTime > startSec,
    );

    const text = relevantCues.map(c => c.text).join(" ");

    return {
      startMs: hotspot.startMs,
      endMs: hotspot.endMs,
      text,
      timestamp: secondsToTimestamp(startSec),
    };
  });
}

/**
 * Maps each hotspot to its nearest shot image.
 *
 * Algorithm: for each hotspot, find all shots whose startTime falls within
 * [hotspot.startMs/1000, hotspot.endMs/1000]. If any exist, pick the one
 * closest to the midpoint. Otherwise, pick the shot with the nearest
 * startTime to hotspot.startMs/1000.
 */
export function mapShotsToHotspots(shots: Shot[], hotspots: Hotspot[]): string[] {
  const validShots = shots.filter(s => s.imageUrl);
  if (validShots.length === 0) {
    return [];
  }

  return hotspots.map((hotspot) => {
    const startSec = hotspot.startMs / 1000;
    const endSec = hotspot.endMs / 1000;
    const midpoint = (startSec + endSec) / 2;

    // Find shots within the hotspot's time range
    const inRange = validShots.filter(
      s => s.startTime >= startSec && s.startTime <= endSec,
    );

    if (inRange.length > 0) {
      // Pick closest to midpoint
      const closest = inRange.reduce((best, s) =>
        Math.abs(s.startTime - midpoint) < Math.abs(best.startTime - midpoint) ? s : best,
      );
      return closest.imageUrl;
    }

    // No shot in range — pick nearest to startMs
    const nearest = validShots.reduce((best, s) =>
      Math.abs(s.startTime - startSec) < Math.abs(best.startTime - startSec) ? s : best,
    );
    return nearest.imageUrl;
  });
}

/**
 * Generates thumbnail URLs for hotspot timestamps as a fallback when shots are unavailable.
 * Supports signed playback IDs following the same pattern as the thumbnails primitive.
 */
async function getThumbnailUrlsForHotspots(
  playbackId: string,
  hotspots: Hotspot[],
  options: { width?: number; shouldSign?: boolean; credentials?: WorkflowCredentialsInput } = {},
): Promise<string[]> {
  const { width = 640, shouldSign = false, credentials } = options;
  const baseUrl = await getMuxThumbnailBaseUrl(playbackId, credentials);

  const urlPromises = hotspots.map(async (h) => {
    const time = Math.floor(h.startMs / 1000);
    if (shouldSign) {
      return signUrl(baseUrl, playbackId, "thumbnail", { time, width }, credentials);
    }
    return `${baseUrl}?time=${time}&width=${width}`;
  });

  return Promise.all(urlPromises);
}

/**
 * Classifies a Mux Data engagement call failure where its status is still in hand.
 * An asset with no views (or an unknown ID) isn't a failure: the engagement endpoints
 * return empty data, which yields empty insights. A 404 is still the asset's and a
 * 401/403 the account's (e.g. no access to Mux Data).
 */
function engagementDataError(error: unknown, call: string, assetId: string, timeframe: string): MuxAiError {
  return dependencyErrorFrom(error, `Failed to fetch engagement data for asset ${assetId}.`, {
    dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_DATA,
    call,
    facts: { assetId, timeframe },
    notFoundSource: MUX_AI_ERROR_SOURCES.ASSET,
    authSource: MUX_AI_ERROR_SOURCES.ACCOUNT,
  });
}

/**
 * Fetches engagement data (peaks, valleys, and heatmap) in parallel.
 */
async function fetchEngagementData(
  assetId: string,
  options: {
    hotspotLimit: number;
    timeframe: string;
    credentials?: WorkflowCredentialsInput;
  },
): Promise<{
  hotspots: Hotspot[];
  heatmap: HeatmapResponse;
}> {
  "use step";

  const { hotspotLimit, timeframe, credentials } = options;

  const [peaks, valleys, heatmap] = await Promise.all([
    getHotspotsForAsset(assetId, {
      limit: hotspotLimit,
      orderDirection: "desc",
      timeframe,
      credentials,
    }).catch((error: unknown) => {
      throw engagementDataError(error, "get_hotspots", assetId, timeframe);
    }),
    getHotspotsForAsset(assetId, {
      limit: hotspotLimit,
      orderDirection: "asc",
      timeframe,
      credentials,
    }).catch((error: unknown) => {
      throw engagementDataError(error, "get_hotspots", assetId, timeframe);
    }),
    getHeatmapForAsset(assetId, {
      timeframe,
      credentials,
    }).catch((error: unknown) => {
      throw engagementDataError(error, "get_heatmap", assetId, timeframe);
    }),
  ]);

  // Merge peaks and valleys, sort by timestamp
  const allHotspots = [...peaks, ...valleys].sort((a, b) => a.startMs - b.startMs);

  return {
    hotspots: allHotspots,
    heatmap,
  };
}

/**
 * Generates insights using AI with structured output and retry logic.
 */
async function generateInsightsWithAI(
  provider: SupportedProvider,
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  imageUrls: string[],
  credentials?: WorkflowCredentialsInput,
): Promise<{
  result: AIEngagementInsightsResult;
  usage: TokenUsage;
  /** Unexpected top-level keys alongside momentInsights/overallInsight. */
  unexpectedRootKeys: string[];
  /** Unexpected keys on each momentInsight, aligned by index. */
  unexpectedMomentKeys: string[][];
  /** Unexpected keys on the overallInsight object. */
  unexpectedOverallKeys: string[];
}> {
  "use step";

  const model = await createLanguageModelFromConfig(provider, modelId, credentials);

  const context: ModelCallContext = { call: "generate_engagement_insights", provider, model: modelId };
  const response = await withContentPolicyAwareRetry(() => generateText({
    model,
    maxRetries: 0,
    output: Output.object({ schema: engagementInsightsSchema }),
    experimental_telemetry: { isEnabled: true },
    system: systemPrompt,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: userPrompt },
          ...imageUrls.map(url => ({ type: "image" as const, image: url })),
        ],
      },
    ],
  }), undefined, context).catch((error: unknown) => {
    throw modelStepError(error, "Engagement insights model call failed", { ...context });
  });
  const output = getGeneratedOutputWithContentPolicyHandling(response, context);

  if (!output) {
    throw new MuxAiError("AI returned empty or unparseable response", {
      code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING,
      type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
      source: MUX_AI_ERROR_SOURCES.UPSTREAM,
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      facts: { call: "generate_engagement_insights", provider, model: modelId },
    });
  }

  // Detect schema-smuggling at each nested level. zod.strip() has
  // already removed the extras from response.output, so we re-parse
  // response.text to see what the model actually emitted.
  const unexpectedRootKeys = detectUnexpectedKeysFromRawText(
    response.text,
    engagementInsightsSchema.keyof().options,
  );
  const unexpectedMomentKeys: string[][] = [];
  let unexpectedOverallKeys: string[] = [];
  try {
    const rawEnvelope = JSON.parse(response.text ?? "{}");
    const rawMoments = Array.isArray(rawEnvelope?.momentInsights) ?
      rawEnvelope.momentInsights :
        [];
    // Hoisted out of the loop; the per-moment shape is identical.
    const momentKeys = aiMomentInsightSchema.keyof().options;
    for (const rawMoment of rawMoments) {
      // `rawMoment` is already parsed; skip the stringify + re-parse
      // roundtrip via the object-form detector.
      unexpectedMomentKeys.push(detectUnexpectedKeys(rawMoment, momentKeys));
    }
    unexpectedOverallKeys = detectUnexpectedKeys(
      rawEnvelope?.overallInsight ?? {},
      aiOverallInsightSchema.keyof().options,
    );
  } catch {
    // Non-JSON raw text; skip nested detection silently.
  }

  return {
    result: output,
    usage: {
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      totalTokens: response.usage.totalTokens,
      reasoningTokens: response.usage.reasoningTokens,
      cachedInputTokens: response.usage.cachedInputTokens,
      cacheWriteTokens: response.usage.inputTokenDetails?.cacheWriteTokens,
    },
    unexpectedRootKeys,
    unexpectedMomentKeys,
    unexpectedOverallKeys,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Workflow
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generate engagement insights for a Mux video asset.
 *
 * This workflow analyzes viewer engagement patterns to explain why certain moments
 * are engaging or disengaging. It combines hotspot data, heatmap statistics, visual
 * frames (from shots or thumbnails), and transcript analysis to generate AI-powered insights.
 *
 * @param assetId - The Mux asset ID to analyze
 * @param options - Configuration options for the workflow
 * @returns Structured insights with moment-by-moment and overall analysis
 *
 * @example
 * ```typescript
 * const result = await generateEngagementInsights("abc123", {
 *   insightType: 'both',
 *   hotspotLimit: 5,
 * });
 *
 * result.momentInsights.forEach(m => {
 *   console.log(`${m.startMs}ms: ${m.insight}`);
 * });
 * ```
 */
export async function generateEngagementInsights(
  assetId: string,
  options: EngagementInsightsOptions = {},
): Promise<EngagementInsightsResult> {
  "use workflow";
  const collectedUsage: TokenUsage[] = [];
  try {
    return await generateEngagementInsightsInternal(assetId, options, collectedUsage);
  } catch (error) {
    rethrowWithTokenUsage(error, collectedUsage);
  }
}

async function generateEngagementInsightsInternal(
  assetId: string,
  options: EngagementInsightsOptions,
  collectedUsage: TokenUsage[],
): Promise<EngagementInsightsResult> {
  const {
    provider = "openai",
    model,
    hotspotLimit = 5,
    timeframe = "7:days",
    credentials,
    skipShots = false,
  } = options;

  if (!Number.isInteger(hotspotLimit) || hotspotLimit < 1 || hotspotLimit > 10) {
    throw new MuxAiError("hotspotLimit must be an integer between 1 and 10.", {
      code: MUX_AI_ERROR_CODES.PARAMETER_OUT_OF_RANGE,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "hotspotLimit", value: hotspotLimit, min: 1, max: 10, integer: true },
    });
  }

  const modelConfig = resolveLanguageModelConfig({
    ...options,
    model,
    provider: provider as SupportedProvider,
  });

  // Step 1: Fetch asset metadata
  const { asset, playbackId, policy } = await getPlaybackIdForAsset(assetId, credentials, options.assetSnapshot);
  const assetDurationSeconds = getAssetDurationSecondsFromAsset(asset);

  if (!assetDurationSeconds) {
    throw new MuxAiError(`Asset ${assetId} has no valid duration.`, {
      code: MUX_AI_ERROR_CODES.ASSET_DURATION_UNAVAILABLE,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.ASSET,
      facts: { assetId },
    });
  }

  const audioOnly = isAudioOnlyAsset(asset);

  const signingContext = await resolveMuxSigningContext(credentials);
  if (policy === "signed" && !signingContext) {
    throw signingCredentialsMissingError();
  }

  const shouldSign = policy === "signed";

  // Step 2: Parallel data fetching
  //
  //   ┌── fetchEngagementData (peaks + valleys + heatmap)
  //   ├── getShotsForAsset (single GET, no polling) OR skip
  //   ├── fetchTranscriptForAsset
  //   └── getStoryboardUrl
  //
  // All fired in parallel via Promise.allSettled. If engagement data
  // returns empty or a fetch fails, we handle after all settle.

  const shouldFetchShots = !skipShots && !audioOnly;

  let shotsPromise: Promise<Awaited<ReturnType<typeof getShotsForAsset>> | null>;
  if (shouldFetchShots) {
    shotsPromise = getShotsForAsset(assetId, { credentials });
  } else {
    shotsPromise = Promise.resolve(null);
  }

  let storyboardPromise: Promise<string | null>;
  if (!audioOnly) {
    storyboardPromise = getStoryboardUrl(playbackId, 640, shouldSign, credentials);
  } else {
    storyboardPromise = Promise.resolve(null);
  }

  const [engagementResult, shotsResult, transcriptResult, storyboardResult] =
    await Promise.allSettled([
      fetchEngagementData(assetId, { hotspotLimit, timeframe, credentials }),
      shotsPromise,
      fetchTranscriptForAsset(asset, playbackId, {
        cleanTranscript: false,
        shouldSign,
        credentials,
      }),
      storyboardPromise,
    ]);

  // The shots, transcript and storyboard fall back when they fail, but Workflow DevKit's
  // control flow (a replay divergence rejecting one of these steps) must reach the runtime.
  for (const result of [engagementResult, shotsResult, transcriptResult, storyboardResult]) {
    if (result.status === "rejected") {
      throwIfWorkflowControlFlow(result.reason);
    }
  }

  // Validate engagement data — check for rejected promise first (upstream error),
  // then check for empty data
  if (engagementResult.status === "rejected") {
    wrapError(engagementResult.reason, `Failed to fetch engagement data for asset ${assetId}`, { assetId, timeframe });
  }

  const { hotspots, heatmap } = engagementResult.value;

  if (hotspots.length === 0) {
    return {
      assetId,
      momentInsights: [],
      overallInsight: {
        summary:
          `No engagement data available for asset ${assetId} in timeframe ${timeframe}. ` +
          `Video may not have been viewed yet, not contain notable engagement patterns, or engagement tracking is not enabled.`,
        trends: [],
      },
    };
  }

  // Step 3: Data correlation
  // Extract transcript segments
  let transcriptText = "";
  if (transcriptResult.status === "fulfilled") {
    transcriptText = transcriptResult.value.transcriptText || "";
  }

  if (!transcriptText.trim()) {
    console.warn(
      `No transcript available for asset ${assetId}. ` +
      `Insights will be based solely on visual analysis and engagement patterns.`,
    );
  }

  const transcriptSegments = extractTranscriptSegmentsForHotspots(transcriptText, hotspots);

  // Resolve images: prefer shots, fall back to thumbnails
  let imageUrls: string[] = [];

  if (audioOnly) {
    console.warn(
      `Asset ${assetId} is audio-only. Insights will be based solely on ` +
      `transcript and engagement data without visual analysis.`,
    );
  } else {
    // Try shots first
    if (shotsResult.status === "fulfilled" && shotsResult.value?.status === "completed") {
      const shotImageUrls = mapShotsToHotspots(shotsResult.value.shots, hotspots);
      if (shotImageUrls.length > 0) {
        imageUrls = shotImageUrls;
      }
    }

    // Fall back to thumbnails if shots unavailable
    if (imageUrls.length === 0) {
      if (shouldFetchShots && shotsResult.status === "fulfilled" && shotsResult.value?.status !== "completed") {
        console.warn(
          `Shots not ready for asset ${assetId} (status: ${shotsResult.value?.status}). Falling back to thumbnails.`,
        );
      } else if (shouldFetchShots && shotsResult.status === "rejected") {
        console.warn(
          `Shots fetch failed for asset ${assetId}. Falling back to thumbnails.`,
        );
      }
      imageUrls = await getThumbnailUrlsForHotspots(playbackId, hotspots, {
        shouldSign,
        credentials,
      });
    }

    // Append storyboard as overview context
    if (storyboardResult.status === "fulfilled" && storyboardResult.value) {
      imageUrls.push(storyboardResult.value);
    }
  }

  // Step 4: Build prompts
  const systemPrompt = audioOnly ? AUDIO_ONLY_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const userPrompt = buildUserPrompt(
    hotspots,
    transcriptSegments,
    heatmap.heatmap,
    audioOnly,
  );

  // Step 5: Generate insights with AI
  const aiStepResult = await generateInsightsWithAI(
    modelConfig.provider,
    modelConfig.modelId,
    systemPrompt,
    userPrompt,
    imageUrls,
    credentials,
  );
  const { result: aiInsights, usage } = aiStepResult;
  collectedUsage.push(usage);

  const modelOutputFacts = {
    call: "generate_engagement_insights",
    provider: modelConfig.provider,
    model: modelConfig.modelId,
    assetId,
  };
  if (!aiInsights.momentInsights || aiInsights.momentInsights.length === 0) {
    throw new MuxAiError(`Failed to generate insights for asset ${assetId}.`, {
      code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING,
      type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
      source: MUX_AI_ERROR_SOURCES.UPSTREAM,
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      facts: modelOutputFacts,
    });
  }

  // Step 6: Transform — re-associate AI output with hotspots by hotspotIndex.
  // Scrub free-text fields (insight, summary, trends) to suppress any
  // system-prompt leakage that slipped past the instruction-level defences.
  // A single SafetyReporter collects every suppression so the caller can
  // see everything that tripped in one place via the returned `safety`
  // field.
  const safety = createSafetyReporter();

  // Record schema-smuggling signals. zod.strip() has already removed the
  // extras from the parsed output; the safety report surfaces what was
  // stripped at each nesting level.
  for (const key of aiStepResult.unexpectedRootKeys) {
    safety.record(`engagement_insights.${key}`, "unexpected_key");
  }
  aiStepResult.unexpectedMomentKeys.forEach((extras, idx) => {
    for (const key of extras) {
      safety.record(`momentInsights[${idx}].${key}`, "unexpected_key");
    }
  });
  for (const key of aiStepResult.unexpectedOverallKeys) {
    safety.record(`overallInsight.${key}`, "unexpected_key");
  }
  const totalUnexpected = aiStepResult.unexpectedRootKeys.length +
    aiStepResult.unexpectedMomentKeys.reduce((sum, e) => sum + e.length, 0) +
    aiStepResult.unexpectedOverallKeys.length;
  if (totalUnexpected > 0) {
    console.warn(
      `[@mux/ai] Model emitted ${totalUnexpected} unexpected key(s) in engagement_insights output (stripped).`,
    );
  }
  const momentInsights: MomentInsight[] = [];

  for (const aiMoment of aiInsights.momentInsights) {
    const idx = aiMoment.hotspotIndex;
    if (idx < 0 || idx >= hotspots.length) {
      console.warn(
        `AI returned hotspotIndex ${idx} which is out of range (0-${hotspots.length - 1}). Skipping.`,
      );
      continue;
    }

    // Use ground-truth data from hotspots array, not AI-generated values
    const hotspot = hotspots[idx];
    const insightScrub = safety.scrubDetailed(aiMoment.insight, `momentInsights[${idx}].insight`);
    momentInsights.push({
      startMs: hotspot.startMs,
      endMs: hotspot.endMs,
      engagementScore: hotspot.score,
      insight: insightScrub.leaked ? "Insight suppressed by safety filter." : insightScrub.text,
    });
  }

  if (momentInsights.length === 0) {
    throw new MuxAiError(
      `Failed to generate valid insights for asset ${assetId}.`,
      {
        code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_INVALID,
        type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
        source: MUX_AI_ERROR_SOURCES.UPSTREAM,
        dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
        facts: { ...modelOutputFacts, returnedCount: aiInsights.momentInsights.length },
      },
    );
  }

  const summaryScrub = safety.scrubDetailed(aiInsights.overallInsight.summary, "overallInsight.summary");
  const scrubbedTrends = aiInsights.overallInsight.trends
    .map((t, i) => safety.scrubDetailed(t, `overallInsight.trends[${i}]`))
    .filter(result => !result.leaked)
    .map(result => result.text);

  const usageWithMetadata: TokenUsage = {
    ...usage,
    metadata: {
      assetDurationSeconds,
      thumbnailCount: imageUrls.length,
    },
  };

  return {
    assetId,
    momentInsights,
    overallInsight: {
      summary: summaryScrub.leaked ? "Summary suppressed by safety filter." : summaryScrub.text,
      trends: scrubbedTrends,
    },
    usage: usageWithMetadata,
    safety: safety.report(),
  };
}
