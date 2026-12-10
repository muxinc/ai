import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from "@workflow/serde";

import type { TokenUsage } from "../types.ts";

import { classifiedErrorOf, isClassifiedError, throwIfWorkflowControlFlow } from "./error-guards.ts";
import { detectLeakReason } from "./output-safety.ts";
import { getErrorTokenUsage } from "./token-usage.ts";

/**
 * Public error categories for job outcomes. One list for the SDK and its consumers,
 * which may extend it with their own types (e.g. request-time HTTP errors). Treat
 * `type` as an open string, so adding a value is not a breaking change.
 */
export const MUX_AI_ERROR_TYPES = {
  /** The request, the asset or the account can't be used as it is. */
  VALIDATION_ERROR: "validation_error",
  /** The work was attempted and failed. */
  PROCESSING_ERROR: "processing_error",
  /** The work didn't finish in time. */
  TIMEOUT_ERROR: "timeout_error",
  /** Content was refused by a content policy. */
  CONTENT_POLICY_ERROR: "content_policy_error",
  /** A service is rate limiting or over capacity. */
  CAPACITY_ERROR: "capacity_error",
  /** A fault in this code or its configuration. */
  SERVER_ERROR: "server_error",
} as const;
export type MuxAiErrorType = typeof MUX_AI_ERROR_TYPES[keyof typeof MUX_AI_ERROR_TYPES];
export const MUX_AI_ERROR_TYPE_VALUES: readonly MuxAiErrorType[] = Object.values(MUX_AI_ERROR_TYPES);

/** Whose problem a failure is, judged from the SDK caller's side. A consumer may re-attribute it. */
export const MUX_AI_ERROR_SOURCES = {
  /** The caller's input, e.g. a scope past the end of the asset. */
  REQUEST: "request",
  /** The Mux asset's state, e.g. no caption track in the requested language. */
  ASSET: "asset",
  /** The Mux account or environment, e.g. missing permissions. */
  ACCOUNT: "account",
  /** A remote service failed, e.g. the dubbing provider reported a failed dub. */
  UPSTREAM: "upstream",
  /** This code, or the configuration of the service running it, e.g. missing signing keys. */
  INTERNAL: "internal",
} as const;
export type MuxAiErrorSource = typeof MUX_AI_ERROR_SOURCES[keyof typeof MUX_AI_ERROR_SOURCES];
export const MUX_AI_ERROR_SOURCE_VALUES: readonly MuxAiErrorSource[] = Object.values(MUX_AI_ERROR_SOURCES);

/** A remote service reached over the network. Libraries in this process are not dependencies. */
export const MUX_AI_ERROR_DEPENDENCIES = {
  /** Mux Video: the API, stream and image delivery, and its static renditions and tracks. */
  MUX_VIDEO: "mux_video",
  /** Mux Data: its API, e.g. engagement data (heatmaps and hotspots). */
  MUX_DATA: "mux_data",
  /** A model or AI service provider, e.g. a language model API or the dubbing provider. */
  AI_PROVIDER: "ai_provider",
  /** Object storage the SDK writes to or reads from, e.g. an S3-compatible bucket. */
  STORAGE: "storage",
} as const;
export type MuxAiErrorDependency = typeof MUX_AI_ERROR_DEPENDENCIES[keyof typeof MUX_AI_ERROR_DEPENDENCIES];
export const MUX_AI_ERROR_DEPENDENCY_VALUES: readonly MuxAiErrorDependency[] = Object.values(MUX_AI_ERROR_DEPENDENCIES);

export type MuxAiErrorFactValue = string | number | boolean | null | MuxAiErrorFactValue[] | { [key: string]: MuxAiErrorFactValue };

/**
 * Details of one occurrence, JSON-safe so they survive step boundaries. Internal by
 * default: a consumer chooses what, if anything, to show. Dependency errors always
 * carry `call` (the outside call's snake_case name), plus `status` and `requestId`
 * when there was a response. A failure blamed on an input the caller passed carries
 * `inputs`: the input names involved (e.g. `credentials`), so a caller that set that
 * input itself, rather than passing on its end user's, can re-attribute the failure.
 */
export type MuxAiErrorFacts = Readonly<Record<string, MuxAiErrorFactValue>>;

/**
 * What a code implies, in any catalog built on {@link ClassifiedError}: its type,
 * source and dependency, and retry overrides that hold for every occurrence.
 */
/**
 * A failure's source and the remote service involved, if any. An `upstream` failure is a
 * remote service's, so it always names the dependency; any other source names one when a
 * remote call was involved (e.g. Mux's 404 for the caller's asset).
 */
export type SourceAndDependency<TDependency extends string = string> =
  { source: typeof MUX_AI_ERROR_SOURCES.UPSTREAM; dependency: TDependency } |
  { source: Exclude<MuxAiErrorSource, typeof MUX_AI_ERROR_SOURCES.UPSTREAM>; dependency?: TDependency };

export type ErrorCatalogEntry<TType extends string = string, TDependency extends string = string> = {
  type: TType;
  /** Overrides the default from {@link defaultRetryable} for every error with this code. */
  retryable?: boolean;
  /** Overrides the default from {@link defaultTransient} for every error with this code. */
  transient?: boolean;
} & (
  | SourceAndDependency<TDependency> |
  /**
   * A condition any remote service can report (e.g. a provider's rate limit): the code
   * implies the type and source, and the site raising it names the dependency.
   */
  { source: MuxAiErrorSource; dependency?: never; siteDependency: true }
);

/**
 * Codes for conditions precise enough to name. A code implies its type, source and
 * dependency (see {@link MUX_AI_ERROR_CATALOG}), so a site raising it can't contradict
 * them. Codes name the condition, never the vendor.
 */
export const MUX_AI_ERROR_CODES = {
  /** The requested time range is invalid, or has nothing to work with. Facts: `reason` (`invalid_start_time`, `invalid_end_time`, `exceeds_duration`, `empty_range`, `no_video`, `no_transcript`, `no_scenes`, `too_short`: the part of the asset in the range is too short to sample or measure) and the bounds involved (`videoEndTime` for `no_video`). */
  INVALID_SCOPE: "invalid_scope",
  /** Existing tracks block writing the output track under the chosen replacement policy. Facts: `reason` (`policy_fail`, `not_generated`, `name_collision`, `primary_audio`), `conflictingTracks` and the target track, plus `sourceRestored` and `restoredTrackId` when a source track was deleted first. */
  TRACK_REPLACEMENT_BLOCKED: "track_replacement_blocked",
  /** An option's value can't be used. Facts: `parameter` (the caller's option name), `reason` (`too_many`, `empty`, `too_long`, `disallowed_characters`, `not_normalized`, `multiline`, `required_with`, `conflicts_with`, `not_allowed`, `one_of_required`, `audio_only`, `not_positive`, `invalid_format`, `duplicate`) and the values the reason names: `count` and `max`, `index` (0-based entry), `length` and `maxLength`, `characters`, `with` and `withValue` (the other option), `allowed` and `value`, `parameters` (the options to choose from), `format` (what the value must look like; for a keyed entry's key, the rejected key is the internal fact `key`, never shown publicly). `duplicate` is a list of keyed entries that repeats a key (`value`). */
  INVALID_PARAMETER: "invalid_parameter",
  /** A numeric option is outside its allowed range. Facts: `parameter` (the caller's option name), `value`, `min`, `max`, `integer` when it must be a whole number, and `unit` when the bounds have one. The public wording names the bound that was crossed. */
  PARAMETER_OUT_OF_RANGE: "parameter_out_of_range",
  /** No ready caption track matches the requested track or language. Facts: `trackId` or `languageCode`, and what is available. */
  CAPTION_TRACK_NOT_FOUND: "caption_track_not_found",
  /** The caption track has no language, so its source language can't be determined. Facts: `trackId`. */
  CAPTION_TRACK_LANGUAGE_MISSING: "caption_track_language_missing",
  /** The asset has no public or signed playback ID (DRM-only assets included). */
  PLAYBACK_ID_NOT_FOUND: "playback_id_not_found",
  /** Mux has no asset with the requested ID in this environment. Facts: `assetId`. */
  ASSET_NOT_FOUND: "asset_not_found",
  /** The transcript has no usable content. */
  TRANSCRIPT_EMPTY: "transcript_empty",
  /** The asset has no valid duration, so work that depends on it can't run. Facts: `assetId`. */
  ASSET_DURATION_UNAVAILABLE: "asset_duration_unavailable",
  /** Mux won't add an audio track to this asset. Facts: `reason` (`clip`, `live_stream`, `audio_only`). */
  AUDIO_TRACK_UNSUPPORTED: "audio_track_unsupported",
  /** The asset's existing static rendition can't be used as a source. Facts: `reason` (`unusable`, `too_large`) and the rendition's details. */
  STATIC_RENDITION_UNSUPPORTED: "static_rendition_unsupported",
  /** Signed playback needs signing keys the service running the SDK didn't provide. */
  SIGNING_CREDENTIALS_MISSING: "signing_credentials_missing",
  /** The workflow secret key can't be used: missing, not base64, or not 32 bytes. Facts: `reason` (`missing`, `not_base64`, `empty`, `wrong_length`), `length` for `wrong_length`, and `setting` (`MUX_AI_WORKFLOW_SECRET_KEY`) when the SDK read it from the environment; never the key. */
  WORKFLOW_SECRET_KEY_INVALID: "workflow_secret_key_invalid",
  /** An encrypted workflow payload (e.g. credentials from `encryptForWorkflow`) can't be read. Facts: `reason` (`malformed`, `unsupported_version`, `unsupported_algorithm`, `decrypt_failed` for a different key or a tampered payload, `not_json`), and for `malformed` the `field` (`iv`, `tag`, `ciphertext`) and `problem` (`missing`, `not_base64`, `empty`, `wrong_length`); never the payload. */
  ENCRYPTED_PAYLOAD_UNREADABLE: "encrypted_payload_unreadable",
  /** Plaintext workflow credentials were passed where they must be encrypted: in a workflow runtime, or with a workflow secret key set. */
  WORKFLOW_CREDENTIALS_UNENCRYPTED: "workflow_credentials_unencrypted",
  /** The workflow credentials provider the service registered (`setWorkflowCredentialsProvider`) returned something other than an object. Facts: `returnedType`. */
  WORKFLOW_CREDENTIALS_PROVIDER_INVALID: "workflow_credentials_provider_invalid",
  /** No usable Mux API credentials: none in the workflow credentials or the environment, or a token ID without its secret (or the reverse). Facts: `reason` (`missing`, `incomplete`), `settings` (names only, never values). */
  MUX_CREDENTIALS_MISSING: "mux_credentials_missing",
  /** The Mux playback domain the service running the SDK configured can't be used: not a bare hostname (or, for the older `MUX_IMAGE_URL_OVERRIDE` / `MUX_STREAM_URL_OVERRIDE`, not a bare origin). Facts: `setting` (`muxCustomDomain`, `MUX_CUSTOM_DOMAIN`, `MUX_IMAGE_URL_OVERRIDE`, `MUX_STREAM_URL_OVERRIDE`, or `customDomain` for a domain passed in directly); never its value. */
  CUSTOM_DOMAIN_INVALID: "custom_domain_invalid",
  /** Storage is needed but the service running the SDK didn't configure it, or configured an S3 endpoint the SDK won't use. Facts: `missing` (the settings not set; names only), or `reason` (`endpoint_invalid`, `endpoint_insecure`, `endpoint_not_allowed`) and `settings` (the settings to fix; names only, never values). */
  STORAGE_NOT_CONFIGURED: "storage_not_configured",
  /** The model provider the request uses isn't configured by the service running the SDK: no API key, no default model, or no usable endpoint URL. Facts: `provider`, `reason` (`api_key_missing`, `model_missing`, `base_url_missing`, `base_url_unsupported`), `settings` (the environment variables and workflow credential fields that configure it; names only, never values). */
  PROVIDER_NOT_CONFIGURED: "provider_not_configured",
  /** The requested model provider or model can't be used: the provider isn't one the SDK supports, or the model has been retired. Facts: `reason` (`provider_unsupported`, `model_retired`), `provider`, `model` for `model_retired`, `replacementModel` when there is one, and `inputs` (`provider` or `model`). */
  MODEL_UNSUPPORTED: "model_unsupported",
  /** A track write failed, but the opted-in result carried no classified error: a bug in the SDK's track-write path. Facts: `reason`, the raw failure's message. */
  TRACK_WRITE_UNCLASSIFIED: "track_write_unclassified",
  /** A workflow failed with an error nothing classified: a failure the SDK's own code didn't anticipate. Facts: the workflow's facts for the failed operation (`call`, the ids it worked on). */
  WORKFLOW_FAILURE_UNCLASSIFIED: "workflow_failure_unclassified",
  /** A model call failed in a way no model-call rule recognizes: not a provider answer, unusable output or a fetch of an image in the prompt. Facts: `call`, `provider`, `model`. */
  MODEL_CALL_UNCLASSIFIED: "model_call_unclassified",
  /** A Workflow DevKit step used up its attempts and Workflow DevKit attached no cause: its attempts were stopped from outside (e.g. by the function's time limit), or an earlier attempt's error couldn't be read back. Facts: `step`, `retries`. */
  STEP_ATTEMPTS_EXHAUSTED: "step_attempts_exhausted",
  /** A classified error that crossed a step boundary couldn't be read back at all (a defensive fallback: malformed records are read with fallbacks instead). */
  ERROR_RECORD_UNREADABLE: "error_record_unreadable",
  /** The JavaScript runtime lacks an API the SDK needs. Facts: `missing` (`btoa`, `web_crypto`). */
  RUNTIME_UNSUPPORTED: "runtime_unsupported",
  /** An evaluation setting can't be used. Facts: `setting`, `reason` (`invalid_format`, `provider_unsupported`, `model_unsupported`), `provider` for `model_unsupported`. */
  EVAL_CONFIG_INVALID: "eval_config_invalid",
  /** The SDK has no pricing for a model it reports costs for. Facts: `model`. */
  MODEL_PRICING_MISSING: "model_pricing_missing",
  /** Code the SDK's own invariants make unreachable was reached. Facts: `what`, and the unexpected `value` when there is one. */
  UNREACHABLE_STATE: "unreachable_state",
  /** Mux answered a track create without a track id. The track may exist, so it isn't step-retried. Facts: `call`, `assetId`. */
  TRACK_ID_MISSING: "track_id_missing",
  /** Mux answered an image download with something other than a non-empty image. Facts: `call`, `reason` (`not_image`, `empty`), `contentType`. */
  IMAGE_RESPONSE_INVALID: "image_response_invalid",
  /** The asset's ready caption track has no id, so its transcript can't be fetched. Facts: `assetId`, `languageCode`. */
  CAPTION_TRACK_ID_MISSING: "caption_track_id_missing",
  /** The asset snapshot the service running the SDK passed in is for a different asset than the one requested. Facts: `assetId`, `snapshotAssetId`. */
  ASSET_SNAPSHOT_MISMATCH: "asset_snapshot_mismatch",
  /** Mux answered an asset fetch with a different asset than the one requested. Facts: `assetId`, `returnedAssetId`. */
  ASSET_ID_MISMATCH: "asset_id_mismatch",
  /** Translation needed to split a chunk of fewer than two cues: a bug in the SDK's chunking. Facts: `chunkId`, `cueCount`. */
  TRANSLATION_CHUNK_UNSPLITTABLE: "translation_chunk_unsplittable",
  /** The model provider refused the content. Facts: `reason` and `category`. `reason` `PROMPT_FLAGGED` is OpenAI's intermittent up-front prompt flag: step-retried, unlike every other reason. */
  CONTENT_POLICY_BLOCKED: "content_policy_blocked",
  /** The model returned no output, or a required field was empty. Facts: `call`, `provider`, `model`, and `assetId` when there is one. */
  MODEL_OUTPUT_MISSING: "model_output_missing",
  /** The model's output breaks the expected shape or constraints (counts, allowed values, limits). Facts: `call`, `provider`, `model`, and `assetId` when there is one. */
  MODEL_OUTPUT_INVALID: "model_output_invalid",
  /** The model's output was withheld by the SDK's output safety filter (a suspected prompt leak). */
  MODEL_OUTPUT_SUPPRESSED: "model_output_suppressed",
  /** The model stopped early for a reason other than the length limit. */
  MODEL_OUTPUT_INCOMPLETE: "model_output_incomplete",
  /** The model hit the output length limit. */
  MODEL_OUTPUT_TRUNCATED: "model_output_truncated",
  /** Mux reported the static rendition a workflow needs as errored. */
  STATIC_RENDITION_FAILED: "static_rendition_failed",
  /** The dubbing provider doesn't support the requested language. Facts: `language` and `which` (`target` or `source`). */
  DUBBING_LANGUAGE_UNSUPPORTED: "dubbing_language_unsupported",
  /** The dubbing provider ran the dub and reported it failed. Facts: `providerError`, the provider's display text, when it gave one. */
  DUBBING_FAILED: "dubbing_failed",
  /** The dubbing provider didn't finish the dub within the polling budget. Facts: `dubbingId`, `timeoutSeconds`, `lastStatus`. */
  DUBBING_TIMEOUT: "dubbing_timeout",
  /** The asset has no audio track, so there is no audio to work with. Facts: `assetId`. */
  AUDIO_TRACK_MISSING: "audio_track_missing",
  /** Writing an audio track would replace the asset's primary audio track, which can't be replaced. Facts: `languageCode`, `conflictingTracks`. */
  PRIMARY_AUDIO_TRACK_CONFLICT: "primary_audio_track_conflict",
  /** The asset's static rendition settings changed while waiting for its rendition. A new job uses the new settings. Facts: `assetId`. */
  STATIC_RENDITION_CHANGED: "static_rendition_changed",
  /** Mux didn't finish the static rendition within the polling budget. Facts: `assetId`, `attempts`, `pollIntervalMs`, `lastStatus`. */
  STATIC_RENDITION_TIMEOUT: "static_rendition_timeout",
  /** Mux reported the asset's shot detection as `errored`. Facts: `assetId`. */
  SHOTS_GENERATION_FAILED: "shots_generation_failed",
  /** Mux skipped shot detection for the asset, e.g. because it has no video track. Facts: `assetId`. */
  SHOTS_GENERATION_SKIPPED: "shots_generation_skipped",
  /** The asset's shots were deleted, so there are none to use. Facts: `assetId`. */
  SHOTS_DELETED: "shots_deleted",
  /** Mux didn't finish shot detection within the polling budget. Facts: `assetId`, `attempts`, `pollIntervalMs`, `lastStatus`. */
  SHOTS_GENERATION_TIMEOUT: "shots_generation_timeout",
  /**
   * The provider says the account the service running the SDK uses is out of credits or
   * quota, or hit a spend or usage limit. Retrying won't help until someone changes the
   * account. The site names the dependency. Facts: `call`, `status`, and `providerCode`
   * when the provider gave one.
   */
  PROVIDER_QUOTA_EXHAUSTED: "provider_quota_exhausted",
  /** The provider rejected the key the service running the SDK uses, or the key lacks permission for this model or feature. The site names the dependency. Facts: `call`, `status`, and `providerCode` when the provider gave one. */
  PROVIDER_CREDENTIALS_REJECTED: "provider_credentials_rejected",
  /** The provider says requests are over its rate or concurrency limit. The site names the dependency. Facts: `call`, `status`, and `providerCode` when the provider gave one. */
  PROVIDER_RATE_LIMITED: "provider_rate_limited",
  /** The provider says it's overloaded or down for maintenance. The site names the dependency. Facts: `call`, `status`, and `providerCode` when the provider gave one. */
  PROVIDER_UNAVAILABLE: "provider_unavailable",
  /** The provider can't process the asset's audio. The site names the dependency. Facts: `call`, `status`, `providerCode`, `reason` (`corrupt`, `unsupported_format`, `too_long`, `too_short`). */
  AUDIO_UNPROCESSABLE: "audio_unprocessable",
  /** The provider says it can't process an image taken from the asset (invalid or unreadable). The site names the dependency. Facts: `call`, `providerCode`. */
  IMAGE_UNPROCESSABLE: "image_unprocessable",
  /** Mux rejected the caller's access token (401), or the token lacks permission for this call (403), e.g. Mux Data access. Facts: `call`, `status`, `inputs` (`credentials`). */
  ACCOUNT_CREDENTIALS_REJECTED: "account_credentials_rejected",
  /** Mux answered 404 for something belonging to the asset (a track, a rendition, an image, its engagement data): gone, or not ready yet. A missing asset itself is `asset_not_found`. Facts: `call`, `status`. */
  ASSET_RESOURCE_NOT_FOUND: "asset_resource_not_found",
  /** Mux denied delivery of the asset's media (a transcript, a caption file, an image), e.g. a signing key or playback restriction in the Mux account rejected the request. Facts: `call`, `status`. */
  PLAYBACK_ACCESS_DENIED: "playback_access_denied",
  // Fallback codes (see MUX_AI_DEPENDENCY_STATUS_CODES): what a remote call's failure looked
  // like, when no per-dependency rule recognized it. The site names the dependency.
  /** No response arrived, and the call didn't time out (e.g. a connection failure). Facts: `call`. */
  DEPENDENCY_NO_RESPONSE: "dependency_no_response",
  /** The call timed out, or the dependency answered 408. Facts: `call`, `status`. */
  DEPENDENCY_TIMEOUT: "dependency_timeout",
  /** The dependency answered 429. Facts: `call`, `status`. */
  DEPENDENCY_RATE_LIMITED: "dependency_rate_limited",
  /** The dependency answered 425. Facts: `call`, `status`. */
  DEPENDENCY_TOO_EARLY: "dependency_too_early",
  /** The dependency answered with a 5xx status. Facts: `call`, `status`. */
  DEPENDENCY_SERVER_ERROR: "dependency_server_error",
  /** The dependency answered 401 or 403 to a request made with the service's own credentials. Facts: `call`, `status`. */
  DEPENDENCY_AUTH_REJECTED: "dependency_auth_rejected",
  /** The dependency answered 404 to a request the SDK built. Facts: `call`, `status`. */
  DEPENDENCY_NOT_FOUND: "dependency_not_found",
  /** The dependency answered with another 4xx status. Facts: `call`, `status`. */
  DEPENDENCY_REQUEST_REJECTED: "dependency_request_rejected",
  /** The dependency answered with a status that isn't an error (1xx-3xx) where a result was expected. Facts: `call`, `status`. */
  DEPENDENCY_OTHER_STATUS: "dependency_other_status",
  /** The dependency answered without a failing status, but with an error of its own or a response that can't be used. Facts: `call`, `providerCode` when it gave one. */
  DEPENDENCY_RESPONSE_FAILED: "dependency_response_failed",
} as const;
export type MuxAiErrorCode = typeof MUX_AI_ERROR_CODES[keyof typeof MUX_AI_ERROR_CODES];
export const MUX_AI_ERROR_CODE_VALUES: readonly MuxAiErrorCode[] = Object.values(MUX_AI_ERROR_CODES);

/** The classification and retry policy each code implies. */
export const MUX_AI_ERROR_CATALOG = {
  // The caller's input.
  [MUX_AI_ERROR_CODES.INVALID_SCOPE]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST },
  [MUX_AI_ERROR_CODES.TRACK_REPLACEMENT_BLOCKED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST },
  [MUX_AI_ERROR_CODES.INVALID_PARAMETER]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST },
  [MUX_AI_ERROR_CODES.PARAMETER_OUT_OF_RANGE]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST },
  [MUX_AI_ERROR_CODES.ASSET_NOT_FOUND]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO },
  // `provider` and `model` are options passed with each request; a caller that sets them
  // itself re-attributes the failure through the `inputs` fact.
  [MUX_AI_ERROR_CODES.MODEL_UNSUPPORTED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST },
  // The asset's state.
  [MUX_AI_ERROR_CODES.CAPTION_TRACK_NOT_FOUND]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.PLAYBACK_ID_NOT_FOUND]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.ASSET_DURATION_UNAVAILABLE]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.TRANSCRIPT_EMPTY]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.AUDIO_TRACK_UNSUPPORTED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_UNSUPPORTED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  // The configuration of the service running the SDK.
  [MUX_AI_ERROR_CODES.SIGNING_CREDENTIALS_MISSING]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.WORKFLOW_SECRET_KEY_INVALID]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.ENCRYPTED_PAYLOAD_UNREADABLE]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.WORKFLOW_CREDENTIALS_UNENCRYPTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.WORKFLOW_CREDENTIALS_PROVIDER_INVALID]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.MUX_CREDENTIALS_MISSING]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.CUSTOM_DOMAIN_INVALID]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.STORAGE_NOT_CONFIGURED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.PROVIDER_NOT_CONFIGURED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.ASSET_SNAPSHOT_MISMATCH]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  // The SDK's own bug: never expected.
  [MUX_AI_ERROR_CODES.TRACK_WRITE_UNCLASSIFIED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.WORKFLOW_FAILURE_UNCLASSIFIED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.MODEL_CALL_UNCLASSIFIED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.STEP_ATTEMPTS_EXHAUSTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.ERROR_RECORD_UNREADABLE]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.RUNTIME_UNSUPPORTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.EVAL_CONFIG_INVALID]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.MODEL_PRICING_MISSING]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.UNREACHABLE_STATE]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.TRANSLATION_CHUNK_UNSPLITTABLE]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL },
  [MUX_AI_ERROR_CODES.CAPTION_TRACK_LANGUAGE_MISSING]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  // The track may exist, so a step retry could duplicate it; the job stays retryable.
  [MUX_AI_ERROR_CODES.TRACK_ID_MISSING]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO },
  [MUX_AI_ERROR_CODES.CAPTION_TRACK_ID_MISSING]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO },
  // Transient (so retryable): the download doesn't retry a reply that isn't a non-empty image
  // itself, so the step runner does, as it did before classification.
  [MUX_AI_ERROR_CODES.IMAGE_RESPONSE_INVALID]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.ASSET_ID_MISMATCH]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO },
  // Model calls.
  [MUX_AI_ERROR_CODES.CONTENT_POLICY_BLOCKED]: { type: MUX_AI_ERROR_TYPES.CONTENT_POLICY_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER },
  // The model-output policies below keep what these failures did before classification
  // (fatal, not resubmittable); sites that differed keep their old values explicitly.
  // Whether they should be retried is an open follow-up, not decided here.
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: false },
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_INVALID]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: false },
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_SUPPRESSED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: false },
  // Not transient: a step retry would repeat a full generation. Retryable: the job can be resubmitted.
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_INCOMPLETE]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: true },
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_TRUNCATED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER },
  // Mux Video.
  // Reported by Mux: a step retry would find the same errored rendition, and resubmitting the same asset errors again.
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_FAILED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, transient: false, retryable: false },
  // Audio dubbing.
  [MUX_AI_ERROR_CODES.DUBBING_LANGUAGE_UNSUPPORTED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.REQUEST, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER },
  // Reported by the dubbing provider: a step retry would find the same failed dub.
  // Retryable by default; each failure sets it from the provider's report.
  [MUX_AI_ERROR_CODES.DUBBING_FAILED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: true },
  // Polling timeouts: not transient, since the whole polling budget was already spent,
  // but retryable, since a later attempt may finish in time.
  [MUX_AI_ERROR_CODES.DUBBING_TIMEOUT]: { type: MUX_AI_ERROR_TYPES.TIMEOUT_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.AI_PROVIDER, transient: false, retryable: true },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_TIMEOUT]: { type: MUX_AI_ERROR_TYPES.TIMEOUT_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, transient: false, retryable: true },
  // Not retryable: Mux keeps an asset's shots `errored`, so they must be deleted and generated again first.
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_FAILED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, transient: false, retryable: false },
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_SKIPPED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  // Not retryable: the shots must be generated again first.
  [MUX_AI_ERROR_CODES.SHOTS_DELETED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  // A polling timeout: not transient, since the whole polling budget was already spent,
  // but retryable, since a later attempt may find detection finished.
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_TIMEOUT]: { type: MUX_AI_ERROR_TYPES.TIMEOUT_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, dependency: MUX_AI_ERROR_DEPENDENCIES.MUX_VIDEO, transient: false, retryable: true },
  [MUX_AI_ERROR_CODES.AUDIO_TRACK_MISSING]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  [MUX_AI_ERROR_CODES.PRIMARY_AUDIO_TRACK_CONFLICT]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET },
  // Retryable although asset-sourced: the asset changed mid-run, and a new job uses the new settings.
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_CHANGED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET, retryable: true },
  // Conditions a remote service reports in its own terms (see the per-dependency modules,
  // e.g. elevenlabs-errors.ts), so the code holds whichever dependency the site names.
  // A provider's key and quota are the configuration of the service running the SDK, like
  // its signing keys and storage: `internal`. (`account` is the caller's Mux account.)
  // Neither step-retried nor resubmittable: the provider says retrying won't restore access.
  [MUX_AI_ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true, transient: false, retryable: false },
  [MUX_AI_ERROR_CODES.PROVIDER_CREDENTIALS_REJECTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true },
  [MUX_AI_ERROR_CODES.PROVIDER_RATE_LIMITED]: { type: MUX_AI_ERROR_TYPES.CAPACITY_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.PROVIDER_UNAVAILABLE]: { type: MUX_AI_ERROR_TYPES.CAPACITY_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.AUDIO_UNPROCESSABLE]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET, siteDependency: true },
  [MUX_AI_ERROR_CODES.IMAGE_UNPROCESSABLE]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET, siteDependency: true },
  // Mux's own responses, where the call says whose they are (see mux-video-errors.ts).
  // The access token is the caller's: only its permissions decide what Mux allows.
  [MUX_AI_ERROR_CODES.ACCOUNT_CREDENTIALS_REJECTED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ACCOUNT, siteDependency: true },
  [MUX_AI_ERROR_CODES.ASSET_RESOURCE_NOT_FOUND]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ASSET, siteDependency: true },
  // Media requests carry no access token. Mux denies them for an expired signed token or a
  // playback restriction; the SDK signs fresh tokens, so it's the account's keys or restrictions.
  [MUX_AI_ERROR_CODES.PLAYBACK_ACCESS_DENIED]: { type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR, source: MUX_AI_ERROR_SOURCES.ACCOUNT, siteDependency: true },
  // Fallback codes: each implies the classification the status rules give it
  // (`classifyDependencyFailure` with its default sources). A site that knows more raises
  // a more specific code instead. Transient ones are step-retried unless the call isn't
  // idempotent (see `dependencyError`).
  [MUX_AI_ERROR_CODES.DEPENDENCY_NO_RESPONSE]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_TIMEOUT]: { type: MUX_AI_ERROR_TYPES.TIMEOUT_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_RATE_LIMITED]: { type: MUX_AI_ERROR_TYPES.CAPACITY_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_TOO_EARLY]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_SERVER_ERROR]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: true, retryable: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_AUTH_REJECTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_NOT_FOUND]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_REQUEST_REJECTED]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true },
  [MUX_AI_ERROR_CODES.DEPENDENCY_OTHER_STATUS]: { type: MUX_AI_ERROR_TYPES.SERVER_ERROR, source: MUX_AI_ERROR_SOURCES.INTERNAL, siteDependency: true },
  // Not step-retried: the dependency answered, and would answer the same way. Resubmittable.
  [MUX_AI_ERROR_CODES.DEPENDENCY_RESPONSE_FAILED]: { type: MUX_AI_ERROR_TYPES.PROCESSING_ERROR, source: MUX_AI_ERROR_SOURCES.UPSTREAM, siteDependency: true, transient: false, retryable: true },
} as const satisfies Record<MuxAiErrorCode, ErrorCatalogEntry<MuxAiErrorType, MuxAiErrorDependency>>;

export interface ModelCallDiagnostics {
  phase: "brief" | "draft" | "format_repair" | "length_repair";
  provider: string;
  modelId: string;
  maxOutputTokens?: number;
}

/**
 * No response, a timeout, "too early", rate limiting or a server error: worth retrying.
 * A 409 is not: unlike the AI SDK's own retry loop, a conflict here means state that
 * a retry would hit again.
 */
export function isTransientStatus(status: number | undefined): boolean {
  return status === undefined || status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Default for `transient`: an `upstream` failure with a transient status (the `status`
 * fact). Without one, the dependency reported the failure (e.g. a failed dub), which a
 * step retry would find again. A call that got no response is transient too, but the
 * dependency helpers decide that where the call is made ({@link classifyDependencyFailure}).
 */
export function defaultTransient(source: MuxAiErrorSource, facts: MuxAiErrorFacts = {}): boolean {
  return source === MUX_AI_ERROR_SOURCES.UPSTREAM &&
    typeof facts.status === "number" && isTransientStatus(facts.status);
}

/**
 * Default for `retryable`: whether resubmitting the same job may succeed. Yes when
 * the failure is transient, a timeout, capacity, or otherwise `upstream`; no when the
 * request, asset, account or this service's own code or configuration is the problem.
 */
export function defaultRetryable(type: string, source: MuxAiErrorSource, transient: boolean): boolean {
  if (transient || type === MUX_AI_ERROR_TYPES.TIMEOUT_ERROR || type === MUX_AI_ERROR_TYPES.CAPACITY_ERROR) {
    return true;
  }
  if (type === MUX_AI_ERROR_TYPES.VALIDATION_ERROR || type === MUX_AI_ERROR_TYPES.CONTENT_POLICY_ERROR) {
    return false;
  }
  return source === MUX_AI_ERROR_SOURCES.UPSTREAM;
}

/** A short record of one raw cause, kept across step boundaries in place of the cause itself. */
export interface ErrorCauseSummary {
  name: string;
  message: string;
  status?: number;
}

/**
 * The classification a coded site states: the code, and the type, source and dependency
 * its catalog entry implies. Each code accepts only its own, so a site reads on its own
 * and can't contradict the catalog. A `siteDependency` code requires the site to name
 * the dependency.
 */
export type CodedClassification<TCatalog extends Readonly<Record<string, ErrorCatalogEntry>>, TDependency extends string = string> = {
  [C in keyof TCatalog & string]: {
    code: C;
    type: TCatalog[C]["type"];
    source: TCatalog[C]["source"];
  } & (
    TCatalog[C] extends { dependency: infer D extends string } ? { dependency: D } :
      TCatalog[C] extends { siteDependency: true } ? { dependency: TDependency } :
          { dependency?: never }
  );
}[keyof TCatalog & string];

/**
 * The fallback codes for a remote call's failure: the bottom rung, used when no
 * per-dependency rule recognizes the response. Catalog codes like any other, so each
 * implies one type and source, and the site names the dependency. All but
 * `RESPONSE_FAILED` follow from the HTTP status (or its absence; see
 * `dependencyFailureCode`). A count of these codes shows which dependencies' responses
 * still need per-dependency rules.
 */
export const MUX_AI_DEPENDENCY_STATUS_CODES = {
  NO_RESPONSE: MUX_AI_ERROR_CODES.DEPENDENCY_NO_RESPONSE,
  TIMEOUT: MUX_AI_ERROR_CODES.DEPENDENCY_TIMEOUT,
  RATE_LIMITED: MUX_AI_ERROR_CODES.DEPENDENCY_RATE_LIMITED,
  TOO_EARLY: MUX_AI_ERROR_CODES.DEPENDENCY_TOO_EARLY,
  SERVER_ERROR: MUX_AI_ERROR_CODES.DEPENDENCY_SERVER_ERROR,
  AUTH_REJECTED: MUX_AI_ERROR_CODES.DEPENDENCY_AUTH_REJECTED,
  NOT_FOUND: MUX_AI_ERROR_CODES.DEPENDENCY_NOT_FOUND,
  REQUEST_REJECTED: MUX_AI_ERROR_CODES.DEPENDENCY_REQUEST_REJECTED,
  OTHER_STATUS: MUX_AI_ERROR_CODES.DEPENDENCY_OTHER_STATUS,
  RESPONSE_FAILED: MUX_AI_ERROR_CODES.DEPENDENCY_RESPONSE_FAILED,
} as const;
export type MuxAiDependencyStatusCode = typeof MUX_AI_DEPENDENCY_STATUS_CODES[keyof typeof MUX_AI_DEPENDENCY_STATUS_CODES];

/**
 * The codes whose site names the dependency (`siteDependency` catalog entries): the ones
 * a remote call's failure can take, e.g. from a per-dependency rule.
 */
export type MuxAiSiteDependencyCode = {
  [C in MuxAiErrorCode]: typeof MUX_AI_ERROR_CATALOG[C] extends { siteDependency: true } ? C : never;
}[MuxAiErrorCode];
export const MUX_AI_DEPENDENCY_STATUS_CODE_VALUES: readonly MuxAiDependencyStatusCode[] = Object.values(MUX_AI_DEPENDENCY_STATUS_CODES);

/**
 * How a site classifies an error: always a code, its type and source (with the dependency
 * for an `upstream` failure), plus what varies. With a catalog type (`TCatalog`), a code
 * accepts only the type, source and dependency its catalog entry implies.
 */
export type ClassifiedErrorInit<TType extends string, TCode extends string, TDependency extends string, TCatalog extends Readonly<Record<string, ErrorCatalogEntry>> = never> = (
  [TCatalog] extends [never] ? ({ code: TCode; type: TType } & SourceAndDependency<TDependency>) : CodedClassification<TCatalog, TDependency>
) & {
  facts?: MuxAiErrorFacts;
  /**
   * Whether submitting the same job again, unchanged, may succeed. Not "fixable":
   * whether the caller can change something first is what `source` and `code` say.
   * Defaults from the classification ({@link defaultRetryable}); set it only to
   * override, with a comment saying why. Ignored when the error is transient.
   */
  retryable?: boolean;
  /**
   * Whether the step runner should retry the step. Defaults from the classification
   * ({@link defaultTransient}); set it only to override, with a comment saying why
   * (e.g. a call that isn't idempotent).
   */
  transient?: boolean;
  /** The raw cause. Kept locally only; a bounded summary crosses step boundaries. */
  cause?: unknown;
};

/** How a site classifies a `MuxAiError`: a catalog code with what it implies. */
export type MuxAiErrorInit = ClassifiedErrorInit<MuxAiErrorType, MuxAiErrorCode, MuxAiErrorDependency, typeof MUX_AI_ERROR_CATALOG>;

/**
 * A classified error's fields as JSON-safe data, for a subclass's Workflow serializer
 * (see {@link serializeClassification} and {@link restoreClassification}).
 */
export interface SerializedClassification<TType extends string = string, TCode extends string = string, TDependency extends string = string> {
  message: string;
  type: TType;
  source: MuxAiErrorSource;
  dependency?: TDependency;
  code?: TCode;
  facts: MuxAiErrorFacts;
  retryable: boolean;
  transient: boolean;
  causes: ErrorCauseSummary[];
  stack?: string;
}

/**
 * What crosses a Workflow step boundary. A run replays the events it already wrote,
 * so `v` is bumped on a shape change and earlier versions stay readable.
 */
export interface SerializedMuxAiError extends SerializedClassification<MuxAiErrorType, MuxAiErrorCode | MuxAiDependencyStatusCode, MuxAiErrorDependency> {
  v: 2;
  usage?: TokenUsage;
  finishReason?: string;
  rawFinishReason?: string;
  diagnostics?: ModelCallDiagnostics;
}

const MAX_CAUSE_DEPTH = 3;
const MAX_CAUSE_MESSAGE_LENGTH = 500;

function statusOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { status, statusCode } = value as { status?: unknown; statusCode?: unknown };
  const candidate = typeof status === "number" ? status : statusCode;
  return typeof candidate === "number" && candidate >= 100 && candidate < 600 ? candidate : undefined;
}

/** Summarizes a cause chain, scrubbing high-confidence prompt leaks from each message. */
function summarizeCauses(cause: unknown): ErrorCauseSummary[] {
  const causes: ErrorCauseSummary[] = [];
  let current = cause;
  while (current !== undefined && current !== null && causes.length < MAX_CAUSE_DEPTH) {
    if (ClassifiedError.isClassified(current)) {
      causes.push(...current.causes.slice(0, MAX_CAUSE_DEPTH - causes.length));
      break;
    }
    const status = statusOf(current);
    causes.push({
      // Duck-typed: an error from another realm (e.g. a Workflow step VM) fails instanceof.
      name: typeof (current as { name?: unknown }).name === "string" ? (current as { name: string }).name : typeof current,
      message: scrubDetail(extractErrorDetail(current)).slice(0, MAX_CAUSE_MESSAGE_LENGTH),
      ...(status !== undefined && { status }),
    });
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return causes;
}

/**
 * The shared error model: a `type` and `source` on every instance, a `dependency`
 * for remote failures, a `code` for conditions precise enough to name, JSON-safe
 * `facts`, and a retry policy derived from the classification. `message` is internal
 * detail, never end-user text (see `createPublicErrorView()`).
 *
 * `MuxAiError` is built on it, and consumers can build their own errors on it with
 * their own type list, code catalog and dependencies, so policy, serialization and
 * the public view work the same way everywhere. A subclass supplies its catalog,
 * a brand for its own `is()`, and Workflow serializer hooks built from
 * {@link serializeClassification} and {@link restoreClassification}.
 */
export class ClassifiedError<TType extends string = string, TCode extends string = string, TDependency extends string = string> extends Error {
  /** Structural brand shared by every classified error, for duck-type identification across realms. */
  readonly __classified_error = true;

  readonly type: TType;
  readonly source: MuxAiErrorSource;
  readonly dependency?: TDependency;
  readonly code?: TCode;
  readonly facts: MuxAiErrorFacts;

  /** Whether submitting the same job again, unchanged, may succeed. Always true when transient. */
  readonly retryable: boolean;

  /**
   * Whether the step runner should retry the step. Workflow DevKit skips retries
   * for errors named `FatalError`, so only non-transient errors take that name.
   */
  readonly transient: boolean;

  /** Raw cause; non-enumerable, local only. */
  declare readonly cause?: unknown;

  /** Bounded summary of the cause chain; non-enumerable, crosses step boundaries. */
  declare readonly causes: ErrorCauseSummary[];

  constructor(
    message: string,
    init: ClassifiedErrorInit<TType, TCode, TDependency>,
    catalog: Readonly<Partial<Record<TCode, ErrorCatalogEntry<TType, TDependency>>>>,
  ) {
    super(message);
    const entry = init.code ? catalog[init.code] : undefined;
    this.type = entry?.type ?? init.type!;
    this.source = entry?.source ?? init.source!;
    const dependency = init.dependency ?? entry?.dependency;
    if (dependency) {
      this.dependency = dependency;
    }
    if (init.code) {
      this.code = init.code;
    }
    this.facts = init.facts ?? {};
    // The site's value wins, then the code's, then the default from the classification.
    this.transient = init.transient ?? entry?.transient ?? defaultTransient(this.source, this.facts);
    // Transient implies retryable: if a step retry may succeed, so may resubmitting.
    this.retryable = this.transient || (init.retryable ?? entry?.retryable ?? defaultRetryable(this.type, this.source, false));
    this.name = this.transient ? "Error" : "FatalError";
    if (init.cause !== undefined) {
      Object.defineProperty(this, "cause", { value: init.cause, writable: true, configurable: true });
    }
    Object.defineProperty(this, "causes", { value: summarizeCauses(init.cause), writable: true, configurable: true });
  }

  /** Whether `value` is any classified error, from this copy of the SDK or another. */
  static isClassified(value: unknown): value is ClassifiedError {
    return isClassifiedError(value);
  }
}

/** The classification of `error`, for a subclass's `WORKFLOW_SERIALIZE` hook. */
export function serializeClassification<TType extends string, TCode extends string, TDependency extends string>(
  error: ClassifiedError<TType, TCode, TDependency>,
): SerializedClassification<TType, TCode, TDependency> {
  return {
    message: error.message,
    type: error.type,
    source: error.source,
    ...(error.dependency && { dependency: error.dependency }),
    ...(error.code && { code: error.code }),
    // JSON-safe by type, but not checked at runtime: a value Workflow DevKit can't serialize
    // would stop the step's failure from being recorded at all.
    facts: error.facts,
    retryable: error.retryable,
    transient: error.transient,
    causes: error.causes,
    stack: error.stack,
  };
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * A stored classification, read so that rebuilding it can't throw. A record written by this
 * codec reads as it was written, whatever its version; a field that is missing or malformed
 * (an unknown future shape, a corrupted or hand-edited record, or no record at all) gets a
 * fallback instead: the type `server_error` and source `internal`, no code or dependency, empty
 * facts and causes, not retryable or transient, and the message "Unknown error". A deserializer
 * that throws would make Workflow DevKit hand the workflow an unclassified error in its place.
 */
export function readSerializedClassification(record: unknown): SerializedClassification {
  const value = readPlainRecord(record) ?? {};
  const dependency = readString(value.dependency);
  const code = readString(value.code);
  const stack = readString(value.stack);
  const causes = Array.isArray(value.causes) ?
      value.causes.flatMap((cause): ErrorCauseSummary[] => {
        const entry = readPlainRecord(cause);
        const name = readString(entry?.name);
        const message = typeof entry?.message === "string" ? entry.message : undefined;
        if (!name || message === undefined) {
          return [];
        }
        return [{ name, message, ...(typeof entry?.status === "number" && { status: entry.status }) }];
      }) :
      [];
  return {
    message: typeof value.message === "string" ? value.message : "Unknown error",
    type: readString(value.type) ?? MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: (readString(value.source) ?? MUX_AI_ERROR_SOURCES.INTERNAL) as MuxAiErrorSource,
    ...(dependency && { dependency }),
    ...(code && { code }),
    facts: (readPlainRecord(value.facts) ?? {}) as MuxAiErrorFacts,
    retryable: value.retryable === true,
    transient: value.transient === true,
    causes,
    ...(stack && { stack }),
  };
}

/**
 * The constructor options that rebuild a serialized classification, for a
 * subclass's `WORKFLOW_DESERIALIZE` hook; follow with {@link restoreClassification}.
 * The stored classification wins over the catalog's current mapping for a code. Reads the
 * record with {@link readSerializedClassification}, so a malformed one can't make it throw.
 */
export function classificationInit<TType extends string, TCode extends string, TDependency extends string>(
  record: SerializedClassification<TType, TCode, TDependency>,
): ClassifiedErrorInit<TType, TCode, TDependency> {
  record = readSerializedClassification(record) as typeof record;
  // A stored classification satisfied the source/dependency rule when it was written.
  return {
    type: record.type,
    source: record.source,
    dependency: record.dependency,
    facts: record.facts,
    retryable: record.retryable,
    transient: record.transient,
  } as ClassifiedErrorInit<TType, TCode, TDependency>;
}

/**
 * Restores what the constructor can't take back: the code, the cause summaries and the stack.
 * Reads the record with {@link readSerializedClassification}, so a malformed one can't make it throw.
 */
export function restoreClassification<T extends ClassifiedError>(error: T, record: SerializedClassification): T {
  record = readSerializedClassification(record);
  if (record.code) {
    Object.assign(error, { code: record.code });
  }
  Object.defineProperty(error, "causes", { value: record.causes, writable: true, configurable: true });
  if (record.stack !== undefined) {
    error.stack = record.stack;
  }
  return error;
}

/**
 * A classified @mux/ai failure, built on {@link ClassifiedError} with the SDK's
 * catalog. `message` is internal detail for developers and logs, never end-user
 * text: render what end users see with `toPublicError()`, which only exposes
 * allowlisted codes and facts. See docs/ERRORS.md.
 *
 * Fields, not subclasses, carry the classification: a custom Workflow codec keeps
 * them across step boundaries, and every subclass revives as `MuxAiError`.
 */
export class MuxAiError extends ClassifiedError<MuxAiErrorType, MuxAiErrorCode, MuxAiErrorDependency> {
  /** Structural brand for duck-type identification across copies of the SDK. */
  readonly __mux_ai_error = true;

  declare usage?: TokenUsage;
  declare diagnostics?: ModelCallDiagnostics;

  constructor(message: string, init: MuxAiErrorInit) {
    super(message, init, MUX_AI_ERROR_CATALOG);
  }

  static is(value: unknown): value is MuxAiError {
    return (
      typeof value === "object" &&
      value !== null &&
      "__mux_ai_error" in value &&
      value.__mux_ai_error === true
    );
  }

  static [WORKFLOW_SERIALIZE](instance: MuxAiError): SerializedMuxAiError {
    const incomplete = instance as MuxAiError & { finishReason?: string; rawFinishReason?: string };
    return {
      v: 2,
      ...serializeClassification(instance),
      usage: getErrorTokenUsage(instance),
      finishReason: incomplete.finishReason,
      rawFinishReason: incomplete.rawFinishReason,
      diagnostics: instance.diagnostics,
    };
  }

  static [WORKFLOW_DESERIALIZE](value: SerializedMuxAiError): MuxAiError {
    // Subclasses inherit this codec. Restore their fields for structural guards
    // without depending on subclass constructor signatures or raw causes.
    // The stored classification matched the catalog when it was written. Never throws: a
    // malformed record reads with fallbacks (see readSerializedClassification), since a throw
    // here would hand the workflow an unclassified error instead.
    try {
      const record = readSerializedClassification(value);
      const fields = (readPlainRecord(value) ?? {}) as Partial<SerializedMuxAiError>;
      const error = restoreClassification(new MuxAiError(record.message, classificationInit(record) as MuxAiErrorInit), record);
      Object.assign(error, {
        usage: readPlainRecord(fields.usage) as TokenUsage | undefined,
        diagnostics: readPlainRecord(fields.diagnostics) as ModelCallDiagnostics | undefined,
        ...(typeof fields.finishReason === "string" && { finishReason: fields.finishReason }),
        ...(typeof fields.rawFinishReason === "string" && { rawFinishReason: fields.rawFinishReason }),
      });
      return error;
    } catch {
      return new MuxAiError("Unknown error", {
        code: MUX_AI_ERROR_CODES.ERROR_RECORD_UNREADABLE,
        type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
        source: MUX_AI_ERROR_SOURCES.INTERNAL,
      });
    }
  }
}

/**
 * Extract a human-readable detail from an unknown thrown value.
 *
 * An error thrown inside a Workflow DevKit step crosses a VM/serialization
 * boundary before it reaches a workflow-level catch, arriving as a plain
 * object that fails `instanceof Error` but still carries a `message` string.
 * Duck-typing `message` avoids collapsing the real cause (e.g. "fetch failed")
 * to "Unknown error".
 */
export function extractErrorDetail(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }
  return "Unknown error";
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/g;
const URL_QUERY = /^([^?#]+)[?#].*$/s;

/**
 * Drops the query string, fragment and any credentials (`user:password@`) from every
 * URL in `text`. Signed Mux and presigned S3 URLs carry their tokens in the query; the
 * host and path stay for debugging, and a URL with nothing to drop is left as it is.
 */
export function stripUrlQueries(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    let url: URL;
    try {
      url = new URL(match);
    } catch {
      // Not a parseable URL: still drop anything after `?` or `#`.
      return match.replace(URL_QUERY, "$1?…");
    }
    if (!url.username && !url.password && !url.search && !url.hash) {
      return match;
    }
    return `${url.origin}${url.pathname}${url.search || url.hash ? "?…" : ""}`;
  });
}

/**
 * Prepares free text from a dependency (a provider's failure reason, a raw error
 * message) for an error's facts: URL tokens stripped, high-confidence prompt leaks
 * suppressed, length capped.
 */
export function errorDetailFact(text: string, maxLength = 500): string {
  return scrubDetail(text).slice(0, maxLength);
}

/**
 * Scrubs a raw error detail for **high-confidence** signs of a system-prompt leak
 * before it is kept on an error (message or cause summary). Rationale: the AI SDK
 * and some providers include the offending model output in their error messages
 * (e.g. "Failed to parse structured output: { reasoning: '<role>…' }"). If an
 * injection payload caused the parse failure, the raw output would otherwise bypass
 * the free-text scrubber and reach the caller through the error channel.
 *
 * Only the `canary` and `prompt_tag` detectors trigger suppression here — they
 * have very low false-positive rates. The `encoded_blob` heuristic is
 * intentionally NOT applied to error messages: legitimate upstream errors from
 * infrastructure (S3 errors containing ETags, git errors containing SHAs, AWS
 * request IDs, content hashes) can match the encoded-blob shape without being a
 * prompt leak. Suppressing those would erase useful debugging information with no
 * security benefit, because an attacker exfiltrating through a shaped blob would
 * trigger the much stronger field-level scrubber on the preceding model output.
 */
function scrubDetail(detail: string, context?: string): string {
  const leakReason = detectLeakReason(detail);
  if (leakReason !== "canary" && leakReason !== "prompt_tag") {
    return stripUrlQueries(detail);
  }
  console.warn(`[@mux/ai] Suppressed suspected prompt leak in error detail${context ? ` (context: ${context})` : ""} (reason: ${leakReason}).`);
  return "Upstream error details suppressed by safety filter";
}

/**
 * Re-throws a classified error unchanged, merging any `facts` into it (its own
 * values win). Anything else becomes an `internal` error: a remote failure would
 * already have been classified where the call was made, so what reaches here
 * unclassified is this code's own failure.
 *
 * Use this in catch blocks that re-throw, so a classified error from a callee
 * keeps its classification, including one a step threw after Workflow DevKit wrapped it
 * (see {@link classifiedErrorOf}). Token usage carries over either way.
 *
 * Pass `facts` naming the operation that failed (`call`, or the ids it worked on): an
 * unclassified error's `message` isn't a fact, so without them the record can't say where
 * the failure happened.
 */
export function wrapError(error: unknown, message: string, facts?: MuxAiErrorFacts): never {
  // Workflow DevKit's control flow (e.g. a replay divergence) passes through untouched.
  throwIfWorkflowControlFlow(error);
  // Read before unwrapping: an error's own usage wins over the classified error's inside it.
  const usage = getErrorTokenUsage(error);
  // A step's classified error, even inside Workflow DevKit's wrapper once its retries ran out.
  error = classifiedErrorOf(error) ?? error;
  if (MuxAiError.is(error)) {
    if (facts) {
      Object.assign(error, { facts: { ...facts, ...error.facts } });
    }
    if (usage) {
      error.usage = usage;
    }
    throw error;
  }
  const wrapped = stepAttemptsExhaustedError(error, facts) ??
    new MuxAiError(`${message}: ${scrubDetail(extractErrorDetail(error), message)}`, {
      code: MUX_AI_ERROR_CODES.WORKFLOW_FAILURE_UNCLASSIFIED,
      type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
      source: MUX_AI_ERROR_SOURCES.INTERNAL,
      facts,
      cause: error,
    });
  // Carry `usage` through wrapping so failed workflows still report tokens burned.
  if (usage) {
    wrapped.usage = usage;
  }
  throw wrapped;
}

/**
 * The message Workflow DevKit gives a step that used up its attempts, with the retries made.
 * It attaches no cause when it counts attempts before running one (attempts stopped from
 * outside can't report an error), and only on a best-effort basis otherwise.
 */
const STEP_ATTEMPTS_EXHAUSTED_MESSAGE = /^Step "([^"]+)" exceeded max retries \((\d+) retr(?:y|ies)\)/;

/**
 * Workflow DevKit's error for a step that used up its attempts with no cause attached, as a
 * classified error: `step_attempts_exhausted`, naming the step and the retries made. Its
 * attempts were stopped from outside (e.g. by the function's time limit), or an earlier
 * attempt's error couldn't be read back, so there's nothing else to classify. Not retryable,
 * like any internal failure: a step stopped by its time limit is stopped again on an unchanged
 * resubmission. Matched by message, the only signal Workflow DevKit gives, and duck-typed, as
 * the error may come from another realm. Returns `undefined` for anything else, including the
 * same message with a cause (classify that cause instead).
 */
export function stepAttemptsExhaustedError(error: unknown, facts?: MuxAiErrorFacts): MuxAiError | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const { message, cause } = error as { message?: unknown; cause?: unknown };
  if (typeof message !== "string" || cause !== undefined) {
    return undefined;
  }
  const match = STEP_ATTEMPTS_EXHAUSTED_MESSAGE.exec(message);
  if (!match) {
    return undefined;
  }
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.STEP_ATTEMPTS_EXHAUSTED,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts: { ...facts, step: match[1], retries: Number(match[2]) },
    cause: error,
  });
}

/**
 * The codes for this code's own failures: those whose catalog entry is `server_error` /
 * `internal`, except the codes a dependency's failure takes (`siteDependency`), which need
 * a `dependency`.
 */
export type MuxAiInternalErrorCode = {
  [C in MuxAiErrorCode]: typeof MUX_AI_ERROR_CATALOG[C] extends { siteDependency: true } ? never :
    typeof MUX_AI_ERROR_CATALOG[C] extends { type: typeof MUX_AI_ERROR_TYPES.SERVER_ERROR; source: typeof MUX_AI_ERROR_SOURCES.INTERNAL } ? C : never;
}[MuxAiErrorCode];

/**
 * This code's own failure: a broken invariant, an unexpected shape it produced, or
 * an in-process library throwing. Use it instead of `throw new Error(...)`.
 */
export function internalError(message: string, code: MuxAiInternalErrorCode, facts?: MuxAiErrorFacts, cause?: unknown): MuxAiError {
  return new MuxAiError(message, {
    code,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts,
    cause,
  } as MuxAiErrorInit);
}

/** Exhaustiveness guard for switch statements over closed unions. */
export function assertNever(value: never, what = "value"): never {
  throw internalError(`Unexpected ${what}: ${String(value)}`, MUX_AI_ERROR_CODES.UNREACHABLE_STATE, { what, value: unexpectedValueFact(value) });
}

/** The unexpected value as a fact: a short primitive as is, anything else by its type. */
function unexpectedValueFact(value: unknown): MuxAiErrorFactValue {
  if (typeof value === "string") {
    return value.slice(0, 100);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  return `<${typeof value}>`;
}
