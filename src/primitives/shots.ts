import { getMuxClientFromEnv } from "../lib/client-factory.ts";
import { dependencyError, dependencyErrorFrom, requestIdOf } from "../lib/dependency-error.ts";
import { errorDetailFact, MUX_AI_ERROR_CODES, MUX_AI_ERROR_DEPENDENCIES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "../lib/mux-ai-error.ts";
import { muxVideoCallError } from "../lib/mux-video-errors.ts";
import type { WorkflowCredentialsInput } from "../types.ts";

import type { AssetShots } from "@mux/ts/resources/video/assets";

export interface Shot {
  /** Start time of the shot in seconds from the beginning of the asset. */
  startTime: number;
  /** Signed URL for a representative image of the shot. */
  imageUrl: string;
}

export interface PendingShotsResult {
  status: "pending";
  createdAt: string;
}

export interface ErroredShotsResult {
  status: "errored";
  createdAt: string;
  error: {
    type: string;
    messages: string[];
  };
}

export interface CompletedShotsResult {
  status: "completed";
  createdAt: string;
  shots: Shot[];
}

/** Mux declined to run shot detection, e.g. the asset has no video track. */
export interface SkippedShotsResult {
  status: "skipped";
  createdAt: string;
}

export interface DeletedShotsResult {
  status: "deleted";
  createdAt: string;
}

export type ShotsResult = PendingShotsResult | ErroredShotsResult | CompletedShotsResult | SkippedShotsResult | DeletedShotsResult;

export interface ShotRequestOptions {
  /** Optional workflow credentials */
  credentials?: WorkflowCredentialsInput;
}

export interface WaitForShotsOptions extends ShotRequestOptions {
  /** Polling interval in milliseconds (default: 2000, minimum enforced: 1000) */
  pollIntervalMs?: number;
  /** Maximum number of polling attempts (default: 60) */
  maxAttempts?: number;
  /** When true, request shot generation before polling (default: true) */
  createIfMissing?: boolean;
}

interface ShotsManifestResponse {
  shots: Array<{
    start_time: number;
    shot_preview_image_url?: string;
    /** @deprecated Replaced by shot_preview_image_url. Will be removed in a future manifest version. */
    image_url?: string;
  }>;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const MIN_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 60;
const SHOTS_ALREADY_REQUESTED_MESSAGE = "shots generation has already been requested";

function mapManifestShots(
  shots: ShotsManifestResponse["shots"],
  call: string,
): Shot[] {
  let usedDeprecatedField = false;

  const mapped = shots.map((shot, index) => {
    const { start_time: startTime } = shot;
    const imageUrl = shot.shot_preview_image_url ?? shot.image_url;

    if (shot.shot_preview_image_url === undefined && shot.image_url !== undefined) {
      usedDeprecatedField = true;
    }

    if (typeof startTime !== "number" || !Number.isFinite(startTime)) {
      throw shotsResponseError(`Invalid shot start_time in shots manifest at index ${index}`, call, { reason: "manifest_invalid", field: "start_time", index: String(index) });
    }

    if (typeof imageUrl !== "string" || imageUrl.length === 0) {
      throw shotsResponseError(`Invalid shot shot_preview_image_url in shots manifest at index ${index}`, call, { reason: "manifest_invalid", field: "shot_preview_image_url", index: String(index) });
    }

    return {
      startTime,
      imageUrl,
    };
  });

  if (usedDeprecatedField) {
    console.warn(
      "The 'image_url' field in the Mux shots manifest is deprecated and will be removed. Use 'shot_preview_image_url' instead.",
    );
  }

  return mapped;
}

/**
 * Mux answered a shots call, but with something the SDK can't use. Never the manifest URL,
 * which may be signed.
 */
function shotsResponseError(message: string, call: string, facts: Record<string, string>): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.DEPENDENCY_RESPONSE_FAILED,
    type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
    source: MUX_AI_ERROR_SOURCES.UPSTREAM,
    dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO,
    facts: { call, ...facts },
    // Step-retried, as the plain errors before it were: a status or manifest read while Mux
    // updates it (e.g. `completed` right after a request) can be fine on the next read.
    transient: true,
    retryable: true,
  });
}

/** Fetches the shots manifest Mux links to. Its URL may be signed, so it stays out of messages and facts. */
async function fetchShotsFromManifest(
  shotsManifestUrl: string,
): Promise<Shot[]> {
  const call = "fetch_shots_manifest";
  let response: Response;
  try {
    response = await fetch(shotsManifestUrl);
  } catch (error) {
    throw dependencyErrorFrom(error, "Failed to fetch the shots manifest from Mux", { dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, call });
  }

  if (!response.ok) {
    throw dependencyError(`Failed to fetch the shots manifest from Mux (HTTP ${response.status})`, {
      dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO,
      call,
      status: response.status,
      requestId: requestIdOf(response.headers),
    });
  }

  let manifest: ShotsManifestResponse;
  try {
    manifest = await response.json() as ShotsManifestResponse;
  } catch {
    throw shotsResponseError("Mux's shots manifest isn't valid JSON.", call, { reason: "manifest_invalid" });
  }

  if (!Array.isArray(manifest?.shots)) {
    throw shotsResponseError("Mux's shots manifest has no shots array.", call, { reason: "manifest_invalid" });
  }

  return mapManifestShots(manifest.shots, call);
}

async function transformShotsResponse(data: AssetShots, call: string): Promise<ShotsResult> {
  switch (data.status) {
    case "pending":
    case "skipped":
    case "deleted":
      return {
        status: data.status,
        createdAt: data.created_at,
      };
    case "errored":
      return {
        status: "errored",
        createdAt: data.created_at,
        error: {
          type: data.errors?.type ?? "unknown",
          messages: data.errors?.messages ?? [],
        },
      };
    case "completed":
      if (!data.shots_manifest_url) {
        throw shotsResponseError("Completed shots response is missing shots_manifest_url", call, { reason: "manifest_url_missing" });
      }
      return {
        status: "completed",
        createdAt: data.created_at,
        shots: await fetchShotsFromManifest(data.shots_manifest_url),
      };
    default:
      throw shotsResponseError(`Unsupported shots status '${data.status}'`, call, { reason: "unsupported_status", shotsStatus: errorDetailFact(String(data.status), 50) });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isShotsAlreadyRequestedError(error: unknown): boolean {
  const statusCode = (error as any)?.status ?? (error as any)?.statusCode;
  const body = (error as any)?.error;
  const messages: string[] | undefined = body?.error?.messages ?? body?.messages;
  const lowerCaseMessages = messages?.map(message => message.toLowerCase()) ?? [];
  const errorMessage = error instanceof Error ? error.message.toLowerCase() : "";

  return statusCode === 400 &&
    (lowerCaseMessages.some(message => message.includes(SHOTS_ALREADY_REQUESTED_MESSAGE)) ||
      errorMessage.includes(SHOTS_ALREADY_REQUESTED_MESSAGE));
}

/**
 * Starts generating shots for an asset.
 *
 * @param assetId - The Mux asset ID
 * @param options - Request options
 * @returns Pending shot generation state
 */
export async function requestShotsForAsset(
  assetId: string,
  options: ShotRequestOptions = {},
): Promise<PendingShotsResult> {
  "use step";
  const { credentials } = options;
  const muxClient = await getMuxClientFromEnv(credentials);
  const mux = await muxClient.createClient();
  let data: AssetShots;
  try {
    data = await mux.video.assets.generateShots(assetId, {});
  } catch (error) {
    throw muxVideoCallError("Failed to request shots from Mux", "request_shots", error, { assetId });
  }
  const result = await transformShotsResponse(data, "request_shots");

  if (result.status !== "pending") {
    throw shotsResponseError(
      `Expected pending status after requesting shots for asset '${assetId}', received '${result.status}'`,
      "request_shots",
      { reason: "unexpected_status", shotsStatus: result.status, assetId },
    );
  }

  return result;
}

/**
 * Gets the current shot generation status for an asset.
 *
 * @param assetId - The Mux asset ID
 * @param options - Request options
 * @returns Pending, errored, or completed shot result
 */
export async function getShotsForAsset(
  assetId: string,
  options: ShotRequestOptions = {},
): Promise<ShotsResult> {
  "use step";
  const { credentials } = options;
  const muxClient = await getMuxClientFromEnv(credentials);
  const mux = await muxClient.createClient();
  let data: AssetShots;
  try {
    data = await mux.video.assets.retrieveShots(assetId);
  } catch (error) {
    throw muxVideoCallError("Failed to fetch shots from Mux", "get_shots", error, { assetId });
  }

  return await transformShotsResponse(data, "get_shots");
}

/**
 * Requests shot generation if needed and polls until shots are completed.
 *
 * @param assetId - The Mux asset ID
 * @param options - Polling options
 * @returns Completed shot result
 */
export async function waitForShotsForAsset(
  assetId: string,
  options: WaitForShotsOptions = {},
): Promise<CompletedShotsResult> {
  "use step";
  const {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    createIfMissing = true,
    credentials,
  } = options;

  if (createIfMissing) {
    try {
      await requestShotsForAsset(assetId, { credentials });
    } catch (error) {
      // Mux's 400 for shots already requested is in the classified error's cause.
      if (!isShotsAlreadyRequestedError((error as { cause?: unknown }).cause ?? error)) {
        throw error;
      }
    }
  }

  const normalizedMaxAttempts = Math.max(1, maxAttempts);
  const normalizedPollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, pollIntervalMs);
  let lastStatus: ShotsResult["status"] | undefined;

  for (let attempt = 0; attempt < normalizedMaxAttempts; attempt++) {
    const result = await getShotsForAsset(assetId, { credentials });
    lastStatus = result.status;

    if (result.status === "completed") {
      return result;
    }

    if (result.status === "errored") {
      throw new MuxAiError(`Shot generation failed for asset ${assetId}.`, {
        code: MUX_AI_ERROR_CODES.SHOTS_GENERATION_FAILED,
        type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR,
        source: MUX_AI_ERROR_SOURCES.UPSTREAM,
        dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO,
        facts: { assetId },
      });
    }

    if (result.status === "skipped") {
      throw new MuxAiError(`Shot generation was skipped for asset ${assetId}; the asset may have no video track.`, {
        code: MUX_AI_ERROR_CODES.SHOTS_GENERATION_SKIPPED,
        type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
        source: MUX_AI_ERROR_SOURCES.ASSET,
        facts: { assetId },
      });
    }

    if (result.status === "deleted") {
      throw new MuxAiError(`Shots for asset ${assetId} have been deleted.`, {
        code: MUX_AI_ERROR_CODES.SHOTS_DELETED,
        type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
        source: MUX_AI_ERROR_SOURCES.ASSET,
        facts: { assetId },
      });
    }

    if (attempt < normalizedMaxAttempts - 1) {
      await sleep(normalizedPollIntervalMs);
    }
  }

  throw new MuxAiError(`Timed out waiting for shots for asset ${assetId}. Last status: ${lastStatus ?? "unknown"}.`, {
    code: MUX_AI_ERROR_CODES.SHOTS_GENERATION_TIMEOUT,
    type: MUX_AI_ERROR_TYPES.TIMEOUT_ERROR,
    source: MUX_AI_ERROR_SOURCES.UPSTREAM,
    dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO,
    facts: { assetId, attempts: normalizedMaxAttempts, pollIntervalMs: normalizedPollIntervalMs, lastStatus: lastStatus ?? "unknown" },
  });
}
