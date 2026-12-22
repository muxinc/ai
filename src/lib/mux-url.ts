import env from "../env.ts";
import type { WorkflowCredentialsInput } from "../types.ts";

import { MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";
import { resolveWorkflowCredentials } from "./workflow-credentials.ts";

export type MuxPlaybackService = "image" | "stream";

const DEFAULT_MUX_DOMAIN = "mux.com";

type LegacyOverrideEnvVarName = "MUX_IMAGE_URL_OVERRIDE" | "MUX_STREAM_URL_OVERRIDE";

/** Where a playback domain came from: a workflow credential, an environment variable, or a direct argument. */
type CustomDomainSetting = LegacyOverrideEnvVarName | "muxCustomDomain" | "MUX_CUSTOM_DOMAIN" | "customDomain";

/** The service running the SDK configured the domain, so it's `internal`. Its value stays out of facts. */
function customDomainInvalidError(message: string, setting: CustomDomainSetting, cause?: unknown): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.CUSTOM_DOMAIN_INVALID,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts: { setting },
    cause,
  });
}

function normalizeOrigin(value: string, envVarName: LegacyOverrideEnvVarName): string {
  const trimmed = value.trim();
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;

  const exampleHostname = envVarName === "MUX_IMAGE_URL_OVERRIDE" ?
    "image.example.mux.com" :
    "stream.example.mux.com";

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw customDomainInvalidError(
      `Invalid ${envVarName}. Provide a hostname (e.g. "${exampleHostname}") ` +
      `or a URL origin (e.g. "https://${exampleHostname}").`,
      envVarName,
      error,
    );
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    throw customDomainInvalidError(
      `Invalid ${envVarName}. Only a hostname/origin is allowed ` +
      `(no credentials, query params, hash fragments, or path).`,
      envVarName,
    );
  }

  return parsed.origin;
}

function buildPlaybackOrigin(service: MuxPlaybackService | "artifacts", customDomain: string, source: CustomDomainSetting): string {
  const invalidDomainError = customDomainInvalidError(
    `Invalid ${source}. Provide a bare hostname (e.g. "media.example.com") ` +
    `with no scheme, port, credentials, query params, hash fragments, or path.`,
    source,
  );

  const trimmed = customDomain.trim();
  if (!trimmed) {
    throw invalidDomainError;
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${service}.${trimmed}`);
  } catch {
    throw invalidDomainError;
  }

  if (
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  ) {
    throw invalidDomainError;
  }

  return parsed.origin;
}

/**
 * Builds the playback origin for a Mux domain, matching Mux Player's `customDomain`
 * expansion (e.g. "media.example.com" becomes "https://image.media.example.com").
 */
export function getMuxPlaybackOrigin(
  service: MuxPlaybackService,
  customDomain: string = DEFAULT_MUX_DOMAIN,
): string {
  return buildPlaybackOrigin(service, customDomain, "customDomain");
}

async function resolveMuxPlaybackOrigin(
  service: MuxPlaybackService,
  credentials?: WorkflowCredentialsInput,
): Promise<string> {
  "use step";
  const { muxCustomDomain } = await resolveWorkflowCredentials(credentials);
  return playbackOrigin(service, muxCustomDomain);
}

function playbackOrigin(service: MuxPlaybackService, muxCustomDomain: string | undefined): string {
  if (muxCustomDomain) {
    return buildPlaybackOrigin(service, muxCustomDomain, "muxCustomDomain");
  }

  const legacyOverrideEnvVarName: LegacyOverrideEnvVarName = service === "image" ?
    "MUX_IMAGE_URL_OVERRIDE" :
    "MUX_STREAM_URL_OVERRIDE";
  const legacyOverride = env[legacyOverrideEnvVarName];
  if (legacyOverride) {
    return normalizeOrigin(legacyOverride, legacyOverrideEnvVarName);
  }

  if (env.MUX_CUSTOM_DOMAIN) {
    return buildPlaybackOrigin(service, env.MUX_CUSTOM_DOMAIN, "MUX_CUSTOM_DOMAIN");
  }

  return buildPlaybackOrigin(service, DEFAULT_MUX_DOMAIN, "customDomain");
}

export async function getMuxImageOrigin(credentials?: WorkflowCredentialsInput): Promise<string> {
  return resolveMuxPlaybackOrigin("image", credentials);
}

export async function getMuxStreamOrigin(credentials?: WorkflowCredentialsInput): Promise<string> {
  return resolveMuxPlaybackOrigin("stream", credentials);
}

/**
 * The origins Mux serves an asset's media from for these credentials: image and stream delivery,
 * and with a custom domain (such as staging's) its shot previews' `artifacts.` host.
 */
export async function getMuxMediaOrigins(credentials?: WorkflowCredentialsInput): Promise<string[]> {
  "use step";
  const { muxCustomDomain } = await resolveWorkflowCredentials(credentials);
  const origins = [playbackOrigin("image", muxCustomDomain), playbackOrigin("stream", muxCustomDomain)];
  const customDomain = muxCustomDomain || env.MUX_CUSTOM_DOMAIN;
  if (customDomain) {
    try {
      origins.push(buildPlaybackOrigin("artifacts", customDomain, "customDomain"));
    } catch {
      // Only legacy overrides can leave an invalid domain unused; their origins still count.
    }
  }
  return origins;
}

export async function getMuxImageBaseUrl(
  playbackId: string,
  assetType: "storyboard" | "thumbnail",
  credentials?: WorkflowCredentialsInput,
): Promise<string> {
  const origin = await getMuxImageOrigin(credentials);
  return `${origin}/${playbackId}/${assetType}.png`;
}

export async function getMuxStoryboardBaseUrl(
  playbackId: string,
  credentials?: WorkflowCredentialsInput,
): Promise<string> {
  return getMuxImageBaseUrl(playbackId, "storyboard", credentials);
}

export async function getMuxThumbnailBaseUrl(
  playbackId: string,
  credentials?: WorkflowCredentialsInput,
): Promise<string> {
  return getMuxImageBaseUrl(playbackId, "thumbnail", credentials);
}
