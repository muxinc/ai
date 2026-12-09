/**
 * Workflow Credentials Management
 *
 * This module provides a unified way to resolve credentials from multiple sources:
 * 1. A custom credentials provider (set via `setWorkflowCredentialsProvider`)
 * 2. Encrypted credentials passed directly to workflow functions
 * 3. Environment variables as fallback
 *
 * Credentials are merged in order of precedence: direct input > provider > environment.
 */
import env from "../env.ts";
import type { Env } from "../env.ts";
import type {
  WorkflowCredentials,
  WorkflowCredentialsInput,
  WorkflowMuxClient,
} from "../types.ts";

import { MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";
import { providerNotConfiguredError } from "./provider-config-errors.ts";
import type { SigningContext } from "./url-signing.ts";
import { decryptFromWorkflow, isEncryptedPayload, workflowSecretKeyInvalidError } from "./workflow-crypto.ts";

/**
 * A function that returns workflow credentials, either synchronously or asynchronously.
 * Used to inject credentials from external sources (e.g., a secrets manager).
 */
export type WorkflowCredentialsProvider =
  () => Promise<WorkflowCredentials | undefined> | WorkflowCredentials | undefined;

/** Module-level credentials provider, set via `setWorkflowCredentialsProvider` */
let workflowCredentialsProvider: WorkflowCredentialsProvider | undefined;

/**
 * Registers a custom credentials provider for the module.
 * The provider will be called whenever credentials need to be resolved.
 */
export function setWorkflowCredentialsProvider(provider?: WorkflowCredentialsProvider): void {
  workflowCredentialsProvider = provider;
}

/**
 * Detects whether code is running inside a Workflow Dev Kit runtime.
 * getWorkflowMetadata throws when invoked outside a workflow.
 */
async function isWorkflowRuntime(): Promise<boolean> {
  try {
    const workflowModule = await import("workflow");
    if (typeof workflowModule.getWorkflowMetadata !== "function") {
      return false;
    }
    workflowModule.getWorkflowMetadata();
    return true;
  } catch {
    return false;
  }
}

/**
 * Determines if we should enforce encrypted credentials.
 * This triggers in workflow runtimes or when the workflow secret key is set.
 */
async function shouldEnforceEncryptedCredentials(): Promise<boolean> {
  return Boolean(env.MUX_AI_WORKFLOW_SECRET_KEY) || await isWorkflowRuntime();
}

/**
 * Retrieves the workflow secret key from environment variables.
 * This key is used to decrypt encrypted credential payloads.
 */
function getWorkflowSecretKeyFromEnv(): string {
  const key = env.MUX_AI_WORKFLOW_SECRET_KEY;
  if (!key) {
    throw workflowSecretKeyInvalidError(
      "Workflow secret key is required. Set MUX_AI_WORKFLOW_SECRET_KEY environment variable.",
      { reason: "missing", setting: "MUX_AI_WORKFLOW_SECRET_KEY" },
    );
  }
  return key;
}

/**
 * Invokes the registered credentials provider (if any) and validates the result.
 */
async function resolveProviderCredentials(): Promise<WorkflowCredentials | undefined> {
  if (!workflowCredentialsProvider) {
    return undefined;
  }

  const provided = await workflowCredentialsProvider();
  if (!provided) {
    return undefined;
  }

  // The service registered the provider, so a bad result is its configuration, not the request.
  if (typeof provided !== "object") {
    throw new MuxAiError("Workflow credentials provider must return an object.", {
      code: MUX_AI_ERROR_CODES.WORKFLOW_CREDENTIALS_PROVIDER_INVALID,
      type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
      source: MUX_AI_ERROR_SOURCES.INTERNAL,
      facts: { returnedType: typeof provided },
    });
  }

  return provided;
}

/**
 * Resolves workflow credentials by merging from multiple sources.
 *
 * Resolution order (later sources override earlier):
 * 1. Credentials from the registered provider
 * 2. Decrypted credentials (if input is an encrypted payload)
 *    OR plain credentials object (if input is already decrypted)
 *
 * @param credentials - Optional credentials input
 * @returns Merged credentials object
 */
export async function resolveWorkflowCredentials(
  credentials?: WorkflowCredentialsInput,
): Promise<WorkflowCredentials> {
  // Start with provider credentials as the base
  const providerCredentials = await resolveProviderCredentials();
  const resolved: WorkflowCredentials = providerCredentials ? { ...providerCredentials } : {};

  if (!credentials) {
    return resolved;
  }

  // Handle encrypted payloads by decrypting them first.
  // Decryption raises its own classified errors: an unreadable payload or an unusable key.
  if (isEncryptedPayload(credentials)) {
    const decrypted = await decryptFromWorkflow<WorkflowCredentials>(
      credentials,
      getWorkflowSecretKeyFromEnv(),
    ).catch((error: unknown) => {
      // The key came from the environment: name the setting for every reason, as for a missing key.
      if (MuxAiError.is(error) && error.code === MUX_AI_ERROR_CODES.WORKFLOW_SECRET_KEY_INVALID) {
        throw workflowSecretKeyInvalidError(error.message, { ...error.facts, setting: "MUX_AI_WORKFLOW_SECRET_KEY" } as Parameters<typeof workflowSecretKeyInvalidError>[1]);
      }
      throw error;
    });
    return { ...resolved, ...decrypted };
  }

  if (await shouldEnforceEncryptedCredentials()) {
    throw new MuxAiError(
      "Plaintext workflow credentials are not allowed when using Workflow Dev Kit." +
      " Pass encrypted credentials (encryptForWorkflow) or resolve secrets via environment variables.",
      {
        code: MUX_AI_ERROR_CODES.WORKFLOW_CREDENTIALS_UNENCRYPTED,
        type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
        source: MUX_AI_ERROR_SOURCES.INTERNAL,
      },
    );
  }

  // Plain credentials object - merge directly.
  return { ...resolved, ...credentials };
}

/** No usable Mux API credentials. The service running the SDK supplies them, so it's `internal`. Names only, never values. */
function muxCredentialsMissingError(message: string, reason: "missing" | "incomplete", settings: string[]): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.MUX_CREDENTIALS_MISSING,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts: { reason, settings },
  });
}

interface DirectMuxCredentials {
  tokenId?: string;
  tokenSecret?: string;
  authorizationToken?: string;
  signingKey?: string;
  privateKey?: string;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveDirectMuxCredentials(record: Record<string, unknown> | undefined): DirectMuxCredentials | undefined {
  const tokenId = readString(record, "muxTokenId");
  const tokenSecret = readString(record, "muxTokenSecret");
  const authorizationToken = readString(record, "muxAuthorizationToken");
  const signingKey = readString(record, "muxSigningKey");
  const privateKey = readString(record, "muxPrivateKey");

  if (!tokenId && !tokenSecret && !authorizationToken && !signingKey && !privateKey) {
    return undefined;
  }

  if ((!tokenId || !tokenSecret) && !authorizationToken) {
    throw muxCredentialsMissingError(
      "Both muxTokenId and muxTokenSecret are required when passing direct Mux workflow credentials.",
      "incomplete",
      ["muxTokenId", "muxTokenSecret"],
    );
  }

  return {
    tokenId,
    tokenSecret,
    authorizationToken,
    signingKey,
    privateKey,
  };
}

function createWorkflowMuxClient(options: DirectMuxCredentials): WorkflowMuxClient {
  return {
    async createClient() {
      // Dynamic import to avoid pulling @mux/ts into workflow VM bundles.
      const { default: MuxClient } = await import("@mux/ts");
      return new MuxClient({
        tokenId: options.tokenId,
        tokenSecret: options.tokenSecret,
        authorizationToken: options.authorizationToken,
      });
    },
    getSigningKey() {
      return options.signingKey;
    },
    getPrivateKey() {
      return options.privateKey;
    },
  };
}

/**
 * Resolves a WorkflowMuxClient from workflow credentials or environment variables.
 *
 * Checks direct workflow credentials first (muxTokenId/muxTokenSecret),
 * then provider credentials, then falls back to MUX_TOKEN_ID / MUX_TOKEN_SECRET
 * (and optional MUX_SIGNING_KEY / MUX_PRIVATE_KEY) environment variables.
 *
 * @param credentials - Optional workflow credentials input
 * @returns A WorkflowMuxClient instance
 * @throws Error if Mux credentials are not available
 */
export async function resolveMuxClient(
  credentials?: WorkflowCredentialsInput,
): Promise<WorkflowMuxClient> {
  const resolved = await resolveWorkflowCredentials(credentials);
  const resolvedRecord = resolved as Record<string, unknown>;
  const resolvedMuxCredentials = resolveDirectMuxCredentials(resolvedRecord);
  if (resolvedMuxCredentials) {
    return createWorkflowMuxClient(resolvedMuxCredentials);
  }

  // Fall back to environment variables
  const muxTokenId = env.MUX_TOKEN_ID;
  const muxTokenSecret = env.MUX_TOKEN_SECRET;

  if (!muxTokenId || !muxTokenSecret) {
    throw muxCredentialsMissingError(
      "Mux credentials are required. Provide muxTokenId/muxTokenSecret via workflow credentials, or set MUX_TOKEN_ID and MUX_TOKEN_SECRET environment variables.",
      muxTokenId || muxTokenSecret ? "incomplete" : "missing",
      ["muxTokenId", "muxTokenSecret", "MUX_TOKEN_ID", "MUX_TOKEN_SECRET"],
    );
  }

  return createWorkflowMuxClient({
    tokenId: muxTokenId,
    tokenSecret: muxTokenSecret,
    signingKey: env.MUX_SIGNING_KEY,
    privateKey: env.MUX_PRIVATE_KEY,
  });
}

/** Supported AI/ML provider identifiers for API key resolution. */
export type ApiKeyProvider = "openai" | "baseten" | "anthropic" | "google" | "google-vision-api" | "hive" | "elevenlabs";

/** The workflow credential field and environment variable that hold each provider's API key. */
const PROVIDER_API_KEY_SETTINGS = {
  "openai": { credential: "openaiApiKey", envVar: "OPENAI_API_KEY" },
  "baseten": { credential: "basetenApiKey", envVar: "BASETEN_API_KEY" },
  "anthropic": { credential: "anthropicApiKey", envVar: "ANTHROPIC_API_KEY" },
  "google": { credential: "googleApiKey", envVar: "GOOGLE_GENERATIVE_AI_API_KEY" },
  "google-vision-api": { credential: "googleVisionApiKey", envVar: "GOOGLE_VISION_API_KEY" },
  "hive": { credential: "hiveApiKey", envVar: "HIVE_API_KEY" },
  "elevenlabs": { credential: "elevenLabsApiKey", envVar: "ELEVENLABS_API_KEY" },
  // `satisfies` keeps the env var names in sync with the Env schema.
} as const satisfies Record<ApiKeyProvider, { credential: keyof WorkflowCredentials; envVar: keyof Env }>;

/** A missing key is `provider_not_configured`. */
export function resolveProviderApiKeyFromCredentials(
  provider: ApiKeyProvider,
  resolved: WorkflowCredentials,
): string {
  const record = resolved as Record<string, unknown>;
  const { credential, envVar } = PROVIDER_API_KEY_SETTINGS[provider];
  const apiKey = readString(record, credential) ?? env[envVar];
  if (!apiKey) {
    throw providerNotConfiguredError(
      `${provider} API key is required. Provide ${provider} credentials via workflow credentials or set ${envVar} environment variable.`,
      { provider, reason: "api_key_missing", settings: [envVar, credential] },
    );
  }

  return apiKey;
}
/**
 * Resolves an API key for a specific AI/ML provider.
 *
 * Checks resolved workflow credentials first, then falls back to the
 * provider-specific environment variable.
 *
 * @param provider - The provider identifier (e.g., "openai", "anthropic")
 * @param credentials - Optional workflow credentials input
 * @returns The resolved API key string
 * @throws MuxAiError (`provider_not_configured`) if no API key is available for the specified provider
 */
export async function resolveProviderApiKey(
  provider: ApiKeyProvider,
  credentials?: WorkflowCredentialsInput,
): Promise<string> {
  const resolved = await resolveWorkflowCredentials(credentials);
  return resolveProviderApiKeyFromCredentials(provider, resolved);
}

/**
 * Resolves Mux URL signing context for generating signed playback URLs.
 *
 * Unlike other resolve functions, this returns undefined if signing keys
 * are not configured (signing is optional for public assets).
 *
 * @param credentials - Optional workflow credentials input
 * @returns SigningContext if keys are available, undefined otherwise
 */
export async function resolveMuxSigningContext(
  credentials?: WorkflowCredentialsInput,
): Promise<SigningContext | undefined> {
  const resolved = await resolveWorkflowCredentials(credentials);
  const resolvedRecord = resolved as Record<string, unknown>;

  // Try direct credentials first, then fall back to environment variables.
  const keyId = readString(resolvedRecord, "muxSigningKey") ?? env.MUX_SIGNING_KEY;
  const keySecret =
    readString(resolvedRecord, "muxPrivateKey") ?? env.MUX_PRIVATE_KEY;

  if (!keyId || !keySecret) {
    return undefined;
  }

  return { keyId, keySecret };
}
