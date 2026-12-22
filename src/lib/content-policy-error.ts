import { APICallError, DownloadError, NoObjectGeneratedError, NoOutputGeneratedError, RetryError, TypeValidationError } from "ai";
import { z } from "zod";

import type { TokenUsage } from "../types.ts";

import { dependencyError, requestIdOf } from "./dependency-error.ts";
import { googleCallError } from "./google-errors.ts";
import type { MuxAiErrorFacts } from "./mux-ai-error.ts";
import { internalError, MUX_AI_ERROR_CODES, MUX_AI_ERROR_DEPENDENCIES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";
import { muxVideoError } from "./mux-video-errors.ts";
import { openAICallError } from "./openai-errors.ts";
import { withRetry } from "./retry.ts";
import type { RetryOptions } from "./retry.ts";
import { aggregateTokenUsage, getErrorTokenUsage, rethrowWithTokenUsage } from "./token-usage.ts";

const PolicyTokenSchema = z.string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Z0-9_]+$/);

const SafetyRatingSchema = z.object({
  category: PolicyTokenSchema.nullish(),
  blocked: z.boolean().nullish(),
});

const ContentPolicyResponseSchema = z.object({
  promptFeedback: z.object({
    blockReason: PolicyTokenSchema.nullish(),
    safetyRatings: z.array(SafetyRatingSchema).max(32).nullish(),
  }).nullish(),
  candidates: z.array(z.object({
    finishReason: PolicyTokenSchema.nullish(),
    safetyRatings: z.array(SafetyRatingSchema).max(32).nullish(),
  })).max(8).nullish(),
});

const ContentPolicyUsageResponseSchema = z.object({
  usageMetadata: z.object({
    promptTokenCount: z.number().finite().nonnegative().nullish(),
    candidatesTokenCount: z.number().finite().nonnegative().nullish(),
    totalTokenCount: z.number().finite().nonnegative().nullish(),
    cachedContentTokenCount: z.number().finite().nonnegative().nullish(),
    thoughtsTokenCount: z.number().finite().nonnegative().nullish(),
  }).nullish(),
});

// OpenAI structured-output refusals may finish with stop and fail JSON parsing.
// Inspect the provider response shape rather than matching prose/error messages.
const OpenAIRefusalResponseSchema = z.object({
  output: z.array(z.object({
    type: z.string(),
    content: z.array(z.object({ type: z.string() })).max(32).nullish(),
  })).max(8),
});

const OpenAIUsageResponseSchema = z.object({
  usage: z.object({
    input_tokens: z.number().finite().nonnegative(),
    output_tokens: z.number().finite().nonnegative(),
    total_tokens: z.number().finite().nonnegative().optional(),
    input_tokens_details: z.object({
      cached_tokens: z.number().finite().nonnegative().nullish(),
      cache_write_tokens: z.number().finite().nonnegative().nullish(),
    }).nullish(),
    output_tokens_details: z.object({ reasoning_tokens: z.number().finite().nonnegative().nullish() }).nullish(),
  }),
});

const OpenAIPolicyErrorSchema = z.object({
  error: z.object({ code: z.enum(["content_policy_violation", "content_filter"]) }),
});

/**
 * OpenAI's up-front prompt check: HTTP 400 "Invalid prompt: your prompt was flagged as
 * potentially violating our usage policy". It is INTERMITTENT: OpenAI flags some prompts on
 * one attempt and accepts the identical request on the next. Matched on the message, since
 * that is all we have seen of the reply.
 */
const OPENAI_PROMPT_FLAG = /invalid prompt:.*flagged as potentially violating/i;
const OPENAI_PROMPT_FLAGGED = "PROMPT_FLAGGED";

const CONTENT_POLICY_REASONS = new Set([
  "BLOCKLIST",
  "ESCALATION",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "IMAGE_SAFETY",
  "JAILBREAK",
  "MODEL_ARMOR",
  "PROHIBITED_CONTENT",
  "RECITATION",
  "SAFETY",
  "SPII",
]);

export interface ContentPolicyBlock {
  reason: string;
  category?: string;
}

/**
 * Which model call failed: its name, provider and model, recorded as facts on the call's
 * classified errors: content-policy blocks, incomplete or unusable output, and provider
 * API failures for providers with their own classifier (see {@link classifyModelCallError}).
 */
export interface ModelCallContext {
  call: string;
  provider: string;
  model?: string;
}

/**
 * A model call's context, with what says whose an image in its prompt is. Kept apart from
 * {@link ModelCallContext}, which is spread into facts, since the URLs may be signed.
 */
export type ModelCallImageContext = ModelCallContext & {
  /** Image URLs in the prompt that the provider fetches itself; it doesn't say which one failed. */
  imageUrls?: readonly string[];
  /** Origins of Mux's image and stream delivery for this call, such as a custom playback domain's. */
  muxOrigins?: readonly string[];
};

/**
 * {@link ModelCallImageContext} for {@link withContentPolicyAwareRetry}, whose `muxOrigins` can be
 * resolved only once the call has failed. If resolving them fails, they're left out.
 */
export type ModelCallRetryContext = Omit<ModelCallImageContext, "muxOrigins"> & {
  muxOrigins?: readonly string[] | (() => Promise<readonly string[]>);
};

async function resolveImageContext({ muxOrigins, ...context }: ModelCallRetryContext): Promise<ModelCallImageContext> {
  if (typeof muxOrigins !== "function") {
    return { ...context, muxOrigins };
  }
  try {
    return { ...context, muxOrigins: await muxOrigins() };
  } catch {
    return context;
  }
}

function modelCallFacts(context: ModelCallContext): MuxAiErrorFacts {
  return { call: context.call, provider: context.provider, ...(context.model && { model: context.model }) };
}

function withUsage(error: MuxAiError, usage: TokenUsage | undefined): MuxAiError {
  if (usage) {
    error.usage = usage;
  }
  return error;
}

/** A model call that stopped early: `model_output_truncated` or `model_output_incomplete`, with the finish reason as fields. */
export type IncompleteGeneration = MuxAiError & { finishReason: string; rawFinishReason?: string };

export function isIncompleteGenerationError(error: unknown): error is IncompleteGeneration {
  return MuxAiError.is(error) && typeof (error as { finishReason?: unknown }).finishReason === "string";
}

/**
 * An early stop. Hitting the output limit is deterministic (the same input hits it
 * again) and ours to fix by splitting the work; any other early stop is the provider's.
 */
export function incompleteGenerationError(finishReason: string, rawFinishReason: string | undefined, usage: TokenUsage | undefined, context: ModelCallContext): MuxAiError {
  const reason = rawFinishReason ?? finishReason;
  const facts = { ...modelCallFacts(context), finishReason, ...(rawFinishReason && { rawFinishReason }) };
  const error = finishReason === "length" ?
      new MuxAiError(`The model reached its output limit before producing a complete response (finish reason: ${reason}).`, {
        code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_TRUNCATED,
        type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
        source: MUX_AI_ERROR_SOURCES.INTERNAL,
        dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
        facts,
      }) :
      new MuxAiError(`The model stopped before producing a complete response (finish reason: ${reason}).`, {
        code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_INCOMPLETE,
        type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
        source: MUX_AI_ERROR_SOURCES.UPSTREAM,
        dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
        facts,
      });
  // Kept as fields too, for isIncompleteGenerationError; the serializer carries them.
  Object.assign(error, { finishReason, ...(rawFinishReason && { rawFinishReason }) });
  return withUsage(error, usage);
}

interface GeneratedOutput<T> {
  finishReason: string;
  rawFinishReason?: string;
  output: T;
  usage?: unknown;
}

/**
 * Normalizes content-policy failures, and classifies the call's other failures where
 * they happen (see {@link classifyModelCallError}).
 */
export async function withContentPolicyErrorHandling<T>(operation: () => Promise<T>, context: ModelCallContext): Promise<T> {
  try {
    return await normalizeContentPolicyErrors(operation, context);
  } catch (error) {
    throw classifyModelCallError(error, context) ?? error;
  }
}

/** Content-policy normalization only; provider failures stay raw so a retry loop can judge them. */
async function normalizeContentPolicyErrors<T>(operation: () => Promise<T>, context: ModelCallContext): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    rethrowContentPolicyError(error, context);
  }
}

/**
 * Owns provider retries outside the AI SDK so content-policy errors can be
 * normalized to a non-retryable MuxAiError before another request is made.
 * Callers must pass `maxRetries: 0` to the AI SDK operation.
 */
export async function withContentPolicyAwareRetry<T>(
  operation: () => Promise<T>,
  retryOptions: RetryOptions | undefined,
  context: ModelCallRetryContext,
): Promise<T> {
  const retriedUsage: TokenUsage[] = [];
  try {
    const response = await withRetry(
      () => normalizeContentPolicyErrors(operation, context),
      {
        ...retryOptions,
        onRetry: (error, attempt) => {
          const usage = getErrorTokenUsage(error);
          if (usage) {
            retriedUsage.push(usage);
          }
          retryOptions?.onRetry?.(error, attempt);
        },
      },
    );
    return includeRetriedUsage(response, retriedUsage);
  } catch (error) {
    // Classified only once retries are exhausted: the retry loop judges raw provider errors.
    // Origins only matter for an image fetch, and only a call with images can have one.
    const imageContext = context.imageUrls?.length ? await resolveImageContext(context) : { ...context, muxOrigins: undefined };
    rethrowWithTokenUsage(classifyModelCallError(error, imageContext) ?? error, retriedUsage);
  }
}

/** Preserve the SDK result's getters/prototype and provider-specific usage fields. */
function includeRetriedUsage<T>(response: T, retriedUsage: TokenUsage[]): T {
  if (!retriedUsage.length || typeof response !== "object" || response === null) {
    return response;
  }
  const result = response as T & { usage?: Record<string, unknown>; totalUsage?: Record<string, unknown> };
  const merge = (usage?: Record<string, unknown>) => {
    const combined = aggregateTokenUsage([...retriedUsage, getErrorTokenUsage({ usage }) ?? {}]);
    return {
      ...usage,
      ...combined,
      ...(combined.cachedInputTokens !== undefined || combined.cacheWriteTokens !== undefined ?
          {
            inputTokenDetails: {
              ...(usage?.inputTokenDetails as object | undefined),
              ...(combined.cachedInputTokens !== undefined && { cacheReadTokens: combined.cachedInputTokens }),
              ...(combined.cacheWriteTokens !== undefined && { cacheWriteTokens: combined.cacheWriteTokens }),
            },
          } :
          {}),
      ...(combined.reasoningTokens !== undefined ?
          {
            outputTokenDetails: { ...(usage?.outputTokenDetails as object | undefined), reasoningTokens: combined.reasoningTokens },
          } :
          {}),
    };
  };
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(response);
  descriptors.usage = { value: merge(result.usage), enumerable: true, configurable: true };
  if ("totalUsage" in result) {
    descriptors.totalUsage = { value: merge(result.totalUsage), enumerable: true, configurable: true };
  }
  return Object.create(Object.getPrototypeOf(response), descriptors);
}

export function rethrowContentPolicyError(error: unknown, context: ModelCallContext): never {
  if (context.provider === "openai" && isOpenAIPromptFlag(error)) {
    throwContentPolicyError({ reason: OPENAI_PROMPT_FLAGGED }, getContentPolicyTokenUsage(error), context, { intermittent: true, cause: error });
  }

  const block = extractContentPolicyBlock(error);
  if (!block) {
    throw error;
  }

  throwContentPolicyError(block, getContentPolicyTokenUsage(error), context);
}

/** Whether a failed OpenAI call is its intermittent prompt flag (see {@link OPENAI_PROMPT_FLAG}). */
function isOpenAIPromptFlag(error: unknown): boolean {
  const apiError = findProviderCallError(error);
  if (apiError?.statusCode !== 400) {
    return false;
  }
  let bodyMessage: unknown;
  try {
    bodyMessage = (JSON.parse(apiError.responseBody ?? "") as { error?: { message?: unknown } }).error?.message;
  } catch {
    // No JSON body: the error's own message is checked below.
  }
  return [apiError.message, bodyMessage].some(message => typeof message === "string" && OPENAI_PROMPT_FLAG.test(message));
}

/** The provider API error behind a failure: itself, a retry's last error, or a (shallow) cause. */
function findProviderCallError(error: unknown): APICallError | undefined {
  let current = RetryError.isInstance(error) ? error.lastError : error;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (APICallError.isInstance(current)) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Classifies a failed model call while the raw error is still in hand; past a step
 * boundary only its message is left. Returns `undefined` for a failure it can't
 * classify, which the caller handles as before:
 *
 * - Output the AI SDK couldn't parse, or no output: `model_output_invalid` /
 *   `model_output_missing` (or an incomplete generation when the model stopped early).
 * - A provider API failure: only for providers with their own classifier, since each
 *   provider means different things by the same status. Today that's Google and OpenAI.
 */
export function classifyModelCallError(error: unknown, context: ModelCallImageContext): MuxAiError | undefined {
  if (MuxAiError.is(error)) {
    return undefined;
  }
  const last = RetryError.isInstance(error) ? error.lastError : error;
  const unusable = classifyUnusableOutput(last, error, context);
  if (unusable) {
    return unusable;
  }
  if (isClientTimeout(last)) {
    // Our own deadline (an `abortSignal` timeout) passed before the provider answered.
    return withUsage(dependencyError(`${context.call} timed out`, {
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      call: context.call,
      timedOut: true,
      facts: modelCallFacts(context),
      cause: error,
    }), getErrorTokenUsage(error));
  }
  const download = imageDownloadFailure(last, context) ?? providerImageFetchFailure(last, context);
  if (download) {
    return withUsage(imageDownloadError(download, context, error), getErrorTokenUsage(error));
  }
  const apiError = findProviderCallError(error);
  if (!apiError) {
    return undefined;
  }
  const message = `${context.call} failed${apiError.statusCode ? ` (HTTP ${apiError.statusCode})` : ""}`;
  switch (context.provider) {
    case "google":
      return withUsage(googleCallError(apiError, message, { call: context.call, facts: modelCallFacts(context), cause: error }), getErrorTokenUsage(error));
    case "openai":
      return withUsage(openAICallError(apiError, message, { call: context.call, facts: modelCallFacts(context), cause: error }), getErrorTokenUsage(error));
    default:
      return undefined;
  }
}

/** How the AI SDK's download of a URL in the prompt failed (see {@link imageDownloadFailure}). */
interface ImageDownloadFailure {
  /** Whether the URL is on one of Mux's delivery hosts (see {@link isMuxMediaUrl}). */
  mux: boolean;
  /** The image host's status, when it answered. */
  status?: number;
  /** Our own deadline (`abortSignal`) passed first. */
  timedOut: boolean;
  /** No status and no cause: the AI SDK refused the URL itself (scheme, private address, redirects, size) without a response. */
  refused: boolean;
}

/** Mux's default delivery hosts, and the host of the shot previews in its shots manifest. */
const MUX_MEDIA_HOSTS: ReadonlySet<string> = new Set(["image.mux.com", "stream.mux.com", "artifacts.mux.com"]);

/** Whether a URL is on Mux's default delivery hosts or on one of the call's `muxOrigins`. */
function isMuxMediaUrl(url: unknown, context: ModelCallImageContext): boolean {
  try {
    if (typeof url !== "string") {
      return false;
    }
    const parsed = new URL(url);
    return MUX_MEDIA_HOSTS.has(parsed.hostname) || Boolean(context.muxOrigins?.includes(parsed.origin));
  } catch {
    return false;
  }
}

/**
 * The AI SDK's failure to download a URL in the prompt (`DownloadError`), read from its
 * status and cause. Matched by name too, since a copy revived across a step boundary fails
 * `isInstance`.
 */
function imageDownloadFailure(error: unknown, context: ModelCallImageContext): ImageDownloadFailure | undefined {
  if (!DownloadError.isInstance(error) && !(error instanceof Error && error.name === "AI_DownloadError")) {
    return undefined;
  }
  const { statusCode, url, cause } = error as { statusCode?: unknown; url?: unknown; cause?: unknown };
  const status = typeof statusCode === "number" ? statusCode : undefined;
  const causeName = typeof cause === "object" && cause !== null ? (cause as { name?: unknown }).name : undefined;
  return {
    mux: isMuxMediaUrl(url, context),
    status,
    timedOut: status === undefined && (causeName === "TimeoutError" || causeName === "AbortError"),
    refused: status === undefined && cause === undefined,
  };
}

/** OpenAI's and Gemini's 400 when they couldn't fetch an image URL in the prompt, with the image host's status. */
const PROVIDER_IMAGE_FETCH_FAILURE = /Error while downloading file\. Upstream status code: (\d{3})\b/;

/**
 * The provider's own failed fetch of an image URL in the prompt. It doesn't say which URL, so
 * it's Mux's only when every image URL the call sent is on Mux's delivery hosts. Matched by
 * name too, since a copy revived across a step boundary fails `isInstance`.
 */
function providerImageFetchFailure(error: unknown, context: ModelCallImageContext): ImageDownloadFailure | undefined {
  if (!APICallError.isInstance(error) && !(error instanceof Error && error.name === "AI_APICallError")) {
    return undefined;
  }
  const { message, responseBody, statusCode } = error as { message?: unknown; responseBody?: unknown; statusCode?: unknown };
  if (statusCode !== 400 || (context.provider !== "openai" && context.provider !== "google")) {
    return undefined;
  }
  const match = [message, responseBody]
    .map(text => typeof text === "string" ? PROVIDER_IMAGE_FETCH_FAILURE.exec(text) : null)
    .find(Boolean);
  if (!match) {
    return undefined;
  }
  const imageUrls = context.imageUrls ?? [];
  return {
    mux: imageUrls.length > 0 && imageUrls.every(url => isMuxMediaUrl(url, context)),
    status: Number(match[1]),
    timedOut: false,
    refused: false,
  };
}

/**
 * A failed download of an image URL in a model call's prompt, before the model was called.
 * On Mux's delivery hosts it's a failed Mux media fetch, classified by status like the SDK's
 * own image downloads (a 429 or 5xx is step-retried, a 404 is the asset's). A URL the AI
 * SDK refused without a response, or one on another host (a caller's own URL, or a custom
 * playback domain), isn't something the SDK can attribute: `model_call_unclassified`, with
 * `imageFetch` and the status.
 */
function imageDownloadError(download: ImageDownloadFailure, context: ModelCallContext, cause: unknown): MuxAiError {
  const message = `${context.call} couldn't fetch an image in its prompt${download.status ? ` (HTTP ${download.status})` : ""}`;
  const facts = { ...modelCallFacts(context), imageFetch: true };
  if (download.mux && !download.refused) {
    return muxVideoError(message, { call: context.call, status: download.status, timedOut: download.timedOut, facts, cause });
  }
  return internalError(message, MUX_AI_ERROR_CODES.MODEL_CALL_UNCLASSIFIED, {
    ...facts,
    ...(download.status !== undefined && { status: download.status }),
    ...(download.refused && { reason: "refused" }),
  }, cause);
}

/** What `AbortSignal.timeout()` aborts with: a `DOMException` named `TimeoutError`. */
function isClientTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError";
}

/**
 * The AI SDK throws these when the response can't be parsed (`NoObjectGeneratedError`)
 * or has no output (`NoOutputGeneratedError`).
 */
function classifyUnusableOutput(last: unknown, error: unknown, context: ModelCallContext): MuxAiError | undefined {
  const parse = NoObjectGeneratedError.isInstance(last);
  if (!parse && !NoOutputGeneratedError.isInstance(last)) {
    return undefined;
  }
  // A parse failure because the model stopped early is an incomplete generation, not invalid output.
  if (parse && last.finishReason && last.finishReason !== "stop") {
    return incompleteGenerationError(last.finishReason, undefined, getErrorTokenUsage(error), context);
  }
  const init = {
    type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
    source: MUX_AI_ERROR_SOURCES.UPSTREAM,
    dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
    facts: modelCallFacts(context),
    // As before classification: a raw parse failure was retried by the step runner.
    transient: true,
    cause: error,
  } as const;
  const classified = parse ?
      new MuxAiError(`${context.call} returned output that could not be parsed`, { ...init, code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_INVALID }) :
      new MuxAiError(`${context.call} returned no output`, { ...init, code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING });
  return withUsage(classified, getErrorTokenUsage(error));
}

/**
 * Reads structured output only after checking the finish reason. AI SDK
 * intentionally leaves output unresolved for non-`stop` finishes, so
 * accessing `output` first would throw a metadata-free
 * `NoOutputGeneratedError`. Content-policy stops become `content_policy_blocked`;
 * every other non-`stop` finish (`length`, `error`, `other`, ...) becomes an early
 * stop (see {@link incompleteGenerationError}) that keeps the finish reason and token
 * usage, and a `stop` with no output is `model_output_missing`.
 */
export function getGeneratedOutputWithContentPolicyHandling<T>(response: GeneratedOutput<T>, context: ModelCallContext): T {
  if (response.finishReason === "content-filter") {
    const rawReason = PolicyTokenSchema.safeParse(response.rawFinishReason);
    const reason = rawReason.success && isContentPolicyReason(rawReason.data) ?
      rawReason.data :
      "CONTENT_FILTER";

    throwContentPolicyError({ reason }, getErrorTokenUsage(response), context);
  }

  if (response.finishReason !== "stop") {
    const rawReason = PolicyTokenSchema.safeParse(response.rawFinishReason);
    throw incompleteGenerationError(
      response.finishReason,
      rawReason.success ? rawReason.data : undefined,
      getErrorTokenUsage(response),
      context,
    );
  }

  let output: T;
  try {
    output = response.output;
  } catch (error) {
    throw classifyUnusableOutput(error, error, context) ?? error;
  }
  if (output === undefined || output === null) {
    throw withUsage(new MuxAiError(`${context.call} returned no output`, {
      code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING,
      type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
      source: MUX_AI_ERROR_SOURCES.UPSTREAM,
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      facts: modelCallFacts(context),
      // As before classification: callers' plain "output missing" errors were retried by the step runner.
      transient: true,
    }), getErrorTokenUsage(response));
  }
  return output;
}

function throwContentPolicyError(block: ContentPolicyBlock, usage: TokenUsage | undefined, context: ModelCallContext, options?: { intermittent?: boolean; cause?: unknown }): never {
  const category = block.category ? `; category: ${block.category}` : "";
  throw withUsage(new MuxAiError(`The supplied content was blocked by a content policy (reason: ${block.reason}${category}).`, {
    code: MUX_AI_ERROR_CODES.CONTENT_POLICY_BLOCKED,
    type: MUX_AI_ERROR_TYPES.CONTENT_POLICY_ERROR,
    source: MUX_AI_ERROR_SOURCES.ASSET,
    dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
    facts: { ...modelCallFacts(context), reason: block.reason, ...(block.category && { category: block.category }) },
    // An intermittent block (OpenAI's prompt flag) usually passes on a later, identical attempt,
    // so the step runner retries it, as it did before classification; once those retries are
    // spent it fails as a content-policy block. Every other block is final.
    ...(options?.intermittent && { transient: true, retryable: true }),
    // Kept so the provider's status and message survive in the error's `causes`.
    ...(options?.cause !== undefined && { cause: options.cause }),
  }), usage);
}

export function extractContentPolicyBlock(error: unknown): ContentPolicyBlock | undefined {
  if (RetryError.isInstance(error)) {
    return extractContentPolicyBlock(error.lastError);
  }

  if (NoObjectGeneratedError.isInstance(error)) {
    if (error.finishReason === "content-filter")
      return { reason: "CONTENT_FILTER" };
    const body = (error.response as { body?: unknown } | undefined)?.body;
    const refusal = OpenAIRefusalResponseSchema.safeParse(body);
    if (refusal.success && refusal.data.output.some(message => message.type === "message" && message.content?.some(part => part.type === "refusal")))
      return { reason: "REFUSAL" };
  }

  if (!APICallError.isInstance(error) || !error.responseBody) {
    return undefined;
  }

  try {
    const body: unknown = JSON.parse(error.responseBody);
    // Some provider versions reject refusal parts before returning a result,
    // surfacing a 200 APICallError with the original body instead.
    const refusal = OpenAIRefusalResponseSchema.safeParse(body);
    if (refusal.success && refusal.data.output.some(message => message.type === "message" && message.content?.some(part => part.type === "refusal")))
      return { reason: "REFUSAL" };
    if (OpenAIPolicyErrorSchema.safeParse(body).success)
      return { reason: "CONTENT_FILTER" };
    const parsed = ContentPolicyResponseSchema.safeParse(body);
    if (!parsed.success) {
      return undefined;
    }

    const promptReason = parsed.data.promptFeedback?.blockReason;
    if (isContentPolicyReason(promptReason)) {
      return {
        reason: promptReason,
        category: findBlockedCategory(parsed.data.promptFeedback?.safetyRatings),
      };
    }

    for (const candidate of parsed.data.candidates ?? []) {
      if (isContentPolicyReason(candidate.finishReason)) {
        return {
          reason: candidate.finishReason,
          category: findBlockedCategory(candidate.safetyRatings),
        };
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function isContentPolicyReason(reason: string | null | undefined): reason is string {
  return Boolean(reason && CONTENT_POLICY_REASONS.has(reason));
}

function getContentPolicyTokenUsage(error: unknown): TokenUsage | undefined {
  const errorUsage = getErrorTokenUsage(error);
  if (errorUsage) {
    return errorUsage;
  }

  if (RetryError.isInstance(error)) {
    return getContentPolicyTokenUsage(error.lastError);
  }

  if (!APICallError.isInstance(error) || !error.responseBody) {
    return undefined;
  }

  try {
    const body: unknown = JSON.parse(error.responseBody);
    const openai = OpenAIUsageResponseSchema.safeParse(body);
    if (openai.success) {
      const usage = openai.data.usage;
      return {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        totalTokens: usage.total_tokens ?? usage.input_tokens + usage.output_tokens,
        cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? undefined,
        cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens ?? undefined,
        reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? undefined,
      };
    }
    const parsed = ContentPolicyUsageResponseSchema.safeParse(body);
    const usage = parsed.success ? parsed.data.usageMetadata : undefined;
    if (!usage) {
      return undefined;
    }

    // Match @ai-sdk/google's normalization: reasoning tokens are included in
    // output tokens, while cached input tokens are part of prompt tokens.
    const inputTokens = usage.promptTokenCount ?? 0;
    const reasoningTokens = usage.thoughtsTokenCount ?? 0;
    const outputTokens = (usage.candidatesTokenCount ?? 0) + reasoningTokens;

    return {
      inputTokens,
      outputTokens,
      totalTokens: usage.totalTokenCount ?? inputTokens + outputTokens,
      reasoningTokens,
      cachedInputTokens: usage.cachedContentTokenCount ?? 0,
    };
  } catch {
    return undefined;
  }
}

function findBlockedCategory(
  ratings: Array<z.infer<typeof SafetyRatingSchema>> | null | undefined,
): string | undefined {
  return ratings?.find(rating => rating.blocked === true)?.category ?? undefined;
}

/** The provider call failure behind `error`, unwrapping retries and causes. */
export function findProviderServiceError(error: unknown): APICallError | undefined {
  if (!error) {
    return undefined;
  }

  if (RetryError.isInstance(error)) {
    return findProviderServiceError(error.lastError);
  }

  if (APICallError.isInstance(error)) {
    return error;
  }

  if (error instanceof Error && "cause" in error) {
    return findProviderServiceError(error.cause);
  }

  return undefined;
}

/** Output the AI SDK could not turn into the requested object. */
export function isUnusableOutputError(error: unknown): boolean {
  return (
    NoObjectGeneratedError.isInstance(error) ||
    NoOutputGeneratedError.isInstance(error) ||
    TypeValidationError.isInstance(error)
  );
}

/**
 * Classifies a model-call failure inside a step, while the raw error is still in hand.
 * `facts` must include the call's `call` and `provider` (and `model` when known).
 * Transient failures stay transient so the step runner retries them, as it did for
 * the raw errors.
 */
export function modelStepError(error: unknown, message: string, facts: MuxAiErrorFacts): MuxAiError {
  if (MuxAiError.is(error)) {
    Object.assign(error, { facts: { ...facts, ...error.facts } });
    return error;
  }

  const context: ModelCallContext = { call: String(facts.call), provider: String(facts.provider), ...(facts.model !== undefined && { model: String(facts.model) }) };
  let classified = classifyModelCallError(error, context);
  if (classified) {
    Object.assign(classified, { facts: { ...facts, ...classified.facts } });
    return classified;
  }
  if (isUnusableOutputError(error)) {
    classified = new MuxAiError(message, {
      code: MUX_AI_ERROR_CODES.MODEL_OUTPUT_INVALID,
      type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
      source: MUX_AI_ERROR_SOURCES.UPSTREAM,
      dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
      facts,
      // As before: the raw error was retried by the step runner. See the model-output follow-up.
      transient: true,
      cause: error,
    });
  } else {
    const providerError = findProviderServiceError(error);
    classified = providerError ?
        // A provider without its own rules: coded by status, and kept retryable by the step
        // runner exactly when the AI SDK judges it retryable (no response, 408, 409, 429,
        // 5xx), as the raw error was before.
        dependencyError(message, {
          dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
          call: String(facts.call),
          status: providerError.statusCode,
          requestId: requestIdOf(providerError.responseHeaders),
          facts,
          transient: providerError.isRetryable,
          // As before: resubmittable exactly when step-retried.
          retryable: providerError.isRetryable,
          cause: error,
        }) :
        internalError(message, MUX_AI_ERROR_CODES.MODEL_CALL_UNCLASSIFIED, facts, error);
  }

  const usage = getErrorTokenUsage(error);
  if (usage) {
    classified.usage = usage;
  }
  return classified;
}

/**
 * The SDK's provider name for an AI SDK model's own provider id, so `model.provider` can be passed
 * as is: "google.generative-ai" is "google" and "openai.chat" / "openai.responses" are "openai".
 * Anything else is kept as given, and is coded by status (Vertex AI included: its errors aren't
 * the Gemini API's).
 */
export function canonicalModelProvider(provider: string): string {
  if (provider === "google.generative-ai") {
    return "google";
  }
  return provider.startsWith("openai.") ? "openai" : provider;
}

/**
 * Classifies a failed model call made outside the SDK's workflows, such as your own AI SDK
 * `generateText` call, by the rules the workflows use:
 * - a content-policy block is `content_policy_blocked` (OpenAI's intermittent prompt flag is
 *   step-retried)
 * - output that's missing or doesn't match its schema is `model_output_missing` /
 *   `model_output_invalid`
 * - a provider failure is coded by that provider's rules (e.g. a spent quota vs. a rate
 *   limit), else by its HTTP status (a provider without rules of its own included)
 * - an image URL in the prompt that couldn't be fetched, by the AI SDK or by the provider, is a
 *   Mux media fetch on Mux's delivery hosts (coded by status), else `model_call_unclassified`
 *   with `imageFetch`. The provider doesn't say which URL failed, so pass the prompt's image URLs
 *   as `imageUrls` for its failure to be read as Mux's, and a custom playback domain's origins as
 *   `muxOrigins`.
 * - anything else is `model_call_unclassified`, an `internal` failure.
 *
 * The result always carries the call's `call`, `provider` and `model` facts, and its token
 * usage when the error had any. Its `transient` says whether a Workflow step should retry the
 * call; callers that handle retries themselves can ignore it.
 *
 * @param error - What the model call threw.
 * @param callContext - The call's name and the provider and model it used. `provider` is the SDK's
 *   provider name ("google", "openai", "anthropic"), or the AI SDK model's own `provider` id
 *   ("google.generative-ai", "openai.chat"). Only Google and OpenAI have rules of their own.
 *   `imageUrls` and `muxOrigins` are optional (see {@link ModelCallImageContext}).
 * @param message - The error's internal message (defaults to `<call> failed`).
 */
export function modelCallError(error: unknown, callContext: ModelCallImageContext, message = `${callContext.call} failed`): MuxAiError {
  const context = { ...callContext, provider: canonicalModelProvider(callContext.provider) };
  let normalized = error;
  try {
    rethrowContentPolicyError(error, context);
  } catch (thrown) {
    normalized = thrown;
  }
  if (!MuxAiError.is(normalized)) {
    // Returned here, since `modelStepError` would classify it again without `imageUrls` and `muxOrigins`.
    const classified = classifyModelCallError(normalized, context);
    if (classified) {
      return classified;
    }
    // A provider without its own rules: code its API failure by status, as `dependencyError`
    // does for any dependency, instead of leaving it uncoded.
    const apiError = findProviderCallError(normalized);
    if (apiError) {
      return withUsage(dependencyError(`${message}${apiError.statusCode ? ` (HTTP ${apiError.statusCode})` : ""}`, {
        dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER,
        call: context.call,
        status: apiError.statusCode,
        requestId: requestIdOf(apiError.responseHeaders),
        facts: modelCallFacts(context),
        cause: normalized,
      }), getErrorTokenUsage(normalized));
    }
  }
  return modelStepError(normalized, message, modelCallFacts(context));
}
