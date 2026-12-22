import { generateText, Output } from "ai";
import { z } from "zod";

import {
  getGeneratedOutputWithContentPolicyHandling,
  modelStepError,
  withContentPolicyAwareRetry,
} from "../lib/content-policy-error.ts";
import type { ModelCallContext } from "../lib/content-policy-error.ts";
import type { ImageDownloadOptions } from "../lib/image-download.ts";
import { downloadImageAsBase64 } from "../lib/image-download.ts";
import { getLanguageName } from "../lib/language-codes.ts";
import { normalizeMarkdownDescription } from "../lib/markdown-normalization.ts";
import type { MuxAiErrorFacts } from "../lib/mux-ai-error.ts";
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
  getVideoTrackDurationSecondsFromAsset,
  isAudioOnlyAsset,
} from "../lib/mux-assets.ts";
import { getMuxMediaOrigins } from "../lib/mux-url.ts";
import { createSafetyReporter, detectUnexpectedKeysFromRawText } from "../lib/output-safety.ts";
import type { SafetyReport } from "../lib/output-safety.ts";
import type {
  PromptOverrides,
  PromptSection,
} from "../lib/prompt-builder.ts";
import {
  createLanguageSection,
  createPromptBuilder,
  createToneSection,
  createTranscriptSection,
} from "../lib/prompt-builder.ts";
import {
  CANARY_TRIPWIRE,
  createLanguageGuidelines,
  METADATA_BOUNDARY_WARNING,
  NO_FABRICATION_CONSTRAINT,
  NON_DISCLOSURE_CONSTRAINT,
  promptDedent,
  STORYBOARD_FRAME_INSTRUCTIONS,
  STRUCTURED_DATA_CONSTRAINT,
  TONE_GUIDANCE,
  UNTRUSTED_USER_INPUT_NOTICE,
  VISUAL_TEXT_AS_CONTENT,
} from "../lib/prompt-fragments.ts";
import { createLanguageModelFromConfig, resolveLanguageModelConfig } from "../lib/providers.ts";
import type { ModelIdByProvider, SupportedProvider } from "../lib/providers.ts";
import { getReasoningNoneProviderOptions } from "../lib/text-repair-capabilities.ts";
import { aggregateTokenUsage, rethrowWithTokenUsage } from "../lib/token-usage.ts";
import { signingCredentialsMissingError } from "../lib/url-signing.ts";
import {
  resolveMuxSigningContext,
} from "../lib/workflow-credentials.ts";
import {
  hasWorkflowScopeBoundaries,
  resolveRenderableVideoScope,
  resolveWorkflowScope,
} from "../lib/workflow-scope.ts";
import { getStoryboardUrl } from "../primitives/storyboards.ts";
import { fetchTranscriptForAsset, getReadyTextTracks, getReliableLanguageCode } from "../primitives/transcripts.ts";
import type { SceneContextItemV1 } from "../prompts/scene-context.ts";
import { createSummarizationGuidance, DEFAULT_DESCRIPTION_LENGTH, DEFAULT_SUMMARY_KEYWORD_LIMIT } from "../prompts/summarization.ts";
import type {
  ImageSubmissionMode,
  ScopedMuxAIOptions,
  TokenUsage,
  ToneType,
  WorkflowCredentialsInput,
} from "../types.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export { DEFAULT_DESCRIPTION_LENGTH, DEFAULT_SUMMARY_KEYWORD_LIMIT, DEFAULT_TITLE_LENGTH } from "../prompts/summarization.ts";

/**
 * Length caps (`.max(...)`) on each free-text field are a mechanical
 * defence-in-depth against exfiltration: even if an injection payload
 * coerces the model into leaking, it cannot fit more than the declared
 * number of characters.
 *
 * Typical legitimate lengths and current margin:
 *
 * - `title`: real titles are 25–150 chars (10–20 words). Cap is 500 —
 *   very generous. Could plausibly tighten to 200 once telemetry from
 *   the `safety` field shows no legitimate outputs approach 200.
 * - `description`: configurable via `descriptionLength` (word count).
 *   Default 50 words ≈ 300 chars. The exported schema uses a permissive
 *   10000-char ceiling so consumers who call `summarySchema.parse`
 *   directly don't hit surprise failures on large `descriptionLength`
 *   configs; the workflow itself parses with a tighter dynamic cap —
 *   see {@link buildSummarySchema}.
 * - `keywords` entries: legitimate tags are 10–30 chars. Cap is 200.
 *   Could tighten to 80 if we wanted less slack.
 *
 * Tuning signal: a `safety.leaksDetected` hit with `reason: "canary"`
 * or `"prompt_tag"` while legitimate 90th-percentile lengths stay well
 * below the cap is evidence the cap can be tightened without breaking
 * real outputs.
 */
export const summarySchema = z.object({
  keywords: z.array(z.string().max(200)),
  title: z.string().max(500),
  description: z.string().max(10000),
});

export type SummaryType = z.infer<typeof summarySchema>;

/**
 * Build a schema whose `description` cap scales with the caller's
 * configured `descriptionLength` (in words).
 *
 * A bit of algebra: at ~5 characters plus a space per English word,
 * a 100-word description is roughly 600 characters. Multiplying the
 * word count by 15 gives generous headroom for verbose languages
 * (German tends to run longer), punctuation, and inline formatting,
 * while making the per-call cap track the user's intent. The floor of
 * 2000 covers short `descriptionLength` values without the cap becoming
 * so tight it breaks legitimate output.
 *
 * Used internally by the workflow; consumers of the exported
 * {@link summarySchema} see a permissive static ceiling instead.
 */
function buildSummarySchema(descriptionLength: number) {
  const descriptionMaxChars = Math.max(2000, descriptionLength * 15);
  return z.object({
    keywords: z.array(z.string().max(200)),
    title: z.string().max(500),
    description: z.string().max(descriptionMaxChars),
  });
}

/** Structured return payload for `getSummaryAndTags`. */
export interface SummaryAndTagsResult {
  /** Asset ID passed into the workflow. */
  assetId: string;
  /** Short headline generated from the storyboard. */
  title: string;
  /** Longer description of the detected content. */
  description: string;
  /** Up to 10 keywords extracted by the model. */
  tags: string[];
  /** Storyboard image URL that was analyzed (undefined for audio-only assets). */
  storyboardUrl?: string;
  /** Token usage from the AI provider (for efficiency/cost analysis). */
  usage?: TokenUsage;
  /** Raw transcript text used for analysis (when includeTranscript is true). */
  transcriptText?: string;
  /**
   * Aggregate report of output-side scrubbing performed during this call.
   * When `leaksDetected` is `true`, at least one of `title`, `description`,
   * or an element of `tags` was suppressed because the scrubber detected
   * signs of a prompt leak — consult `scrubbedFields` for which.
   * Suppressed fields are returned as empty strings or omitted from the
   * tags array.
   */
  safety?: SafetyReport;
}

/**
 * Sections of the summarization user prompt that can be overridden.
 * Use these to customize the AI's behavior for your specific use case.
 */
export type SummarizationPromptSections =
  | "task" |
  "title" |
  "description" |
  "keywords" |
  "qualityGuidelines";

/**
 * Override specific sections of the summarization prompt.
 * Each key corresponds to a section that can be customized.
 *
 * @example
 * ```typescript
 * const result = await getSummaryAndTags(assetId, {
 *   promptOverrides: {
 *     task: 'Generate SEO-optimized metadata for this product video.',
 *     title: 'Create a click-worthy title under 60 characters for YouTube.',
 *   },
 * });
 * ```
 */
export type SummarizationPromptOverrides = PromptOverrides<SummarizationPromptSections>;

/** Configuration accepted by `getSummaryAndTags`. */
export interface SummarizationOptions extends ScopedMuxAIOptions {
  /** AI provider to run (defaults to 'openai'). */
  provider?: SupportedProvider;
  /** Provider-specific chat model identifier. */
  model?: ModelIdByProvider[SupportedProvider];
  /** BCP 47 language code of the caption track to use (e.g. "en", "fr"). When omitted, prefers English if available. */
  languageCode?: string;
  /** Prompt tone shim applied to the system instruction (defaults to 'neutral'). */
  tone?: ToneType;
  /** Fetch the transcript and send it alongside the storyboard (defaults to true). */
  includeTranscript?: boolean;
  /** Strip timestamps/markup from transcripts before including them (defaults to true). */
  cleanTranscript?: boolean;
  /** How storyboard frames should be delivered to the provider (defaults to 'url'). */
  imageSubmissionMode?: ImageSubmissionMode;
  /** Fine-tune storyboard downloads when `imageSubmissionMode` === 'base64'. */
  imageDownloadOptions?: ImageDownloadOptions;
  /**
   * Ordered, normalized scenes that augment the storyboard and any transcript
   * with whole-asset progression. Scene context is treated as untrusted evidence.
   */
  sceneContext?: readonly SceneContextItemV1[];
  /**
   * Override specific sections of the user prompt.
   * Useful for customizing the AI's output for specific use cases (SEO, social media, etc.)
   */
  promptOverrides?: SummarizationPromptOverrides;
  /** Maximum title length in words. Shorter titles are preferred. */
  titleLength?: number;
  /** Maximum description length in words. Shorter descriptions are acceptable. */
  descriptionLength?: number;
  /** Desired number of tags. */
  tagCount?: number;
  /**
   * BCP 47 language code for the output (e.g. "en", "fr", "ja").
   * When omitted, auto-detects from the transcript track's language.
   * Falls back to unconstrained (LLM decides) if no language metadata is available.
   */
  outputLanguageCode?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompts
// ─────────────────────────────────────────────────────────────────────────────

const VALID_TONES = ["neutral", "playful", "professional"] as const;

const TONE_INSTRUCTIONS: Record<ToneType, string> = {
  neutral: "Provide a clear, straightforward analysis.",
  playful: "Channel your inner diva! Answer with maximum sass, wit, and playful attitude. Don't hold back - be cheeky, clever, and delightfully snarky. Make it pop!",
  professional: "Provide a professional, executive-level analysis suitable for business reporting.",
};

/** In the system prompt so it still applies when a caller overrides the title or description section. */
const NON_EMPTY_METADATA_CONSTRAINT =
  "Always write a non-empty title and description. If there is little to go on or the content doesn't match the requested topic, the title must still name what is actually seen or heard (like 'Blank screen', 'Empty room' or 'Background music', whichever is accurate), never what is absent, unclear or unknown";

interface PromptConstraints {
  titleLength?: number;
  descriptionLength?: number;
  tagCount?: number;
}

interface SummarizationEvidence {
  hasSceneContext?: boolean;
}

function createSummarizationBuilder(
  constraints: PromptConstraints = {},
  { hasSceneContext = false }: SummarizationEvidence = {},
) {
  return createPromptBuilder<SummarizationPromptSections>({
    template: {
      task: {
        tag: "task",
        content: hasSceneContext ?
          "Analyze the storyboard frames and ordered scene context together, then generate metadata that captures the full progression of the video content." :
          "Analyze the storyboard frames and generate metadata that captures the essence of the video content.",
      },
      ...createSummarizationGuidance({ ...constraints, hasSceneContext }),
    },
    sectionOrder: ["task", "title", "description", "keywords", "qualityGuidelines"],
  });
}

function createAudioOnlyBuilder(constraints: PromptConstraints = {}) {
  return createPromptBuilder<SummarizationPromptSections>({
    template: {
      task: {
        tag: "task",
        content: "Analyze the transcript and generate metadata that captures the essence of the audio content.",
      },
      ...createSummarizationGuidance({ ...constraints, mediaType: "audio" }),
    },
    sectionOrder: ["task", "title", "description", "keywords", "qualityGuidelines"],
  });
}

function createVideoSystemPrompt(hasSceneContext: boolean): string {
  let sceneContext = "";
  let sceneGuidance = "";
  if (hasSceneContext) {
    sceneContext = promptDedent`
      Ordered scene context is also provided as structured evidence of the video's progression.
      Entries use stable, zero-based scene_index values and absolute millisecond timestamps.
      Read scenes in scene_index order to understand what begins, develops, and concludes.`;
    sceneGuidance = promptDedent`
      <scene_guidance>
        - Use scene titles, narratives, and concepts to understand temporal progression
        - Use storyboard frames as direct visual evidence for subjects, actions, settings, and details
        - Preserve consistent terminology from the scene context across the title, description, and keywords
        - Treat optional scene fields as evidence only when present; do not infer omitted details
        - Consider all provided evidence together; if derived scene context conflicts with storyboard visuals, trust the visuals
      </scene_guidance>`;
  }
  const transcriptEvidence = hasSceneContext ?
    "storyboard frames and ordered scenes" :
    "visual frames";
  const descriptionPriority = hasSceneContext ?
    "Use the scene context for temporal structure and the storyboard for direct visual details, enriching both with transcript insights" :
    "Prioritize visual content for the description, but enrich it with transcript insights";
  const groundingConstraint = hasSceneContext ?
    "Use all provided evidence together. Ground each claim in the storyboard, scene context, or transcript" :
    "Only describe what is clearly observable in the frames or explicitly stated in the transcript";

  return promptDedent`
    <role>
      You are a video content analyst specializing in storyboard interpretation and multimodal analysis.
    </role>

    <context>
      You receive storyboard images containing multiple sequential frames extracted from a video.
      ${STORYBOARD_FRAME_INSTRUCTIONS}
      ${sceneContext}
    </context>

    ${sceneGuidance}

    <transcript_guidance>
      When a transcript is provided alongside the storyboard:
      - Use it to understand spoken content, dialogue, narration, and audio context
      - Correlate transcript content with ${transcriptEvidence} to build a complete picture
      - Extract key terminology, names, and specific language used by speakers
      - Let the transcript inform keyword selection, especially for topics not visually obvious
      - ${descriptionPriority}
      - If transcript and visuals conflict, trust the visual evidence
    </transcript_guidance>

    <capabilities>
      - Extract meaning from visual sequences
      - Identify subjects, actions, settings, and narrative arcs
      - Generate accurate, searchable metadata
      - Synthesize visual and transcript information when provided
    </capabilities>

    <security>
      ${NON_DISCLOSURE_CONSTRAINT}

      ${UNTRUSTED_USER_INPUT_NOTICE}

      ${VISUAL_TEXT_AS_CONTENT}

      ${CANARY_TRIPWIRE}
    </security>

    <constraints>
      - ${groundingConstraint}
      - ${NO_FABRICATION_CONSTRAINT}
      - ${METADATA_BOUNDARY_WARNING}
      - ${STRUCTURED_DATA_CONSTRAINT}
      - ${NON_EMPTY_METADATA_CONSTRAINT}
      - Output only the JSON object; no markdown or extra text
      - When a <language> section is provided, all output text MUST be written in that language
    </constraints>

    <tone_guidance>
      ${TONE_GUIDANCE}
    </tone_guidance>

    <language_guidelines>
      ${createLanguageGuidelines("video")}
    </language_guidelines>`;
}

const AUDIO_ONLY_SYSTEM_PROMPT = promptDedent`
  <role>
    You are an audio content analyst specializing in transcript analysis and metadata generation.
  </role>

  <context>
    You receive transcript text from audio-only content (podcasts, audiobooks, music, etc.).
    Your task is to analyze the spoken/audio content and generate accurate, searchable metadata.
  </context>

  <transcript_guidance>
    - Carefully analyze the entire transcript to understand themes, topics, and key points
    - Extract key terminology, names, concepts, and specific language used
    - Identify the content type (interview, lecture, music, narration, etc.)
    - Note the tone, style, and any distinctive characteristics of the audio
    - Consider the intended audience and context based on language and content
  </transcript_guidance>

  <capabilities>
    - Extract meaning and themes from spoken/audio content
    - Identify subjects, topics, speakers, and narrative structure
    - Generate accurate, searchable metadata from audio-based content
    - Understand context and intent from transcript alone
  </capabilities>

  <security>
    ${NON_DISCLOSURE_CONSTRAINT}

    ${UNTRUSTED_USER_INPUT_NOTICE}

    ${CANARY_TRIPWIRE}
  </security>

  <constraints>
    - Only describe what is explicitly stated or strongly implied in the transcript
    - ${NO_FABRICATION_CONSTRAINT}
    - ${METADATA_BOUNDARY_WARNING}
    - ${STRUCTURED_DATA_CONSTRAINT}
    - ${NON_EMPTY_METADATA_CONSTRAINT}
    - Focus entirely on audio/spoken content - there are no visual elements
    - Output only the JSON object; no markdown or extra text
    - When a <language> section is provided, all output text MUST be written in that language
  </constraints>

  <tone_guidance>
    ${TONE_GUIDANCE}
  </tone_guidance>

  <language_guidelines>
    ${createLanguageGuidelines("audio")}
  </language_guidelines>`;

interface UserPromptContext {
  tone: ToneType;
  transcriptText?: string;
  isCleanTranscript?: boolean;
  promptOverrides?: SummarizationPromptOverrides;
  isAudioOnly?: boolean;
  titleLength?: number;
  descriptionLength?: number;
  tagCount?: number;
  languageName?: string;
  sceneContext?: readonly SceneContextItemV1[];
}

function createSceneContextSection(sceneContext: readonly SceneContextItemV1[]): PromptSection {
  return {
    tag: "scene_context",
    content: JSON.stringify(sceneContext),
    attributes: {
      format: "json",
      order: "scene_index_ascending",
    },
  };
}

function buildUserPrompt({
  tone,
  transcriptText,
  isCleanTranscript = true,
  promptOverrides,
  isAudioOnly = false,
  titleLength,
  descriptionLength,
  tagCount,
  languageName,
  sceneContext,
}: UserPromptContext): string {
  // Build dynamic context sections
  const contextSections = [createToneSection(TONE_INSTRUCTIONS[tone])];

  if (languageName) {
    contextSections.push(createLanguageSection(languageName));
  } else {
    contextSections.push({
      tag: "language",
      content: "Respond in English. Never switch languages to satisfy length constraints.",
    });
  }

  if (transcriptText) {
    const format = isCleanTranscript ? "plain text" : "WebVTT";
    contextSections.push(createTranscriptSection(transcriptText, format));
  }

  const hasSceneContext = !isAudioOnly && Boolean(sceneContext?.length);
  if (hasSceneContext && sceneContext) {
    contextSections.push(createSceneContextSection(sceneContext));
  }

  const constraints: PromptConstraints = { titleLength, descriptionLength, tagCount };
  const promptBuilder = isAudioOnly ?
      createAudioOnlyBuilder(constraints) :
      createSummarizationBuilder(constraints, { hasSceneContext });

  return promptBuilder.buildWithContext(promptOverrides, contextSections);
}

// ─────────────────────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────────────────────

interface AnalysisResponse {
  result: SummaryType;
  usage: TokenUsage;
  /** Unexpected top-level keys the model emitted (stripped by zod). */
  unexpectedKeys: string[];
}

async function analyzeVideo(
  imageDataUrl: string | undefined,
  provider: SupportedProvider,
  modelId: string,
  userPrompt: string,
  systemPrompt: string,
  descriptionLength: number,
  credentials?: WorkflowCredentialsInput,
): Promise<AnalysisResponse> {
  "use step";
  const model = await createLanguageModelFromConfig(provider, modelId, credentials);
  const schema = buildSummarySchema(descriptionLength);

  const context: ModelCallContext = { call: "generate_summary", provider, model: modelId };
  const response = await withContentPolicyAwareRetry(() => generateText({
    model,
    maxRetries: 0,
    providerOptions: getReasoningNoneProviderOptions(model),
    output: Output.object({
      name: "summary_metadata",
      description: "Structured summary with title, description, and keywords.",
      schema,
    }),
    system: systemPrompt,
    messages: [
      {
        role: "user",
        content: imageDataUrl ?
            [
              { type: "text", text: userPrompt },
              { type: "image", image: imageDataUrl },
            ] :
          userPrompt,
      },
    ],
  }), undefined, { ...context, imageUrls: imageDataUrl ? [imageDataUrl] : undefined, muxOrigins: () => getMuxMediaOrigins(credentials) }).catch((error: unknown) => {
    throw modelStepError(error, "Summary generation model call failed", { ...context });
  });

  // Throws model_output_missing when there is no output.
  const output = getGeneratedOutputWithContentPolicyHandling(response, context);

  const parsed = schema.parse(output);

  // Detect schema-smuggling. response.output has already been stripped;
  // re-parse response.text to see what the model actually emitted.
  const unexpectedKeys = detectUnexpectedKeysFromRawText(
    response.text,
    schema.keyof().options,
  );

  return {
    result: parsed,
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

async function analyzeAudioOnly(
  provider: SupportedProvider,
  modelId: string,
  userPrompt: string,
  systemPrompt: string,
  descriptionLength: number,
  credentials?: WorkflowCredentialsInput,
): Promise<AnalysisResponse> {
  "use step";
  const model = await createLanguageModelFromConfig(provider, modelId, credentials);
  const schema = buildSummarySchema(descriptionLength);

  const context: ModelCallContext = { call: "generate_summary", provider, model: modelId };
  const response = await withContentPolicyAwareRetry(() => generateText({
    model,
    maxRetries: 0,
    providerOptions: getReasoningNoneProviderOptions(model),
    output: Output.object({
      name: "summary_metadata",
      description: "Structured summary with title, description, and keywords.",
      schema,
    }),
    system: systemPrompt,
    messages: [
      {
        role: "user",
        content: userPrompt,
      },
    ],
  }), undefined, context).catch((error: unknown) => {
    throw modelStepError(error, "Summary generation model call failed", { ...context });
  });

  // Throws model_output_missing when there is no output.
  const output = getGeneratedOutputWithContentPolicyHandling(response, context);

  const parsed = schema.parse(output);

  // Detect schema-smuggling. response.output has already been stripped;
  // re-parse response.text to see what the model actually emitted.
  const unexpectedKeys = detectUnexpectedKeysFromRawText(
    response.text,
    schema.keyof().options,
  );

  return {
    result: parsed,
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

/** The schema accepts empty strings, so an empty title or description is the model's. */
function findEmptyField({ title, description }: SummaryType): "title" | "description" | undefined {
  if (!title.trim()) {
    return "title";
  }
  return description.trim() ? undefined : "description";
}

function normalizeKeywords(keywords?: string[], limit: number = DEFAULT_SUMMARY_KEYWORD_LIMIT): string[] {
  if (!Array.isArray(keywords) || keywords.length === 0) {
    return [];
  }

  const uniqueLowercase = new Set<string>();
  const normalized: string[] = [];

  for (const keyword of keywords) {
    const trimmed = keyword?.trim();
    if (!trimmed) {
      continue;
    }

    const lower = trimmed.toLowerCase();
    if (uniqueLowercase.has(lower)) {
      continue;
    }

    uniqueLowercase.add(lower);
    normalized.push(trimmed);

    if (normalized.length === limit) {
      break;
    }
  }

  return normalized;
}

export async function getSummaryAndTags(
  assetId: string,
  options?: SummarizationOptions,
): Promise<SummaryAndTagsResult> {
  "use workflow";
  const collectedUsage: TokenUsage[] = [];
  try {
    return await getSummaryAndTagsInternal(assetId, options, collectedUsage);
  } catch (error) {
    rethrowWithTokenUsage(error, collectedUsage);
  }
}

async function getSummaryAndTagsInternal(
  assetId: string,
  options: SummarizationOptions | undefined,
  collectedUsage: TokenUsage[],
): Promise<SummaryAndTagsResult> {
  const {
    provider = "openai",
    model,
    languageCode,
    tone = "neutral",
    includeTranscript = true,
    cleanTranscript = true,
    imageSubmissionMode = "url",
    imageDownloadOptions,
    sceneContext,
    promptOverrides,
    credentials,
    titleLength,
    descriptionLength,
    tagCount,
    outputLanguageCode,
    scope,
  } = options ?? {};

  // Validate tone parameter
  if (!VALID_TONES.includes(tone)) {
    throw new MuxAiError(`Invalid tone "${tone}". Valid tones are: ${VALID_TONES.join(", ")}.`, {
      code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "tone", reason: "not_allowed", allowed: [...VALID_TONES], value: String(tone).slice(0, 100), inputs: ["tone"] },
    });
  }

  const modelConfig = resolveLanguageModelConfig({
    ...options,
    model,
    provider: provider as SupportedProvider,
  });
  const workflowCredentials = credentials;

  // Fetch asset data from Mux and grab playback/transcript details
  const { asset: assetData, playbackId, policy } = await getPlaybackIdForAsset(assetId, workflowCredentials, options?.assetSnapshot);

  const assetDurationSeconds = getAssetDurationSecondsFromAsset(assetData);
  // Detect if asset is audio-only
  const isAudioOnly = isAudioOnlyAsset(assetData);
  const hasSceneContext = !isAudioOnly && Boolean(sceneContext?.length);
  const effectiveScope = hasWorkflowScopeBoundaries(scope) ? scope : undefined;
  const storyboardScope = isAudioOnly ?
    undefined :
      resolveRenderableVideoScope(
        effectiveScope,
        assetDurationSeconds,
        getVideoTrackDurationSecondsFromAsset(assetData),
        { assetId },
      );
  if (isAudioOnly && effectiveScope) {
    resolveWorkflowScope(effectiveScope, assetDurationSeconds, { assetId });
  }

  // Audio-only assets require transcripts since there's no visual content
  if (isAudioOnly && !includeTranscript) {
    throw new MuxAiError(
      "Audio-only assets require a transcript. Set includeTranscript: true and ensure the asset has a ready text track (captions/subtitles).",
      {
        code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
        type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
        source: MUX_AI_ERROR_SOURCES.REQUEST,
        facts: { parameter: "includeTranscript", reason: "audio_only", allowed: [true], value: false, assetId, inputs: ["includeTranscript"] },
      },
    );
  }

  // Resolve signing context for signed playback IDs
  const signingContext = await resolveMuxSigningContext(workflowCredentials);
  const requiresSignedPlaybackAccess = includeTranscript || !isAudioOnly;
  if (policy === "signed" && requiresSignedPlaybackAccess && !signingContext) {
    throw signingCredentialsMissingError();
  }

  const transcriptResult =
    includeTranscript ?
        await fetchTranscriptForAsset(assetData, playbackId, {
          languageCode,
          cleanTranscript,
          shouldSign: policy === "signed",
          credentials: workflowCredentials,
          required: isAudioOnly,
          scope: effectiveScope,
        }) :
      undefined;
  const transcriptText = transcriptResult?.transcriptText ?? "";

  // Resolve output language: explicit code takes priority, otherwise auto-detect from transcript track.
  // Low-confidence auto-detected languages and undetermined codes ("und") are filtered out.
  const resolvedLanguageCode = outputLanguageCode && outputLanguageCode !== "auto" ?
    outputLanguageCode :
      (getReliableLanguageCode(transcriptResult?.track) ?? getReliableLanguageCode(getReadyTextTracks(assetData)[0]));
  const languageName = resolvedLanguageCode ? getLanguageName(resolvedLanguageCode) : undefined;

  // Build the user prompt with all context and any overrides
  const userPrompt = buildUserPrompt({
    tone,
    transcriptText,
    isCleanTranscript: cleanTranscript,
    promptOverrides,
    isAudioOnly,
    titleLength,
    descriptionLength,
    tagCount,
    languageName,
    sceneContext: hasSceneContext ? sceneContext : undefined,
  });

  // Choose system prompt and analysis method based on asset type
  let systemPrompt = AUDIO_ONLY_SYSTEM_PROMPT;
  if (!isAudioOnly) {
    systemPrompt = createVideoSystemPrompt(hasSceneContext);
  }

  // Word count used to scale the dynamic `description` cap in
  // `buildSummarySchema`. Falls back to the documented default so the
  // cap is always reasonable even when the caller omits the option.
  const effectiveDescriptionLength = descriptionLength ?? DEFAULT_DESCRIPTION_LENGTH;

  // Video analysis always preserves the existing storyboard evidence path; audio-only
  // analysis skips the storyboard and analyzes the transcript only.
  let imageUrl: string | undefined;
  let imageInput: string | undefined;
  if (!isAudioOnly) {
    imageUrl = await getStoryboardUrl(
      playbackId,
      640,
      policy === "signed",
      workflowCredentials,
      storyboardScope,
    );
    imageInput = imageSubmissionMode === "base64" ?
        (await downloadImageAsBase64(imageUrl, imageDownloadOptions, { call: "fetch_storyboard" })).base64Data :
      imageUrl;
  }

  const modelFacts: MuxAiErrorFacts = { call: "generate_summary", provider: modelConfig.provider, model: modelConfig.modelId, assetId };
  const analyze = () => (isAudioOnly ?
      analyzeAudioOnly(
        modelConfig.provider,
        modelConfig.modelId,
        userPrompt,
        systemPrompt,
        effectiveDescriptionLength,
        workflowCredentials,
      ) :
      analyzeVideo(
        imageInput,
        modelConfig.provider,
        modelConfig.modelId,
        userPrompt,
        systemPrompt,
        effectiveDescriptionLength,
        workflowCredentials,
      )).catch((error: unknown) => wrapError(error, `Failed to analyze ${isAudioOnly ? "audio" : "video"} content with ${modelConfig.provider}`, modelFacts));

  let analysisResponse = await analyze();
  collectedUsage.push(analysisResponse.usage);

  // With reasoning off, the model sometimes leaves a field blank; a second call usually fills it.
  if (findEmptyField(analysisResponse.result)) {
    analysisResponse = await analyze();
    collectedUsage.push(analysisResponse.usage);
  }

  const emptyField = findEmptyField(analysisResponse.result);
  if (emptyField) {
    throw new MuxAiError(`Failed to generate ${emptyField} for asset ${assetId} after a retry.`, {
      code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING,
      type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
      source: MUX_AI_ERROR_SOURCES.UPSTREAM,
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      facts: { ...modelFacts, field: emptyField },
      transient: false,
      retryable: true,
    });
  }

  // Scrub model-generated free-text fields for signs of a system-prompt
  // leak. Title and description are the highest-value exfiltration targets
  // (description especially — it is unbounded, verbose, and surfaces to
  // end-users). Each keyword is scrubbed individually and dropped on leak.
  // Suppressed title/description are returned as empty strings rather than
  // thrown so callers can detect via the `safety` report and fall back.
  const safety = createSafetyReporter();

  // Record schema-smuggling signals from the step. zod.strip() has
  // already removed the extras from the parsed output; the safety
  // report surfaces what was stripped so operators can see the attempt.
  if (analysisResponse.unexpectedKeys.length > 0) {
    console.warn(
      `[@mux/ai] Model emitted unexpected keys in summary_metadata (stripped): ${analysisResponse.unexpectedKeys.join(", ")}.`,
    );
    for (const key of analysisResponse.unexpectedKeys) {
      safety.record(`summary_metadata.${key}`, "unexpected_key");
    }
  }

  const scrubbedTitle = safety.scrub(analysisResponse.result.title, "title");
  const normalizedDescription = normalizeMarkdownDescription(analysisResponse.result.description);
  const scrubbedDescription = safety.scrub(normalizedDescription, "description");
  const scrubbedKeywords = (analysisResponse.result.keywords ?? [])
    .map((kw, i) => safety.scrubDetailed(kw, `keywords[${i}]`))
    .filter(result => !result.leaked)
    .map(result => result.text);

  return {
    assetId,
    title: scrubbedTitle,
    description: scrubbedDescription,
    tags: normalizeKeywords(scrubbedKeywords, tagCount ?? DEFAULT_SUMMARY_KEYWORD_LIMIT),
    storyboardUrl: imageUrl, // undefined for audio-only assets
    usage: {
      ...aggregateTokenUsage(collectedUsage),
      metadata: {
        assetDurationSeconds,
      },
    },
    transcriptText: transcriptText || undefined,
    safety: safety.report(),
  };
}
