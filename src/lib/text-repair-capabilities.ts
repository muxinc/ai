import type { generateText, LanguageModel } from "ai";

export type ModelProviderOptions = Parameters<typeof generateText>[0]["providerOptions"];

// Explicit capabilities for models supported by this SDK. Unknown/custom models
// keep provider defaults; selecting a new model never guesses that none is valid.
const OPENAI_REPAIR_CAPABILITIES: Record<string, { supportsReasoningNone: boolean }> = {
  "gpt-5.1": { supportsReasoningNone: true },
  "gpt-5.6-luna": { supportsReasoningNone: true },
  "gpt-6-luna": { supportsReasoningNone: true },
  "gpt-6-sol": { supportsReasoningNone: true },
};

export function supportsOpenAIReasoningNone(model: LanguageModel): boolean {
  return typeof model === "object" && model.provider.startsWith("openai.") &&
    OPENAI_REPAIR_CAPABILITIES[model.modelId]?.supportsReasoningNone === true;
}

export function getTextRepairProviderOptions(model: LanguageModel) {
  if (!supportsOpenAIReasoningNone(model)) {
    return undefined;
  }
  return { openai: { reasoningEffort: "none", store: false } };
}

/**
 * Default provider options for calls that do direct extraction or rewriting and
 * gain nothing from reasoning: `reasoningEffort: "none"` on OpenAI models known
 * to accept it, provider defaults everywhere else.
 */
export function getReasoningNoneProviderOptions(model: LanguageModel): ModelProviderOptions {
  return supportsOpenAIReasoningNone(model) ? { openai: { reasoningEffort: "none" } } : undefined;
}
