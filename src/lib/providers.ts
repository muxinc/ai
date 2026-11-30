import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import type { Env } from "../env.ts";
import env from "../env.ts";
import type { MuxAIOptions, WorkflowCredentialsInput } from "../types.ts";

import type { ClassifiedErrorsOption } from "./mux-ai-error.ts";
import { internalError } from "./mux-ai-error.ts";
import {
  modelRetiredError,
  providerConfigError,
  providerNotConfiguredError,
  providerUnsupportedError,
} from "./provider-config-errors.ts";
import {
  resolveProviderApiKeyFromCredentials,
  resolveWorkflowCredentials,
} from "./workflow-credentials.ts";

import type { EmbeddingModel, LanguageModel } from "ai";

export type SupportedProvider = "openai" | "anthropic" | "google" | "baseten" | "openai-compatible";
export type SupportedEmbeddingProvider = "openai" | "google" | "baseten" | "openai-compatible";

/**
 * Providers with fixed model catalogs that participate in eval runs.
 * Baseten and generic OpenAI-compatible endpoints serve user-deployed models,
 * so there is no model catalog to evaluate against.
 */
type EvalSupportedProvider = Exclude<SupportedProvider, "baseten" | "openai-compatible">;

// Every workflow that uses a language model is on the classified error model, so the
// language-model path always classifies its configuration failures. The embedding path
// takes the opt-in, since embeddings haven't moved yet.
const CLASSIFIED: ClassifiedErrorsOption = { classifiedErrors: true };

// Model ID unions inferred from ai-sdk provider call signatures
type OpenAIModelId = Parameters<ReturnType<typeof createOpenAI>["chat"]>[0];
type AnthropicModelId = Parameters<ReturnType<typeof createAnthropic>["chat"]>[0];
type GoogleModelId = Parameters<ReturnType<typeof createGoogleGenerativeAI>["chat"]>[0];

type OpenAIEmbeddingModelId = Parameters<ReturnType<typeof createOpenAI>["embedding"]>[0];
type GoogleEmbeddingModelId = Parameters<ReturnType<typeof createGoogleGenerativeAI>["textEmbeddingModel"]>[0];

export interface ModelIdByProvider {
  "openai": OpenAIModelId;
  "anthropic": AnthropicModelId;
  "google": GoogleModelId;
  "baseten": string;
  "openai-compatible": string;
}

export interface EmbeddingModelIdByProvider {
  "openai": OpenAIEmbeddingModelId;
  "google": GoogleEmbeddingModelId;
  "baseten": string;
  "openai-compatible": string;
}

export interface ModelRequestOptions<P extends SupportedProvider = SupportedProvider> extends MuxAIOptions {
  provider?: P;
  model?: ModelIdByProvider[P];
}

export interface ResolvedModel<P extends SupportedProvider = SupportedProvider> {
  provider: P;
  modelId: ModelIdByProvider[P];
  model: LanguageModel;
}

export const DEFAULT_LANGUAGE_MODELS: { [K in EvalSupportedProvider]: ModelIdByProvider[K] } = {
  // GPT-5.6 models default to medium reasoning when no effort is specified.
  openai: "gpt-5.6-luna",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-3-flash-preview",
};

const DEFAULT_EMBEDDING_MODELS: {
  [K in Exclude<SupportedEmbeddingProvider, "baseten" | "openai-compatible">]: EmbeddingModelIdByProvider[K];
} = {
  openai: "text-embedding-3-small",
  google: "gemini-embedding-001",
};

function resolveBasetenLanguageModelId(model?: string): string {
  const resolved = model ?? env.BASETEN_MODEL;
  if (!resolved) {
    throw providerNotConfiguredError(
      "Baseten model is required. Pass `model` when provider is \"baseten\" or set BASETEN_MODEL.",
      { provider: "baseten", reason: "model_missing", settings: ["BASETEN_MODEL"] },
    );
  }
  return resolved;
}

function resolveBasetenEmbeddingModelId(options: ClassifiedErrorsOption, model?: string): string {
  const resolved = model ?? env.BASETEN_EMBEDDING_MODEL;
  if (!resolved) {
    throw providerConfigError(providerNotConfiguredError(
      "Baseten embedding model is required. Pass `model` when provider is \"baseten\" or set BASETEN_EMBEDDING_MODEL.",
      { provider: "baseten", reason: "model_missing", settings: ["BASETEN_EMBEDDING_MODEL"] },
    ), options);
  }
  return resolved;
}

function resolveOpenAICompatibleLanguageModelId(model?: string): string {
  const resolved = model ?? env.OPENAI_COMPATIBLE_MODEL;
  if (!resolved) {
    throw providerNotConfiguredError(
      "OpenAI-compatible model is required. Pass `model` when provider is \"openai-compatible\" or set OPENAI_COMPATIBLE_MODEL.",
      { provider: "openai-compatible", reason: "model_missing", settings: ["OPENAI_COMPATIBLE_MODEL"] },
    );
  }
  return resolved;
}

function resolveOpenAICompatibleEmbeddingModelId(options: ClassifiedErrorsOption, model?: string): string {
  const resolved = model ?? env.OPENAI_COMPATIBLE_EMBEDDING_MODEL;
  if (!resolved) {
    throw providerConfigError(providerNotConfiguredError(
      "OpenAI-compatible embedding model is required. Pass `model` when provider is \"openai-compatible\" or set OPENAI_COMPATIBLE_EMBEDDING_MODEL.",
      { provider: "openai-compatible", reason: "model_missing", settings: ["OPENAI_COMPATIBLE_EMBEDDING_MODEL"] },
    ), options);
  }
  return resolved;
}

export function getDefaultLanguageModel<P extends SupportedProvider = SupportedProvider>(
  provider: P,
): ModelIdByProvider[P] {
  if (provider === "baseten") {
    return resolveBasetenLanguageModelId() as ModelIdByProvider[P];
  }
  if (provider === "openai-compatible") {
    return resolveOpenAICompatibleLanguageModelId() as ModelIdByProvider[P];
  }

  return DEFAULT_LANGUAGE_MODELS[provider as EvalSupportedProvider] as ModelIdByProvider[P];
}

export function getDefaultEmbeddingModel<P extends SupportedEmbeddingProvider = SupportedEmbeddingProvider>(
  provider: P,
  options: ClassifiedErrorsOption = {},
): EmbeddingModelIdByProvider[P] {
  if (provider === "baseten") {
    return resolveBasetenEmbeddingModelId(options) as EmbeddingModelIdByProvider[P];
  }
  if (provider === "openai-compatible") {
    return resolveOpenAICompatibleEmbeddingModelId(options) as EmbeddingModelIdByProvider[P];
  }

  return DEFAULT_EMBEDDING_MODELS[
    provider as Exclude<SupportedEmbeddingProvider, "baseten" | "openai-compatible">
  ] as EmbeddingModelIdByProvider[P];
}

/**
 * All language models available per provider.
 * Includes the default model plus any additional models for evaluation and selection.
 * Deprecated models remain selectable during their grace period.
 */
export const LANGUAGE_MODELS: { [K in EvalSupportedProvider]: ModelIdByProvider[K][] } = {
  openai: ["gpt-5.6-luna", "gpt-5.1", "gpt-5-mini"],
  anthropic: ["claude-sonnet-5-5"],
  google: ["gemini-3-flash-preview", "gemini-3.1-flash-lite", "gemini-2.5-flash"],
};

export type ModelDeprecationPhase = "warn" | "blocked";

/**
 * Lifecycle metadata for a language model that is being phased out.
 *
 * @remarks
 * - "warn": model is still supported, but logs migration guidance.
 * - "blocked": model is no longer supported and throws with migration guidance.
 */
export interface LanguageModelDeprecation {
  provider: SupportedProvider;
  modelId: string;
  replacementModelId?: string;
  phase: ModelDeprecationPhase;
  deprecatedOn: string;
  sunsetOn?: string;
  reason?: string;
}

/**
 * Deprecated language models that remain supported during a grace period.
 * This enables gradual migration while clearly signaling planned removal.
 */
export const LANGUAGE_MODEL_DEPRECATIONS: LanguageModelDeprecation[] = [
  {
    provider: "openai",
    modelId: "gpt-5.1",
    replacementModelId: "gpt-5.6-luna",
    phase: "warn",
    deprecatedOn: "2026-08-01",
    sunsetOn: "2026-10-01",
    reason: "GPT-5.6 Luna with its default medium reasoning effort is the new OpenAI default.",
  },
  {
    provider: "google",
    modelId: "gemini-2.5-flash",
    replacementModelId: "gemini-3.1-flash-lite",
    phase: "warn",
    deprecatedOn: "2026-03-03",
    sunsetOn: "2026-06-17",
    reason: "Gemini 3.1 Flash-Lite offers better quality/latency/cost balance in current evals.",
  },
  {
    provider: "google",
    modelId: "gemini-3.1-flash-lite-preview",
    replacementModelId: "gemini-3.1-flash-lite",
    phase: "blocked",
    deprecatedOn: "2026-05-12",
    sunsetOn: "2026-05-25",
    reason: "Google shut down Gemini 3.1 Flash-Lite Preview on 2026-05-25.",
  },
  {
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
    replacementModelId: "claude-sonnet-5-5",
    phase: "blocked",
    deprecatedOn: "2026-11-30",
    sunsetOn: "2026-11-30",
    reason: "Anthropic retired Claude Sonnet 4.5 on 2026-11-30.",
  },
];

const warnedDeprecatedLanguageModels = new Set<string>();

/**
 * Returns deprecation metadata for a provider/model pair, if any.
 */
export function getLanguageModelDeprecation(
  provider: SupportedProvider,
  modelId: string,
): LanguageModelDeprecation | undefined {
  return LANGUAGE_MODEL_DEPRECATIONS.find(
    deprecation => deprecation.provider === provider && deprecation.modelId === modelId,
  );
}

function maybeWarnOrThrowForDeprecatedLanguageModel(provider: SupportedProvider, modelId: string): void {
  const deprecation = getLanguageModelDeprecation(provider, modelId);
  if (!deprecation) {
    return;
  }

  const replacementText = deprecation.replacementModelId ?
    ` Use replacement provider="${provider}" model="${deprecation.replacementModelId}" instead.` :
    "";
  const sunsetText = deprecation.sunsetOn ? ` Planned removal date: ${deprecation.sunsetOn}.` : "";
  const reasonText = deprecation.reason ? ` Reason: ${deprecation.reason}` : "";

  const message =
    deprecation.phase === "blocked" ?
      `Language model is no longer supported for provider="${provider}" model="${modelId}".${replacementText}${reasonText}` :
      `Language model is deprecated and in a grace period for provider="${provider}" model="${modelId}".${replacementText}${sunsetText}${reasonText}`;

  if (deprecation.phase === "blocked") {
    throw modelRetiredError(message, { provider, model: modelId, replacementModel: deprecation.replacementModelId });
  }

  const warningKey = `${provider}:${modelId}`;
  if (warnedDeprecatedLanguageModels.has(warningKey)) {
    return;
  }

  warnedDeprecatedLanguageModels.add(warningKey);
  console.warn(message);
}

export function resetLanguageModelDeprecationWarningsForTests(): void {
  warnedDeprecatedLanguageModels.clear();
}

/**
 * A (provider, modelId) pair used for evaluation iteration.
 */
export interface EvalModelConfig {
  provider: EvalSupportedProvider;
  modelId: ModelIdByProvider[EvalSupportedProvider];
}

export type EvalModelSelection = "default" | "all";

export interface ResolveEvalModelConfigsOptions {
  selection?: EvalModelSelection;
  modelPairs?: string[];
}

function getDefaultEvalModelConfigs(): EvalModelConfig[] {
  return (Object.entries(DEFAULT_LANGUAGE_MODELS) as [EvalSupportedProvider, ModelIdByProvider[EvalSupportedProvider]][])
    .map(([provider, modelId]) => ({ provider, modelId }));
}

function getAllEvalModelConfigs(): EvalModelConfig[] {
  return (Object.entries(LANGUAGE_MODELS) as [EvalSupportedProvider, ModelIdByProvider[EvalSupportedProvider][]][])
    .flatMap(([provider, models]) => models.map(modelId => ({ provider, modelId })));
}

function isSupportedEvalProvider(value: string): value is EvalSupportedProvider {
  return value === "openai" || value === "anthropic" || value === "google";
}

function parseEvalModelPair(value: string): EvalModelConfig | undefined {
  const trimmed = value.trim();
  const [providerRaw, modelIdRaw] = trimmed.split(":", 2);
  const provider = providerRaw?.trim();
  const modelId = modelIdRaw?.trim();

  // Eval tooling configuration (MUX_AI_EVAL_MODELS), not reachable from a workflow's options.
  if (!provider || !modelId) {
    throw internalError(
      `Invalid eval model pair "${value}". Use "provider:model" (example: "openai:gpt-5.6-luna").`,
      { setting: "MUX_AI_EVAL_MODELS", reason: "invalid_format" },
    );
  }

  if (provider === "baseten" || provider === "openai-compatible") {
    return undefined;
  }

  if (!isSupportedEvalProvider(provider)) {
    throw internalError(
      `Unsupported eval provider "${provider}" in "${value}". Supported providers: ${Object.keys(LANGUAGE_MODELS).join(", ")}.`,
      { setting: "MUX_AI_EVAL_MODELS", reason: "provider_unsupported" },
    );
  }

  const supportedModels = LANGUAGE_MODELS[provider] as string[];
  if (!supportedModels.includes(modelId)) {
    throw internalError(
      `Unsupported eval model "${modelId}" for provider "${provider}". Supported models: ${supportedModels.join(", ")}.`,
      { setting: "MUX_AI_EVAL_MODELS", reason: "model_unsupported", provider },
    );
  }

  maybeWarnOrThrowForDeprecatedLanguageModel(provider, modelId);

  return {
    provider,
    modelId: modelId as ModelIdByProvider[EvalSupportedProvider],
  };
}

/**
 * Resolves eval model configurations.
 *
 * Selection order:
 * 1) Explicit model pairs (provider:model)
 * 2) Selection mode ("default" | "all")
 * 3) Default mode ("default")
 */
export function resolveEvalModelConfigs(options: ResolveEvalModelConfigsOptions = {}): EvalModelConfig[] {
  const explicitPairs = options.modelPairs?.map(value => value.trim()).filter(Boolean) ?? [];
  if (explicitPairs.length > 0) {
    const dedupedPairs = Array.from(new Set(explicitPairs));
    return dedupedPairs
      .map(parseEvalModelPair)
      .filter((config): config is EvalModelConfig => Boolean(config));
  }

  const selection = options.selection ?? "default";
  if (selection === "all") {
    return getAllEvalModelConfigs();
  }

  return getDefaultEvalModelConfigs();
}

/**
 * Environment variables for selecting eval models at runtime.
 *
 * - MUX_AI_EVAL_MODEL_SET: "default" | "all" (default: "default")
 * - MUX_AI_EVAL_MODELS: comma-separated "provider:model" pairs
 *   (takes precedence over MUX_AI_EVAL_MODEL_SET)
 */
export function resolveEvalModelConfigsFromEnv(environment: Env = env): EvalModelConfig[] {
  const rawSelection = environment.MUX_AI_EVAL_MODEL_SET?.trim();
  const rawModelPairs = environment.MUX_AI_EVAL_MODELS?.trim();
  let selection: EvalModelSelection;
  if (!rawSelection || rawSelection === "default") {
    selection = "default";
  } else if (rawSelection === "all") {
    selection = "all";
  } else {
    // Eval tooling configuration, not reachable from a workflow's options.
    throw internalError(
      `Invalid MUX_AI_EVAL_MODEL_SET="${rawSelection}". Expected "default" or "all".`,
      { setting: "MUX_AI_EVAL_MODEL_SET", reason: "invalid_format" },
    );
  }

  let modelPairs: string[] | undefined;
  if (rawModelPairs) {
    modelPairs = rawModelPairs.split(",").map(value => value.trim()).filter(Boolean);
  }

  return resolveEvalModelConfigs({
    selection,
    modelPairs,
  });
}

/**
 * Flattened list of (provider, modelId) pairs for evaluation iteration.
 * Resolved from env so eval runs can target default models, all models, or an explicit list.
 */
export const EVAL_MODEL_CONFIGS: EvalModelConfig[] = resolveEvalModelConfigsFromEnv();

export function resolveLanguageModelConfig<P extends SupportedProvider = SupportedProvider>(
  options: ModelRequestOptions<P> = {},
): { provider: P; modelId: ModelIdByProvider[P] } {
  const provider = options.provider || ("openai" as P);
  const modelId = (options.model || getDefaultLanguageModel(provider)) as ModelIdByProvider[P];
  maybeWarnOrThrowForDeprecatedLanguageModel(provider, modelId);

  return { provider, modelId };
}

export function resolveEmbeddingModelConfig<P extends SupportedEmbeddingProvider = "openai">(
  options: MuxAIOptions & { provider?: P; model?: EmbeddingModelIdByProvider[P] } = {},
  errorOptions: ClassifiedErrorsOption = {},
): { provider: P; modelId: EmbeddingModelIdByProvider[P] } {
  const provider = options.provider || ("openai" as P);
  const modelId = (options.model || getDefaultEmbeddingModel(provider, errorOptions)) as EmbeddingModelIdByProvider[P];

  return { provider, modelId };
}

// ─────────────────────────────────────────────────────────────────────────────
// Model Pricing
// ─────────────────────────────────────────────────────────────────────────────
//
// Pricing is in USD per million tokens. These values are used for cost estimation
// in evaluations and should be periodically verified against official sources.
//
// Sources (verified on 2026-08-01):
// - OpenAI: https://developers.openai.com/api/docs/pricing
// - Anthropic: https://www.anthropic.com/pricing
// - Google: https://ai.google.dev/gemini-api/docs/pricing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pricing structure for a language model.
 * All costs are in USD per million tokens.
 */
export interface ModelPricing {
  /** Cost per million input tokens (USD). */
  inputPerMillion: number;
  /** Cost per million output tokens (USD). */
  outputPerMillion: number;
  /** Cost per million cached input tokens (USD), if supported. */
  cachedInputPerMillion?: number;
  /** Cost per million cache-write tokens (USD), if separately billed. */
  cacheWritePerMillion?: number;
  /** Higher rates applied to the full request above a model-specific input threshold. */
  longContext?: {
    /** Long-context rates apply when input tokens exceed this threshold. */
    inputTokenThreshold: number;
    /** Cost per million input tokens (USD). */
    inputPerMillion: number;
    /** Cost per million output tokens (USD). */
    outputPerMillion: number;
    /** Cost per million cached input tokens (USD), if supported. */
    cachedInputPerMillion?: number;
    /** Cost per million cache-write tokens (USD), if separately billed. */
    cacheWritePerMillion?: number;
  };
  /** URL to the official pricing page for verification. */
  pricingUrl: string;
}

/**
 * Per-model pricing data for all supported language models.
 * Used for model-specific cost estimation in evaluations and expense tracking.
 *
 * @remarks
 * Prices are subject to change. Verify against official sources before production use.
 * When adding a new model to LANGUAGE_MODELS, add its pricing here as well.
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // OpenAI models
  // Reference: https://developers.openai.com/api/docs/pricing
  "gpt-5.6-luna": {
    inputPerMillion: 0.20,
    outputPerMillion: 1.20,
    cachedInputPerMillion: 0.02,
    cacheWritePerMillion: 0.25,
    longContext: {
      inputTokenThreshold: 272_000,
      inputPerMillion: 0.40,
      outputPerMillion: 1.80,
      cachedInputPerMillion: 0.04,
      cacheWritePerMillion: 0.50,
    },
    pricingUrl: "https://developers.openai.com/api/docs/pricing",
  },
  "gpt-5.1": {
    inputPerMillion: 1.25,
    outputPerMillion: 10.00,
    cachedInputPerMillion: 0.125,
    pricingUrl: "https://developers.openai.com/api/docs/pricing",
  },
  "gpt-5-mini": {
    inputPerMillion: 0.25,
    outputPerMillion: 2.00,
    cachedInputPerMillion: 0.025,
    pricingUrl: "https://developers.openai.com/api/docs/pricing",
  },

  // Anthropic models
  // Reference: https://www.anthropic.com/pricing
  "claude-sonnet-5-5": {
    inputPerMillion: 2.00,
    outputPerMillion: 10.00,
    cachedInputPerMillion: 0.10,
    pricingUrl: "https://www.anthropic.com/pricing",
  },

  // Google models
  // Reference: https://ai.google.dev/gemini-api/docs/pricing
  "gemini-3.1-flash-lite": {
    inputPerMillion: 0.25,
    outputPerMillion: 1.50,
    cachedInputPerMillion: 0.025,
    pricingUrl: "https://ai.google.dev/gemini-api/docs/pricing",
  },
  "gemini-3-flash-preview": {
    inputPerMillion: 0.50,
    outputPerMillion: 3.00,
    cachedInputPerMillion: 0.05,
    pricingUrl: "https://ai.google.dev/gemini-api/docs/pricing",
  },
  "gemini-2.5-flash": {
    inputPerMillion: 0.30,
    outputPerMillion: 2.50,
    cachedInputPerMillion: 0.03,
    pricingUrl: "https://ai.google.dev/gemini-api/docs/pricing",
  },
};

/**
 * Calculates the estimated cost for a request based on token usage and model-specific pricing.
 *
 * @param modelId - The specific model ID used
 * @param inputTokens - Number of input tokens consumed
 * @param outputTokens - Number of output tokens generated
 * @param cachedInputTokens - Number of input tokens served from cache (optional)
 * @param cacheWriteTokens - Number of input tokens written to cache (optional)
 * @returns Estimated cost in USD
 *
 * @example
 * ```typescript
 * const cost = calculateModelCost('gpt-5-mini', 2000, 500);
 * console.log(`Estimated cost: $${cost.toFixed(6)}`);
 * ```
 */
export function calculateModelCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number = 0,
  cacheWriteTokens: number = 0,
): number {
  const pricing = MODEL_PRICING[modelId];
  // Cost estimation is eval tooling only; no workflow calls it.
  if (!pricing) {
    throw internalError(`No pricing data for model: ${modelId}. Add pricing to MODEL_PRICING in providers.ts.`, { model: modelId });
  }

  const applicablePricing = pricing.longContext && inputTokens > pricing.longContext.inputTokenThreshold ?
    pricing.longContext :
    pricing;
  const hasSeparateCacheWritePricing = applicablePricing.cacheWritePerMillion !== undefined;
  const separatelyPricedCacheWriteTokens = hasSeparateCacheWritePricing ? cacheWriteTokens : 0;
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens - separatelyPricedCacheWriteTokens);

  const inputCost = (uncachedInputTokens / 1_000_000) * applicablePricing.inputPerMillion;
  const outputCost = (outputTokens / 1_000_000) * applicablePricing.outputPerMillion;
  let cachedCost = 0;
  if (applicablePricing.cachedInputPerMillion) {
    cachedCost = (cachedInputTokens / 1_000_000) * applicablePricing.cachedInputPerMillion;
  }
  let cacheWriteCost = 0;
  if (applicablePricing.cacheWritePerMillion !== undefined) {
    cacheWriteCost = (cacheWriteTokens / 1_000_000) * applicablePricing.cacheWritePerMillion;
  }

  return inputCost + outputCost + cachedCost + cacheWriteCost;
}

/**
 * Calculates the estimated cost for a request based on token usage.
 * Uses each provider's default model pricing from MODEL_PRICING.
 *
 * @param provider - The AI provider used
 * @param inputTokens - Number of input tokens consumed
 * @param outputTokens - Number of output tokens generated
 * @param cachedInputTokens - Number of input tokens served from cache (optional)
 * @param cacheWriteTokens - Number of input tokens written to cache (optional)
 * @returns Estimated cost in USD
 *
 * @example
 * ```typescript
 * const cost = calculateCost('openai', 2000, 500);
 * console.log(`Estimated cost: $${cost.toFixed(6)}`);
 * ```
 */
export function calculateCost(
  provider: SupportedProvider,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number = 0,
  cacheWriteTokens: number = 0,
): number {
  if (provider === "baseten" || provider === "openai-compatible") {
    return 0;
  }

  const defaultModelId = DEFAULT_LANGUAGE_MODELS[provider];
  return calculateModelCost(defaultModelId, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens);
}

function requireEnv(value: string | undefined, name: string, provider: SupportedProvider, options: ClassifiedErrorsOption): string {
  if (!value) {
    throw providerConfigError(providerNotConfiguredError(
      `Missing ${name}. Set ${name} in your environment or pass it in options.`,
      { provider, reason: "api_key_missing", settings: [name] },
    ), options);
  }
  return value;
}

type ModelKind = "language" | "embedding";

const BASETEN_MODEL_APIS_BASE_URL = "https://inference.baseten.co/v1";

interface OpenAICompatibleSettings {
  apiKey?: string;
  baseURL: string;
}

function readCredentialString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed
    .replace(/\/(chat\/completions|responses|embeddings)\/?$/, "")
    .replace(/\/$/, "");
}

function isDedicatedBasetenModelUrl(value: string | undefined): boolean {
  return Boolean(value && (value.includes("/sync") || value.includes("/predict")));
}

// Baseten serves dedicated deployments at ".../sync/v1" endpoints ("/predict"
// endpoints are not OpenAI-compatible), so validate up front rather than
// letting requests fail opaquely.
function validateDedicatedBasetenUrl(url: string, kind: ModelKind, options: ClassifiedErrorsOption): string {
  if (kind === "language") {
    if (!url.includes("/sync/v1")) {
      throw providerConfigError(providerNotConfiguredError(
        "Baseten dedicated deployment URLs must be /sync/v1 endpoints for language models (\"/predict\" URLs are not supported). " +
        "Update BASETEN_URL (or basetenUrl in credentials) to the deployment's /sync/v1 URL.",
        { provider: "baseten", reason: "base_url_unsupported", settings: ["BASETEN_URL", "basetenUrl"] },
      ), options);
    }
    return url;
  }

  if (!url.includes("/sync")) {
    throw providerConfigError(basetenEmbeddingUrlUnsupportedError(), options);
  }
  return url;
}

function basetenEmbeddingUrlUnsupportedError() {
  return providerNotConfiguredError(
    "Baseten embeddings require a dedicated /sync or /sync/v1 deployment URL. Set BASETEN_EMBEDDING_URL or provide basetenEmbeddingUrl in credentials.",
    { provider: "baseten", reason: "base_url_unsupported", settings: ["BASETEN_EMBEDDING_URL", "basetenEmbeddingUrl"] },
  );
}

// Dedicated "/sync" embedding deployments expose their OpenAI-compatible API
// under "/sync/v1".
function basetenEndpointBaseUrl(url: string, kind: ModelKind): string {
  if (kind === "embedding" && !url.includes("/sync/v1")) {
    return `${url}/v1`;
  }
  return url;
}

function basetenBaseUrlFromUrl(url: string | undefined, kind: ModelKind, options: ClassifiedErrorsOption): string {
  const normalized = normalizeBaseUrl(url);
  if (!normalized) {
    if (kind === "embedding") {
      throw providerConfigError(providerNotConfiguredError(
        "Baseten embedding URL is required. Set BASETEN_EMBEDDING_URL or provide basetenEmbeddingUrl in credentials.",
        { provider: "baseten", reason: "base_url_missing", settings: ["BASETEN_EMBEDDING_URL", "basetenEmbeddingUrl"] },
      ), options);
    }
    return BASETEN_MODEL_APIS_BASE_URL;
  }

  if (isDedicatedBasetenModelUrl(normalized)) {
    return basetenEndpointBaseUrl(validateDedicatedBasetenUrl(normalized, kind, options), kind);
  }

  if (kind === "embedding") {
    throw providerConfigError(basetenEmbeddingUrlUnsupportedError(), options);
  }

  // Any other URL is a shared OpenAI-compatible base URL.
  return normalized;
}

function resolveBasetenBaseUrlFromRecord(
  record: Record<string, unknown> | undefined,
  kind: ModelKind,
  options: ClassifiedErrorsOption,
): string {
  // Embeddings never fall back to the language deployment's URL: reusing an
  // LLM's /sync/v1 endpoint for embed requests fails opaquely at runtime, so
  // require embedding-specific configuration instead.
  if (kind === "embedding") {
    return basetenBaseUrlFromUrl(
      readCredentialString(record, "basetenEmbeddingUrl") ?? env.BASETEN_EMBEDDING_URL,
      kind,
      options,
    );
  }

  return basetenBaseUrlFromUrl(
    readCredentialString(record, "basetenUrl") ?? env.BASETEN_URL,
    kind,
    options,
  );
}

function resolveOpenAICompatibleSettingsFromRecord(
  record: Record<string, unknown> | undefined,
  kind: ModelKind,
  options: ClassifiedErrorsOption,
): OpenAICompatibleSettings {
  // Some local or self-hosted OpenAI-compatible endpoints don't require a key.
  const apiKey = readCredentialString(record, "openaiCompatibleApiKey") ?? env.OPENAI_COMPATIBLE_API_KEY;
  const sharedBaseUrl = readCredentialString(record, "openaiCompatibleBaseUrl") ?? env.OPENAI_COMPATIBLE_BASE_URL;
  const baseUrl = normalizeBaseUrl(
    kind === "embedding" ?
      readCredentialString(record, "openaiCompatibleEmbeddingBaseUrl") ??
      env.OPENAI_COMPATIBLE_EMBEDDING_BASE_URL ??
      sharedBaseUrl :
      sharedBaseUrl,
  );

  if (!baseUrl) {
    throw providerConfigError(providerNotConfiguredError(
      "OpenAI-compatible base URL is required. Set OPENAI_COMPATIBLE_BASE_URL or provide openaiCompatibleBaseUrl in credentials.",
      {
        provider: "openai-compatible",
        reason: "base_url_missing",
        settings: kind === "embedding" ?
            ["OPENAI_COMPATIBLE_EMBEDDING_BASE_URL", "openaiCompatibleEmbeddingBaseUrl", "OPENAI_COMPATIBLE_BASE_URL", "openaiCompatibleBaseUrl"] :
            ["OPENAI_COMPATIBLE_BASE_URL", "openaiCompatibleBaseUrl"],
      },
    ), options);
  }

  return { apiKey, baseURL: baseUrl };
}

// Without supportsStructuredOutputs the AI SDK downgrades schema-constrained
// output to bare json_object mode, which reasoning models handle poorly
// (rambling or truncated JSON that fails to parse). Endpoints that lack
// json_schema support fail loudly instead, which is the better failure mode.
function createBasetenProvider(apiKey: string | undefined, baseURL: string) {
  return createOpenAICompatible({
    name: "baseten",
    apiKey,
    baseURL,
    supportsStructuredOutputs: true,
  });
}

function createGenericOpenAICompatibleProvider(settings: OpenAICompatibleSettings) {
  return createOpenAICompatible({
    name: "openai-compatible",
    ...settings,
    supportsStructuredOutputs: true,
  });
}

/**
 * Creates a language model instance from serializable config.
 * Use this in steps to instantiate models from config passed through workflow.
 * Fetches credentials internally from environment variables to avoid exposing them in step I/O.
 */
export async function createLanguageModelFromConfig<P extends SupportedProvider = SupportedProvider>(
  provider: P,
  modelId: ModelIdByProvider[P],
  credentials?: WorkflowCredentialsInput,
): Promise<LanguageModel> {
  maybeWarnOrThrowForDeprecatedLanguageModel(provider, modelId);

  const resolvedCredentials = await resolveWorkflowCredentials(credentials);
  const credentialsRecord = resolvedCredentials as Record<string, unknown>;

  switch (provider) {
    case "openai": {
      const apiKey = resolveProviderApiKeyFromCredentials("openai", resolvedCredentials, CLASSIFIED);
      const openai = createOpenAI({ apiKey });
      return openai(modelId);
    }
    case "baseten": {
      const apiKey = resolveProviderApiKeyFromCredentials("baseten", resolvedCredentials, CLASSIFIED);
      const baseten = createBasetenProvider(apiKey, resolveBasetenBaseUrlFromRecord(credentialsRecord, "language", CLASSIFIED));
      return baseten.chatModel(modelId);
    }
    case "openai-compatible": {
      const compatible = createGenericOpenAICompatibleProvider(
        resolveOpenAICompatibleSettingsFromRecord(credentialsRecord, "language", CLASSIFIED),
      );
      return compatible.chatModel(modelId);
    }
    case "anthropic": {
      const apiKey = resolveProviderApiKeyFromCredentials("anthropic", resolvedCredentials, CLASSIFIED);
      const anthropic = createAnthropic({ apiKey });
      return anthropic(modelId);
    }
    case "google": {
      const apiKey = resolveProviderApiKeyFromCredentials("google", resolvedCredentials, CLASSIFIED);
      const google = createGoogleGenerativeAI({ apiKey });
      return google(modelId);
    }
    default: {
      // Reachable from JavaScript callers, whatever the types say.
      const exhaustiveCheck: never = provider;
      throw providerUnsupportedError(`Unsupported provider: ${exhaustiveCheck}`, exhaustiveCheck);
    }
  }
}

/**
 * Creates an embedding model instance from serializable config.
 * Use this in steps to instantiate embedding models from config passed through workflow.
 * Fetches credentials internally from environment variables to avoid exposing them in step I/O.
 */
export async function createEmbeddingModelFromConfig<
  P extends SupportedEmbeddingProvider = SupportedEmbeddingProvider,
>(
  provider: P,
  modelId: EmbeddingModelIdByProvider[P],
  credentials?: WorkflowCredentialsInput,
  options: ClassifiedErrorsOption = {},
): Promise<EmbeddingModel> {
  const resolvedCredentials = await resolveWorkflowCredentials(credentials);
  const credentialsRecord = resolvedCredentials as Record<string, unknown>;

  switch (provider) {
    case "openai": {
      const apiKey = resolveProviderApiKeyFromCredentials("openai", resolvedCredentials, options);
      const openai = createOpenAI({ apiKey });
      return openai.embedding(modelId);
    }
    case "baseten": {
      const apiKey = resolveProviderApiKeyFromCredentials("baseten", resolvedCredentials, options);
      const baseten = createBasetenProvider(apiKey, resolveBasetenBaseUrlFromRecord(credentialsRecord, "embedding", options));
      return baseten.textEmbeddingModel(modelId);
    }
    case "openai-compatible": {
      const compatible = createGenericOpenAICompatibleProvider(
        resolveOpenAICompatibleSettingsFromRecord(credentialsRecord, "embedding", options),
      );
      return compatible.textEmbeddingModel(modelId);
    }
    case "google": {
      const apiKey = resolveProviderApiKeyFromCredentials("google", resolvedCredentials, options);
      const google = createGoogleGenerativeAI({ apiKey });
      return google.textEmbeddingModel(modelId);
    }
    default: {
      // Reachable from JavaScript callers, whatever the types say.
      const exhaustiveCheck: never = provider;
      throw providerConfigError(providerUnsupportedError(`Unsupported embedding provider: ${exhaustiveCheck}`, exhaustiveCheck), options);
    }
  }
}

/**
 * Resolves a language model from a suggested provider.
 */
export function resolveLanguageModel<P extends SupportedProvider = SupportedProvider>(
  options: ModelRequestOptions<P> = {},
): ResolvedModel<P> {
  const { provider, modelId } = resolveLanguageModelConfig(options);

  switch (provider) {
    case "openai": {
      const apiKey = env.OPENAI_API_KEY;
      requireEnv(apiKey, "OPENAI_API_KEY", provider, CLASSIFIED);
      const openai = createOpenAI({
        apiKey,
      });

      return {
        provider,
        modelId,
        model: openai(modelId),
      };
    }
    case "baseten": {
      const apiKey = env.BASETEN_API_KEY;
      requireEnv(apiKey, "BASETEN_API_KEY", provider, CLASSIFIED);
      const baseten = createBasetenProvider(apiKey, resolveBasetenBaseUrlFromRecord(undefined, "language", CLASSIFIED));

      return {
        provider,
        modelId,
        model: baseten.chatModel(modelId),
      };
    }
    case "openai-compatible": {
      const compatible = createGenericOpenAICompatibleProvider(
        resolveOpenAICompatibleSettingsFromRecord(undefined, "language", CLASSIFIED),
      );

      return {
        provider,
        modelId,
        model: compatible.chatModel(modelId),
      };
    }
    case "anthropic": {
      const apiKey = env.ANTHROPIC_API_KEY;
      requireEnv(apiKey, "ANTHROPIC_API_KEY", provider, CLASSIFIED);
      const anthropic = createAnthropic({
        apiKey,
      });

      return {
        provider,
        modelId,
        model: anthropic(modelId),
      };
    }
    case "google": {
      const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY;
      requireEnv(apiKey, "GOOGLE_GENERATIVE_AI_API_KEY", provider, CLASSIFIED);
      const google = createGoogleGenerativeAI({
        apiKey,
      });

      return {
        provider,
        modelId,
        model: google(modelId),
      };
    }
    default: {
      // Reachable from JavaScript callers, whatever the types say.
      const exhaustiveCheck: never = provider;
      throw providerUnsupportedError(`Unsupported provider: ${exhaustiveCheck}`, exhaustiveCheck);
    }
  }
}

/**
 * Resolves an embedding model from a suggested provider.
 */
export function resolveEmbeddingModel<P extends SupportedEmbeddingProvider = "openai">(
  options: MuxAIOptions & { provider?: P; model?: EmbeddingModelIdByProvider[P] } = {},
  errorOptions: ClassifiedErrorsOption = {},
): { provider: P; modelId: EmbeddingModelIdByProvider[P]; model: EmbeddingModel } {
  const { provider, modelId } = resolveEmbeddingModelConfig(options, errorOptions);

  switch (provider) {
    case "openai": {
      const apiKey = env.OPENAI_API_KEY;
      requireEnv(apiKey, "OPENAI_API_KEY", provider, errorOptions);
      const openai = createOpenAI({
        apiKey,
      });

      return {
        provider,
        modelId,
        model: openai.embedding(modelId),
      };
    }
    case "baseten": {
      const apiKey = env.BASETEN_API_KEY;
      requireEnv(apiKey, "BASETEN_API_KEY", provider, errorOptions);
      const baseten = createBasetenProvider(apiKey, resolveBasetenBaseUrlFromRecord(undefined, "embedding", errorOptions));

      return {
        provider,
        modelId,
        model: baseten.textEmbeddingModel(modelId),
      };
    }
    case "openai-compatible": {
      const compatible = createGenericOpenAICompatibleProvider(
        resolveOpenAICompatibleSettingsFromRecord(undefined, "embedding", errorOptions),
      );

      return {
        provider,
        modelId,
        model: compatible.textEmbeddingModel(modelId),
      };
    }
    case "google": {
      const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY;
      requireEnv(apiKey, "GOOGLE_GENERATIVE_AI_API_KEY", provider, errorOptions);
      const google = createGoogleGenerativeAI({
        apiKey,
      });

      return {
        provider,
        modelId,
        model: google.textEmbeddingModel(modelId),
      };
    }
    default: {
      // Reachable from JavaScript callers, whatever the types say.
      const exhaustiveCheck: never = provider;
      throw providerConfigError(providerUnsupportedError(`Unsupported embedding provider: ${exhaustiveCheck}`, exhaustiveCheck), errorOptions);
    }
  }
}
