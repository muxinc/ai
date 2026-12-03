import { embed } from "ai";

import type { ModelCallContext } from "../lib/content-policy-error.ts";
import { modelStepError, withContentPolicyAwareRetry } from "../lib/content-policy-error.ts";
import { throwIfWorkflowControlFlow } from "../lib/error-guards.ts";
import { MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError, wrapError } from "../lib/mux-ai-error.ts";
import {
  getAssetDurationSecondsFromAsset,
  getPlaybackIdForAsset,
} from "../lib/mux-assets.ts";
import type { EmbeddingModelIdByProvider, SupportedEmbeddingProvider } from "../lib/providers.ts";
import { createEmbeddingModelFromConfig, resolveEmbeddingModelConfig } from "../lib/providers.ts";
import { getErrorTokenUsage, rethrowWithTokenUsage } from "../lib/token-usage.ts";
import { signingCredentialsMissingError } from "../lib/url-signing.ts";
import { resolveMuxSigningContext } from "../lib/workflow-credentials.ts";
import { hasWorkflowScopeBoundaries, resolveWorkflowScope } from "../lib/workflow-scope.ts";
import { chunkText, chunkVTTCues } from "../primitives/text-chunking.ts";
import { fetchTranscriptForAsset, parseVTTCues } from "../primitives/transcripts.ts";
import type {
  ChunkEmbedding,
  ChunkingStrategy,
  ScopedMuxAIOptions,
  TextChunk,
  TokenUsage,
  VideoEmbeddingsResult,
  WorkflowCredentialsInput,
} from "../types.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** Configuration accepted by `generateEmbeddings`. */
export interface EmbeddingsOptions extends ScopedMuxAIOptions {
  /** AI provider used to generate embeddings (defaults to 'openai'). */
  provider?: SupportedEmbeddingProvider;
  /** Provider-specific model identifier (defaults to text-embedding-3-small for OpenAI). */
  model?: EmbeddingModelIdByProvider[SupportedEmbeddingProvider];
  /** Language code for transcript selection (defaults to first available). */
  languageCode?: string;
  /** Chunking strategy configuration (defaults to token-based with 500 tokens, 100 overlap). */
  chunkingStrategy?: ChunkingStrategy;
  /** Maximum number of chunks to process concurrently (defaults to 5). */
  batchSize?: number;
}

/** Alias for embedding results (supports video or audio transcripts). */
export type EmbeddingsResult = VideoEmbeddingsResult;

// ─────────────────────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Averages multiple embedding vectors into a single vector.
 *
 * @param embeddings - Array of embedding vectors to average
 * @returns Single averaged embedding vector
 */
function averageEmbeddings(embeddings: number[][]): number[] {
  if (embeddings.length === 0) {
    return [];
  }

  const dimensions = embeddings[0].length;
  const averaged = Array.from({ length: dimensions }, () => 0);

  for (const embedding of embeddings) {
    for (let i = 0; i < dimensions; i++) {
      averaged[i] += embedding[i];
    }
  }

  for (let i = 0; i < dimensions; i++) {
    averaged[i] /= embeddings.length;
  }

  return averaged;
}

/**
 * Generates embedding for a single text chunk using the specified AI provider.
 *
 * @param options - Configuration object
 * @param options.chunk - Text chunk to embed
 * @param options.provider - AI provider for embedding generation
 * @param options.modelId - Provider-specific model identifier
 * @param options.credentials - Optional workflow credentials for API access
 * @param options.assetId - The asset the chunk is from, for error facts
 * @returns Chunk embedding with metadata
 */
async function generateSingleChunkEmbedding({
  chunk,
  provider,
  modelId,
  credentials,
  assetId,
}: {
  chunk: TextChunk;
  provider: SupportedEmbeddingProvider;
  modelId: string;
  credentials?: WorkflowCredentialsInput;
  assetId: string;
}): Promise<{ chunk: ChunkEmbedding; usage?: TokenUsage }> {
  "use step";

  const model = await createEmbeddingModelFromConfig(provider, modelId, credentials, { classifiedErrors: true });
  const context: ModelCallContext = { call: "generate_embedding", provider, model: modelId };
  const response = await withContentPolicyAwareRetry(() =>
    embed({
      model,
      maxRetries: 0,
      value: chunk.text,
    }), undefined, context).catch((error: unknown) => {
    throw modelStepError(error, "Embedding model call failed", { ...context, assetId, chunkId: chunk.id });
  });

  return {
    chunk: {
      chunkId: chunk.id,
      embedding: response.embedding,
      metadata: {
        startTime: chunk.startTime,
        endTime: chunk.endTime,
        tokenCount: chunk.tokenCount,
      },
    },
    usage: typeof response.usage?.tokens === "number" ?
        { inputTokens: response.usage.tokens, totalTokens: response.usage.tokens } :
      undefined,
  };
}

/**
 * Generates vector embeddings for a media asset's transcript.
 *
 * This function:
 * 1. Fetches the transcript from Mux
 * 2. Chunks the transcript according to the specified strategy
 * 3. Generates embeddings for each chunk using the specified AI provider
 * 4. Returns both individual chunk embeddings and an averaged embedding
 *
 * @param assetId - Mux asset ID
 * @param options - Configuration options
 * @returns Embeddings result with chunks and averaged embedding
 *
 * @example
 * ```typescript
 * const embeddings = await generateEmbeddings("asset-id", {
 *   provider: "openai",
 *   chunkingStrategy: { type: "token", maxTokens: 500, overlap: 100 },
 * });
 *
 * // Store in vector database
 * for (const chunk of embeddings.chunks) {
 *   await db.insert({
 *     assetId: embeddings.assetId,
 *     chunkId: chunk.chunkId,
 *     embedding: chunk.embedding,
 *     metadata: chunk.metadata,
 *   });
 * }
 * ```
 */
async function generateEmbeddingsInternal(
  assetId: string,
  options: EmbeddingsOptions,
  collectedUsage: TokenUsage[],
): Promise<EmbeddingsResult> {
  const {
    provider = "openai",
    model,
    languageCode,
    chunkingStrategy = { type: "token", maxTokens: 500, overlap: 100 } as ChunkingStrategy,
    batchSize = 5,
    credentials,
    scope,
  } = options;

  const embeddingModel = resolveEmbeddingModelConfig({ ...options, provider, model }, { classifiedErrors: true });
  if (chunkingStrategy.type !== "token" && chunkingStrategy.type !== "vtt") {
    throw new MuxAiError("Unsupported chunking strategy.", {
      code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "chunkingStrategy.type", reason: "not_allowed", allowed: ["token", "vtt"], inputs: ["chunkingStrategy"] },
    });
  }
  // Fetch asset and playback ID
  const { asset: assetData, playbackId, policy } = await getPlaybackIdForAsset(assetId, credentials, options.assetSnapshot, { classifiedErrors: true });
  const assetDurationSeconds = getAssetDurationSecondsFromAsset(assetData);
  const effectiveScope = hasWorkflowScopeBoundaries(scope) ? scope : undefined;
  if (effectiveScope) {
    resolveWorkflowScope(effectiveScope, assetDurationSeconds, { classifiedErrors: true, assetId });
  }

  // Resolve signing context for signed playback IDs
  const signingContext = await resolveMuxSigningContext(credentials);
  if (policy === "signed" && !signingContext) {
    throw signingCredentialsMissingError();
  }

  // Fetch transcript (raw VTT for VTT strategy, cleaned text otherwise)
  const useVttChunking = chunkingStrategy.type === "vtt";
  const transcriptResult = await fetchTranscriptForAsset(assetData, playbackId, {
    languageCode,
    cleanTranscript: !useVttChunking,
    shouldSign: policy === "signed",
    credentials,
    required: true,
    scope: effectiveScope,
    classifiedErrors: true,
  });

  const transcriptText = transcriptResult.transcriptText;

  // Chunk the transcript
  const chunks = useVttChunking ?
      chunkVTTCues(
        parseVTTCues(transcriptText),
        chunkingStrategy.maxTokens,
        chunkingStrategy.overlapCues,
      ) :
      chunkText(transcriptText, chunkingStrategy);
  if (chunks.length === 0) {
    throw new MuxAiError("No chunks generated from transcript.", {
      code: MUX_AI_ERROR_CODES.TRANSCRIPT_EMPTY,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.ASSET,
      facts: { assetId, ...(transcriptResult.track?.id && { trackId: transcriptResult.track.id }) },
    });
  }

  // Generate embeddings for all chunks (process in batches)
  const chunkEmbeddings: ChunkEmbedding[] = [];
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);

    const batchOutcomes = await Promise.allSettled(
      batch.map(chunk =>
        generateSingleChunkEmbedding({
          chunk,
          provider: embeddingModel.provider,
          modelId: embeddingModel.modelId as string,
          credentials,
          assetId,
        }),
      ),
    );

    const failures: unknown[] = [];
    for (const outcome of batchOutcomes) {
      if (outcome.status === "fulfilled") {
        if (outcome.value.usage) {
          collectedUsage.push(outcome.value.usage);
        }
        chunkEmbeddings.push(outcome.value.chunk);
      } else {
        failures.push(outcome.reason);
      }
    }
    if (failures.length > 0) {
      // Workflow DevKit's control flow from any chunk's step wins over the other failures.
      for (const failure of failures) {
        throwIfWorkflowControlFlow(failure);
      }
      // The rethrown failure carries its own usage; the others' is recorded here.
      for (const failure of failures.slice(1)) {
        const usage = getErrorTokenUsage(failure);
        if (usage) {
          collectedUsage.push(usage);
        }
      }
      wrapError(failures[0], `Failed to generate embeddings with ${provider}`, { call: "generate_embedding", provider, model: embeddingModel.modelId as string, assetId });
    }
  }

  // Calculate averaged embedding
  const averagedEmbedding = averageEmbeddings(chunkEmbeddings.map(ce => ce.embedding));

  // Calculate total tokens
  const totalTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);

  return {
    assetId,
    chunks: chunkEmbeddings,
    averagedEmbedding,
    provider,
    model: embeddingModel.modelId,
    metadata: {
      totalChunks: chunks.length,
      totalTokens,
      chunkingStrategy: JSON.stringify(chunkingStrategy),
      embeddingDimensions: chunkEmbeddings[0].embedding.length,
      generatedAt: new Date().toISOString(),
    },
    usage: {
      metadata: {
        assetDurationSeconds,
      },
    },
  };
}

export async function generateEmbeddings(
  assetId: string,
  options: EmbeddingsOptions = {},
): Promise<EmbeddingsResult> {
  "use workflow";
  const collectedUsage: TokenUsage[] = [];
  try {
    return await generateEmbeddingsInternal(assetId, options, collectedUsage);
  } catch (error) {
    rethrowWithTokenUsage(error, collectedUsage);
  }
}

/**
 * @deprecated Use {@link generateEmbeddings} instead. This name will be removed in a future release.
 */
export async function generateVideoEmbeddings(
  assetId: string,
  options: EmbeddingsOptions = {},
): Promise<EmbeddingsResult> {
  "use workflow";
  console.warn("generateVideoEmbeddings is deprecated. Use generateEmbeddings instead.");
  const collectedUsage: TokenUsage[] = [];
  try {
    return await generateEmbeddingsInternal(assetId, options, collectedUsage);
  } catch (error) {
    rethrowWithTokenUsage(error, collectedUsage);
  }
}
