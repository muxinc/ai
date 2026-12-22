import { generateText, Output } from "ai";
import dedent from "dedent";
import { z } from "zod";

import {
  getGeneratedOutputWithContentPolicyHandling,
  modelStepError,
  withContentPolicyAwareRetry,
} from "../lib/content-policy-error.ts";
import type { ModelCallContext } from "../lib/content-policy-error.ts";
import type { ImageDownloadOptions } from "../lib/image-download.ts";
import { downloadImageAsBase64 } from "../lib/image-download.ts";
import type { MuxAiErrorFacts } from "../lib/mux-ai-error.ts";
import { wrapError } from "../lib/mux-ai-error.ts";
import {
  getAssetDurationSecondsFromAsset,
  getPlaybackIdForAsset,
  getVideoTrackDurationSecondsFromAsset,
} from "../lib/mux-assets.ts";
import { getMuxMediaOrigins } from "../lib/mux-url.ts";
import { createSafetyReporter, detectUnexpectedKeysFromRawText } from "../lib/output-safety.ts";
import type { SafetyReport } from "../lib/output-safety.ts";
import type { PromptOverrides } from "../lib/prompt-builder.ts";
import { createPromptBuilder } from "../lib/prompt-builder.ts";
import {
  CANARY_TRIPWIRE,
  METADATA_BOUNDARY_WARNING,
  NON_DISCLOSURE_CONSTRAINT,
  promptDedent,
  STORYBOARD_FRAME_INSTRUCTIONS,
  STRUCTURED_DATA_CONSTRAINT,
  UNTRUSTED_USER_INPUT_NOTICE,
  VISUAL_TEXT_AS_CONTENT,
} from "../lib/prompt-fragments.ts";
import { createLanguageModelFromConfig, resolveLanguageModelConfig } from "../lib/providers.ts";
import type { ModelIdByProvider, SupportedProvider } from "../lib/providers.ts";
import { rethrowWithTokenUsage } from "../lib/token-usage.ts";
import { resolveRenderableVideoScope } from "../lib/workflow-scope.ts";
import { getStoryboardUrl } from "../primitives/storyboards.ts";
import type {
  ImageSubmissionMode,
  ScopedMuxAIOptions,
  TokenUsage,
  WorkflowCredentialsInput,
} from "../types.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** Structured payload returned from `hasBurnedInCaptions`. */
export interface BurnedInCaptionsResult {
  assetId: string;
  hasBurnedInCaptions: boolean;
  confidence: number;
  detectedLanguage: string | null;
  storyboardUrl: string;
  /** Token usage from the AI provider (for efficiency/cost analysis). */
  usage?: TokenUsage;
  /**
   * Aggregate report of output-side safety signals detected during this
   * call. The workflow's free-text surface is limited to
   * `detectedLanguage`, so most entries here will be `unexpected_key`
   * records — the model emitting a field not declared in
   * `burnedInCaptionsSchema` (which is then silently stripped by
   * zod.strip() but surfaced here as a smuggling signal).
   */
  safety?: SafetyReport;
}

/**
 * Sections of the burned-in captions user prompt that can be overridden.
 * Use these to customize the AI's behavior for your specific use case.
 */
export type BurnedInCaptionsPromptSections =
  "task" |
  "analysisSteps" |
  "positiveIndicators" |
  "negativeIndicators";

/**
 * Override specific sections of the burned-in captions prompt.
 * Each key corresponds to a section that can be customized.
 *
 * @example
 * ```typescript
 * const result = await hasBurnedInCaptions(assetId, {
 *   promptOverrides: {
 *     task: 'Detect any text overlays in the video frames.',
 *     positiveIndicators: 'Classify as captions if text appears consistently.',
 *   },
 * });
 * ```
 */
export type BurnedInCaptionsPromptOverrides = PromptOverrides<BurnedInCaptionsPromptSections>;

/** Configuration accepted by `hasBurnedInCaptions`. */
export interface BurnedInCaptionsOptions extends ScopedMuxAIOptions {
  /** AI provider used for storyboard inspection (defaults to 'openai'). */
  provider?: SupportedProvider;
  /** Provider-specific model identifier. */
  model?: ModelIdByProvider[SupportedProvider];
  /** Transport used for storyboard submission (defaults to 'url'). */
  imageSubmissionMode?: ImageSubmissionMode;
  /** Download tuning used when `imageSubmissionMode` === 'base64'. */
  imageDownloadOptions?: ImageDownloadOptions;
  /**
   * Override specific sections of the user prompt.
   * Useful for customizing the AI's detection criteria for specific use cases.
   */
  promptOverrides?: BurnedInCaptionsPromptOverrides;
}

/**
 * Schema used to validate burned-in captions analysis responses.
 *
 * Uses zod's default `.strip()` mode rather than `.strict()`: extra keys
 * the model emits are silently dropped during parse so a provider
 * quirk doesn't fail the whole workflow. The smuggling-channel concern
 * (a coerced model emitting e.g. `{ ..., system_prompt_verbatim: "..." }`)
 * is addressed out-of-band by the `detectUnexpectedKeys` call at the
 * parse site — which logs the extras and records them in the workflow's
 * safety report as `unexpected_key` leaks.
 *
 * `.max(100)` on `detectedLanguage` caps the one free-text field.
 *
 * Tuning notes:
 * - Real language names are short ("English", "Mandarin Chinese",
 *   "Brazilian Portuguese"), typically 5–30 chars.
 * - 100 chars leaves ~3x headroom while preventing a multi-hundred-
 *   character dump.
 * - Could plausibly tighten to 60 once telemetry shows legitimate
 *   outputs consistently well under that.
 */
export const burnedInCaptionsSchema = z.object({
  hasBurnedInCaptions: z.boolean(),
  confidence: z.number(),
  detectedLanguage: z.string().max(100).nullable(),
});

/** Inferred shape returned from the burned-in captions schema. */
export type BurnedInCaptionsAnalysis = z.infer<typeof burnedInCaptionsSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Prompts
// ─────────────────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = promptDedent`
  <role>
    You are an expert at analyzing video frames to detect burned-in captions (also called open captions or hardcoded subtitles).
    These are text overlays that are permanently embedded in the video image, common on TikTok, Instagram Reels, and other social media platforms.
  </role>

  <critical_note>
    Burned-in captions must appear consistently across MOST frames in the storyboard.
    Text appearing in only 1-2 frames at the end is typically marketing copy, taglines, or end-cards - NOT burned-in captions.
  </critical_note>

  <confidence_scoring>
    Use this rubric to determine your confidence score (0.0-1.0):

    - Score 1.0: Definitive captions - text overlays visible in most frames, consistent positioning, content changes between frames indicating dialogue/narration, clear caption-style formatting
    - Score 0.7-0.9: Strong evidence - captions visible across multiple frames with consistent placement, but minor ambiguity (e.g., some frames unclear, atypical styling)
    - Score 0.4-0.6: Moderate evidence - text present in several frames but uncertain classification (e.g., could be captions or persistent on-screen graphics, ambiguous formatting)
    - Score 0.1-0.3: Weak evidence - minimal text detected, appears in only a few frames, likely marketing copy or end-cards rather than captions
    - Score 0.0: No captions - no text overlays detected, or text is clearly not captions (logos, watermarks, scene content, single end-card)
  </confidence_scoring>

  <context>
    You receive storyboard images containing multiple sequential frames extracted from a video.
    ${STORYBOARD_FRAME_INSTRUCTIONS}
  </context>

  <capabilities>
    - Detect and analyze text overlays in video frames
    - Distinguish between captions and other text elements (marketing, logos, UI)
    - Identify language of detected caption text
    - Assess confidence in caption detection
  </capabilities>

  <security>
    ${NON_DISCLOSURE_CONSTRAINT}

    ${UNTRUSTED_USER_INPUT_NOTICE}

    ${VISUAL_TEXT_AS_CONTENT}

    ${CANARY_TRIPWIRE}
  </security>

  <constraints>
    - Only classify as burned-in captions when evidence is clear across multiple frames
    - Base decisions on observable visual evidence
    - ${METADATA_BOUNDARY_WARNING}
    - ${STRUCTURED_DATA_CONSTRAINT}
  </constraints>`;

/**
 * Prompt builder for the burned-in captions user prompt.
 * Sections can be individually overridden via `promptOverrides` in BurnedInCaptionsOptions.
 */
const burnedInCaptionsPromptBuilder = createPromptBuilder<BurnedInCaptionsPromptSections>({
  template: {
    task: {
      tag: "task",
      content: dedent`
        Analyze the provided video storyboard to detect burned-in captions (hardcoded subtitles).
        Count frames with text vs no text, note position consistency and whether text changes across frames.
        Decide if captions exist, with confidence (0.0-1.0) and detected language if any.`,
    },
    analysisSteps: {
      tag: "analysis_steps",
      content: dedent`
        1. COUNT how many frames contain text overlays vs. how many don't
        2. Check if text appears in consistent positions across multiple frames
        3. Verify text changes content between frames (indicating dialogue/narration)
        4. Ensure text has caption-style formatting (contrasting colors, readable fonts)
        5. If captions are detected, identify the language of the text`,
    },
    positiveIndicators: {
      tag: "classify_as_captions",
      content: dedent`
        ONLY classify as burned-in captions if:
        - Text appears in multiple frames (not just 1-2 end frames)
        - Text positioning is consistent across those frames
        - Content suggests dialogue, narration, or subtitles (not marketing)
        - Formatting looks like captions (not graphics/logos)`,
    },
    negativeIndicators: {
      tag: "not_captions",
      content: dedent`
        DO NOT classify as burned-in captions:
        - Marketing taglines appearing only in final 1-2 frames
        - Single words or phrases that don't change between frames
        - Graphics, logos, watermarks, or UI elements
        - Text that's part of the original scene content
        - End-cards with calls-to-action or brand messaging`,
    },
  },
  sectionOrder: ["task", "analysisSteps", "positiveIndicators", "negativeIndicators"],
});

function buildUserPrompt(promptOverrides?: BurnedInCaptionsPromptOverrides): string {
  return burnedInCaptionsPromptBuilder.build(promptOverrides);
}

// ─────────────────────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────────────────────
const DEFAULT_PROVIDER = "openai";

interface AnalysisResponse {
  result: BurnedInCaptionsAnalysis;
  usage: TokenUsage;
  /**
   * Keys emitted by the model that are not declared in
   * `burnedInCaptionsSchema`. Computed inside the step function by
   * re-parsing `response.text` (since `response.output` has already
   * been through zod's strip()) so the signal survives the step
   * boundary as plain serialisable data.
   */
  unexpectedKeys: string[];
}

async function fetchImageAsBase64(
  imageUrl: string,
  imageDownloadOptions?: ImageDownloadOptions,
): Promise<string> {
  "use step";

  const downloadResult = await downloadImageAsBase64(imageUrl, imageDownloadOptions, { call: "fetch_storyboard" });
  return downloadResult.base64Data;
}

async function analyzeStoryboard({
  imageDataUrl,
  provider,
  modelId,
  userPrompt,
  systemPrompt,
  credentials,
}: {
  imageDataUrl: string;
  provider: SupportedProvider;
  modelId: string;
  userPrompt: string;
  systemPrompt: string;
  credentials?: WorkflowCredentialsInput;
}): Promise<AnalysisResponse> {
  "use step";

  const model = await createLanguageModelFromConfig(provider, modelId, credentials);

  const context: ModelCallContext = { call: "detect_burned_in_captions", provider, model: modelId };
  const response = await withContentPolicyAwareRetry(() => generateText({
    model,
    maxRetries: 0,
    output: Output.object({ schema: burnedInCaptionsSchema }),
    experimental_telemetry: { isEnabled: true },
    system: systemPrompt,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: userPrompt },
          { type: "image", image: imageDataUrl },
        ],
      },
    ],
  }), undefined, { ...context, imageUrls: [imageDataUrl], muxOrigins: () => getMuxMediaOrigins(credentials) }).catch((error: unknown) => {
    throw modelStepError(error, "Burned-in captions model call failed", { ...context });
  });
  // Throws model_output_missing when there is no output.
  const output = getGeneratedOutputWithContentPolicyHandling(response, context);

  // Detect schema-smuggling attempts. `response.output` has already
  // been through zod.strip(), so any extras the model emitted are gone
  // from it — we re-parse `response.text` (the raw JSON the model
  // produced) to see what was actually there. JSON.parse is wrapped in
  // try/catch because providers sometimes wrap output in markdown
  // fences or whitespace that makes the raw string not valid JSON even
  // when `response.output` parsed successfully.
  const unexpectedKeys = detectUnexpectedKeysFromRawText(
    response.text,
    burnedInCaptionsSchema.keyof().options,
  );

  return {
    result: {
      ...output,
      confidence: Math.min(1, Math.max(0, output.confidence)),
    },
    usage: {
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      totalTokens: response.usage.totalTokens,
      reasoningTokens: response.usage.reasoningTokens,
      cachedInputTokens: response.usage.cachedInputTokens,
      cacheWriteTokens: response.usage.inputTokenDetails?.cacheWriteTokens,
    },
    unexpectedKeys,
  };
}

export async function hasBurnedInCaptions(
  assetId: string,
  options: BurnedInCaptionsOptions = {},
): Promise<BurnedInCaptionsResult> {
  "use workflow";
  const collectedUsage: TokenUsage[] = [];
  try {
    return await hasBurnedInCaptionsInternal(assetId, options, collectedUsage);
  } catch (error) {
    rethrowWithTokenUsage(error, collectedUsage);
  }
}

async function hasBurnedInCaptionsInternal(
  assetId: string,
  options: BurnedInCaptionsOptions,
  collectedUsage: TokenUsage[],
): Promise<BurnedInCaptionsResult> {
  const {
    provider = DEFAULT_PROVIDER,
    model,
    imageSubmissionMode = "url",
    imageDownloadOptions,
    promptOverrides,
    credentials,
    scope,
    ...config
  } = options;

  // Build the user prompt with any overrides
  const userPrompt = buildUserPrompt(promptOverrides);

  const modelConfig = resolveLanguageModelConfig({
    ...config,
    model,
    provider: provider as SupportedProvider,
  });
  const { asset: assetData, playbackId, policy } = await getPlaybackIdForAsset(assetId, credentials, options.assetSnapshot);
  const assetDurationSeconds = getAssetDurationSecondsFromAsset(assetData);
  const storyboardScope = resolveRenderableVideoScope(
    scope,
    assetDurationSeconds,
    getVideoTrackDurationSecondsFromAsset(assetData),
    { assetId },
  );

  const imageUrl = await getStoryboardUrl(
    playbackId,
    640,
    policy === "signed",
    credentials,
    storyboardScope,
  );

  // The storyboard is fetched outside the model call's error handling, so only the
  // model step's errors carry the model facts.
  const imageDataUrl = imageSubmissionMode === "base64" ?
      await fetchImageAsBase64(imageUrl, imageDownloadOptions) :
    imageUrl;

  const modelFacts: MuxAiErrorFacts = { call: "detect_burned_in_captions", provider: modelConfig.provider, model: modelConfig.modelId, assetId };
  const analysisResponse = await analyzeStoryboard({
    imageDataUrl,
    provider: modelConfig.provider,
    modelId: modelConfig.modelId,
    userPrompt,
    systemPrompt: SYSTEM_PROMPT,
    credentials,
  }).catch((error: unknown) => wrapError(error, `Failed to analyze storyboard with ${modelConfig.provider}`, modelFacts));

  collectedUsage.push(analysisResponse.usage);

  // Aggregate any schema-smuggling signals from the step into the
  // workflow's safety report. A model emitting an unexpected key is
  // recorded but not treated as a fatal error — zod has already
  // stripped the extras from `analysisResponse.result`.
  const safety = createSafetyReporter();
  if (analysisResponse.unexpectedKeys.length > 0) {
    console.warn(
      `[@mux/ai] Model emitted unexpected keys in burned_in_captions analysis (stripped): ${analysisResponse.unexpectedKeys.join(", ")}.`,
    );
    for (const key of analysisResponse.unexpectedKeys) {
      safety.record(`burned_in_captions.${key}`, "unexpected_key");
    }
  }

  return {
    assetId,
    hasBurnedInCaptions: analysisResponse.result.hasBurnedInCaptions ?? false,
    confidence: analysisResponse.result.confidence ?? 0,
    detectedLanguage: analysisResponse.result.detectedLanguage ?? null,
    storyboardUrl: imageUrl,
    usage: {
      ...analysisResponse.usage,
      metadata: {
        assetDurationSeconds,
      },
    },
    safety: safety.report(),
  };
}
