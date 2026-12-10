import type { TokenUsage } from "../types.ts";

import { classifiedErrorOf, throwIfWorkflowControlFlow } from "./error-guards.ts";
import { stepAttemptsExhaustedError } from "./mux-ai-error.ts";

const TOKEN_USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "reasoningTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
] as const;

type AggregatedTokenUsageField = (typeof TOKEN_USAGE_FIELDS)[number];

function isDefinedTokenUsageValue(value: number | undefined): value is number {
  return typeof value === "number";
}

export function aggregateTokenUsage(usages: TokenUsage[]): TokenUsage {
  return TOKEN_USAGE_FIELDS.reduce<TokenUsage>((aggregate, field) => {
    // Only aggregate values that were explicitly reported by the provider so
    // omitted fields stay undefined instead of being coerced to 0.
    const values = usages
      .map(usage => usage[field as AggregatedTokenUsageField])
      .filter(isDefinedTokenUsageValue);

    if (values.length > 0) {
      // Sum this field independently and write it back only when at least one
      // chunk included real data for it.
      aggregate[field] = values.reduce((total, value) => total + value, 0);
    }

    return aggregate;
  }, {});
}

/**
 * Reads token usage from a thrown error's plain `usage` property (AI SDK
 * errors like `NoObjectGeneratedError`, or errors annotated by
 * {@link rethrowWithTokenUsage}). Falls back to AI SDK v6's nested
 * `inputTokenDetails`/`outputTokenDetails` for cache/reasoning counts.
 *
 * The error's own usage comes first. Only when it has none is the classified error inside it
 * read (see `classifiedErrorOf`), e.g. a step's error, which keeps its usage inside Workflow
 * DevKit's retries-exhausted wrapper.
 */
export function getErrorTokenUsage(error: unknown): TokenUsage | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const usage = (error as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) {
    // None of its own: a classified error inside it (e.g. Workflow DevKit's wrapper) may have some.
    const classified = classifiedErrorOf(error);
    return classified && classified !== error ? getErrorTokenUsage(classified) : undefined;
  }

  const source = usage as Record<string, unknown>;
  const extracted: TokenUsage = {};
  for (const field of TOKEN_USAGE_FIELDS) {
    const value = source[field];
    if (typeof value === "number") {
      extracted[field] = value;
    }
  }

  if (extracted.reasoningTokens === undefined) {
    const reasoningTokens = (source.outputTokenDetails as { reasoningTokens?: unknown } | undefined)?.reasoningTokens;
    if (typeof reasoningTokens === "number") {
      extracted.reasoningTokens = reasoningTokens;
    }
  }
  if (extracted.cachedInputTokens === undefined) {
    const cacheReadTokens = (source.inputTokenDetails as { cacheReadTokens?: unknown } | undefined)?.cacheReadTokens;
    if (typeof cacheReadTokens === "number") {
      extracted.cachedInputTokens = cacheReadTokens;
    }
  }
  if (extracted.cacheWriteTokens === undefined) {
    const cacheWriteTokens = (source.inputTokenDetails as { cacheWriteTokens?: unknown } | undefined)?.cacheWriteTokens;
    if (typeof cacheWriteTokens === "number") {
      extracted.cacheWriteTokens = cacheWriteTokens;
    }
  }

  return Object.keys(extracted).length > 0 ? extracted : undefined;
}

/**
 * Rethrows `error` with the aggregate of `collectedUsage` plus the error's
 * own usage attached as a plain enumerable `usage` property (mirrors the AI
 * SDK's `NoObjectGeneratedError.usage` convention). Rethrows untouched when
 * there is no usage to attach. A classified error Workflow DevKit wrapped after a step's
 * retries ran out is rethrown unwrapped (see `classifiedErrorOf`).
 */
export function rethrowWithTokenUsage(error: unknown, collectedUsage: TokenUsage[]): never {
  // Workflow DevKit's control flow (e.g. a replay divergence) passes through untouched.
  throwIfWorkflowControlFlow(error);
  // Read before unwrapping: an error's own usage wins over the classified error's inside it.
  const errorUsage = getErrorTokenUsage(error);
  // Rethrow a step's classified error itself, not Workflow DevKit's retries-exhausted wrapper.
  // A wrapper with no cause (attempts stopped from outside) is classified as such: steps
  // called outside `wrapError()` reach the workflow's top-level catch here.
  error = classifiedErrorOf(error) ?? stepAttemptsExhaustedError(error) ?? error;
  const usages = [...collectedUsage];
  if (errorUsage) {
    usages.push(errorUsage);
  }
  if (usages.length > 0 && typeof error === "object" && error !== null) {
    (error as { usage?: TokenUsage }).usage = aggregateTokenUsage(usages);
  }
  throw error;
}
