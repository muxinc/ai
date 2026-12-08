import type { ClassifiedError, MuxAiErrorCode, MuxAiErrorFacts, MuxAiErrorFactValue, MuxAiErrorType } from "./mux-ai-error.ts";
import { MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES } from "./mux-ai-error.ts";
import { legacyMp4SupportTooLargeMessage, legacyMp4SupportUnusableMessage } from "./mux-static-renditions.ts";
import type { TextTrackSummary } from "./mux-tracks.ts";
import { describeTrackSummaries } from "./mux-tracks.ts";

/**
 * What end users may see about a failure. `type` and `retryable` are always public;
 * `code` and `facts` only for codes with a public mapping. The error's own `message`
 * never appears here.
 */
export interface PublicError<TType extends string = string, TCode extends string = string> {
  type: TType;
  /** Present only for codes with a public mapping. */
  code?: TCode;
  message: string;
  retryable: boolean;
  /** Only the facts the code's mapping allows. */
  facts?: MuxAiErrorFacts;
}

/** The public view of a `MuxAiError`. */
export type MuxAiPublicError = PublicError<MuxAiErrorType, MuxAiErrorCode>;

/** How one code is shown to end users. */
export interface PublicErrorMapping {
  /** Facts that may reach end users. Every other fact is dropped. */
  facts?: readonly string[];
  /** End-user text, built only from the allowed facts. */
  message: string | ((facts: MuxAiErrorFacts, error: { retryable: boolean }) => string);
}

const TRY_AGAIN = " Please try again.";

/** "asset <id>" when the asset is known, else "the asset". */
function assetPhrase(facts: MuxAiErrorFacts): string {
  return facts.assetId ? `asset ${text(facts.assetId)}` : "the asset";
}

/**
 * Wording for a failure whose code has no public mapping (or that has no code):
 * by source for failures the caller can act on, otherwise by type.
 */
export const MUX_AI_ERROR_GENERIC_MESSAGES = {
  request: "The request's parameters can't be used for this operation.",
  asset: "The asset can't be processed by this operation.",
  account: "The Mux account or environment can't be used for this operation.",
  timeout: "The operation timed out.",
  capacity: "A required service is over capacity.",
  contentPolicy: "The content was blocked by a content policy.",
  unavailable: "A required service was temporarily unavailable.",
  failed: "The operation failed.",
} as const;

function text(value: MuxAiErrorFactValue | undefined): string {
  return value === undefined || value === null ? "" : String(value);
}

/**
 * The bound a `parameter_out_of_range` value crossed: "at least 5 words" or "at most 280 characters", so the
 * reader never has to compare. The full range when the value is inside it (not a whole number) or unknown.
 */
function outOfRangeBound(facts: MuxAiErrorFacts): string {
  const unit = facts.unit === undefined ? "" : ` ${text(facts.unit)}`;
  const { value, min, max } = facts;
  if (typeof value === "number" && typeof min === "number" && value < min) {
    return `at least ${min}${unit}`;
  }
  if (typeof value === "number" && typeof max === "number" && value > max) {
    return `at most ${max}${unit}`;
  }
  return `${facts.integer ? "an integer " : ""}between ${text(min)} and ${text(max)}${unit}`;
}

/** A fact's wording from a table, by the table's own keys only (never `constructor` and the like). */
function wording(table: Readonly<Record<string, string>>, value: MuxAiErrorFactValue | undefined): string | undefined {
  const key = text(value);
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function list(value: MuxAiErrorFactValue | undefined): string {
  return Array.isArray(value) && value.length > 0 ? value.map(text).join(", ") : "none";
}

function trackTarget(facts: MuxAiErrorFacts): string {
  const parts = [facts.languageCode && `language '${text(facts.languageCode)}'`, facts.trackName && `name '${text(facts.trackName)}'`].filter(Boolean);
  return parts.length > 0 ? ` for ${parts.join(" or ")}` : "";
}

/** What happened to a source track deleted before the replacement was blocked, when there was one. */
function restoredSourceNote(facts: MuxAiErrorFacts): string {
  if (facts.sourceRestored === true && facts.restoredTrackId) {
    return ` The source track was restored as ${text(facts.restoredTrackId)}.`;
  }
  return facts.sourceRestored === false ? " Restoring the source track also failed." : "";
}

function blockedTrackMessage(facts: MuxAiErrorFacts): string {
  return blockedTrackReason(facts) + restoredSourceNote(facts);
}

function blockedTrackReason(facts: MuxAiErrorFacts): string {
  const tracks = (Array.isArray(facts.conflictingTracks) ? facts.conflictingTracks : []) as unknown as TextTrackSummary[];
  const kind = facts.trackType === "audio" ? "audio" : "text";
  const subject = tracks.length > 1 ? `${tracks.length} ${kind} tracks` : `${kind === "audio" ? "An" : "A"} ${kind} track`;
  const described = tracks.length > 0 ? `: ${describeTrackSummaries(tracks)}` : "";
  const them = tracks.length > 1 ? "them" : "it";
  switch (facts.reason) {
    case "not_generated":
      return `${subject} that ${tracks.length > 1 ? "are" : "is"} not Mux-generated already ${tracks.length > 1 ? "exist" : "exists"}${trackTarget(facts)}${described}. Allow all existing tracks to be replaced, not only Mux-generated ones, to replace ${them}.`;
    case "name_collision":
      return `${subject} already ${tracks.length > 1 ? "have" : "has"} the name '${text(facts.trackName)}'${described}. Choose a different track name.`;
    case "primary_audio":
      return `The asset's primary audio track is in the way${trackTarget(facts)}${described}. Primary audio can't be replaced; choose a different track name.`;
    default:
      return `${subject} already ${tracks.length > 1 ? "exist" : "exists"}${trackTarget(facts)}${described}. Allow existing tracks to be replaced to replace ${them}.`;
  }
}

function scopeMessage(facts: MuxAiErrorFacts): string {
  switch (facts.reason) {
    case "invalid_start_time":
      return `The requested start time must be a non-negative number of seconds (received ${text(facts.received)}).`;
    case "invalid_end_time":
      return `The requested end time must be a non-negative number of seconds (received ${text(facts.received)}).`;
    case "exceeds_duration":
      return `The requested end time (${text(facts.endTime)}s) is after the end of the asset (${text(facts.assetDurationSeconds)}s).`;
    case "empty_range":
      return `The requested start time (${text(facts.startTime)}s) must be before the end time (${text(facts.endTime)}s).`;
    case "no_video":
      return facts.videoEndTime === undefined ?
        "The requested time range doesn't include any video." :
        `The requested time range starts at ${text(facts.startTime)}s, at or after the end of the asset's video (${text(facts.videoEndTime)}s).`;
    case "no_transcript":
      return "The transcript has no content in the requested time range.";
    case "no_scenes":
      return "The requested time range doesn't include the start of any scene.";
    case "too_short":
      return facts.startTime !== undefined && facts.endTime !== undefined ?
        `The requested time range (${text(facts.startTime)}s to ${text(facts.endTime)}s) covers too little of the asset to work with. Use a longer range.` :
        "The requested time range covers too little of the asset to work with. Use a longer range.";
    default:
      return "The requested time range can't be used for this asset.";
  }
}

/** Option names as a list: "a", "a or b", "a, b or c". */
function names(value: MuxAiErrorFactValue | undefined): string {
  const items = (Array.isArray(value) ? value : [value]).filter(item => item !== undefined && item !== null).map(text);
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} or ${items.at(-1)}` : items[0] ?? "another option";
}

function quotedList(value: MuxAiErrorFactValue | undefined): string {
  return Array.isArray(value) && value.length > 0 ? value.map(item => `'${text(item)}'`).join(" or ") : "certain characters";
}

/** An invalid option, worded by reason from its facts; the option is named as the caller passed it. */
function invalidParameterMessage(facts: MuxAiErrorFacts): string {
  const parameter = text(facts.parameter) || "A parameter";
  // A list option names the entry; a single value is the option itself.
  const subject = facts.index === undefined ? parameter : `${parameter} entries`;
  const entry = facts.index === undefined ? "" : ` (entry ${text(facts.index)})`;
  switch (facts.reason) {
    case "too_many":
      return `${parameter} accepts at most ${text(facts.max)} entries${facts.count === undefined ? "" : ` (received ${text(facts.count)})`}.`;
    case "empty":
      return `${subject} must be non-empty${entry}.`;
    case "too_long":
      return `${subject} must be at most ${text(facts.maxLength)} characters${facts.length === undefined ? "" : ` (received ${text(facts.length)})`}${entry}.`;
    case "disallowed_characters":
      return `${subject} must not contain ${quotedList(facts.characters)}${entry}.`;
    case "not_normalized":
      return `${subject} must not contain invisible characters or characters altered by Unicode NFKC normalization${entry}.`;
    case "multiline":
      return `${subject} must be a single line${entry}.`;
    case "required_with":
      return `${parameter} is required when ${text(facts.with)} is set${facts.withValue === undefined ? "" : ` to '${text(facts.withValue)}'`}.`;
    case "conflicts_with":
      return `${parameter} can't be combined with ${names(facts.with)}.`;
    case "not_allowed":
      return `${parameter} must be ${quotedList(facts.allowed)}${facts.value === undefined ? "" : ` (received '${text(facts.value)}')`}.`;
    case "not_positive":
      return `${parameter} must be a positive number${facts.value === undefined ? "" : ` (received ${text(facts.value)})`}.`;
    case "one_of_required":
      return `Provide at least one of ${names(facts.parameters)}.`;
    case "audio_only":
      return `${parameter} must be ${quotedList(facts.allowed)} for an audio-only asset, which is processed from its transcript and needs a ready caption or subtitle track.`;
    case "invalid_format":
      return `${subject} must be ${text(facts.format) || "in the expected format"}${entry}.`;
    case "duplicate":
      return `${parameter} has the key '${text(facts.value)}' more than once; each key must be unique.`;
    default:
      return `${parameter} has a value that can't be used.`;
  }
}

const AUDIO_UNPROCESSABLE_REASONS: Readonly<Record<string, string>> = {
  corrupt: "it may be corrupt",
  unsupported_format: "its format isn't supported",
  too_long: "it's too long",
  too_short: "it's too short",
};

const AUDIO_TRACK_UNSUPPORTED_MESSAGES: Readonly<Record<string, string>> = {
  clip: "Mux doesn't support adding audio tracks to clipped assets. Dub the source asset instead, or use the dubbed audio file without adding it to Mux.",
  live_stream: "Mux doesn't support adding audio tracks to live stream assets. Use the dubbed audio file without adding it to Mux instead.",
  audio_only: "Mux doesn't support adding audio tracks to audio-only assets. Use the dubbed audio file without adding it to Mux instead.",
};

/**
 * The codes end users may see, and how. A code absent here is internal: it renders
 * through {@link MUX_AI_ERROR_GENERIC_MESSAGES} and its code and facts are dropped.
 * Add a code only when its condition is something an end user can act on or needs
 * to know, and allow only facts that are safe to show (never URLs, credentials,
 * provider internals or model output).
 */
export const MUX_AI_ERROR_PUBLIC_MAPPINGS = {
  [MUX_AI_ERROR_CODES.INVALID_SCOPE]: {
    facts: ["reason", "received", "startTime", "endTime", "assetDurationSeconds", "videoEndTime"],
    message: scopeMessage,
  },
  [MUX_AI_ERROR_CODES.TRACK_REPLACEMENT_BLOCKED]: {
    facts: ["reason", "trackType", "languageCode", "trackName", "conflictingTracks", "sourceRestored", "restoredTrackId"],
    message: blockedTrackMessage,
  },
  [MUX_AI_ERROR_CODES.CAPTION_TRACK_NOT_FOUND]: {
    facts: ["trackId", "availableTrackIds", "languageCode", "availableLanguages"],
    message: facts => facts.trackId ?
      `Track ${text(facts.trackId)} was not found or is not ready. Available track IDs: ${list(facts.availableTrackIds)}.` :
      `No ready caption track was found${facts.languageCode ? ` for language ${text(facts.languageCode)}` : ""}. Available languages: ${list(facts.availableLanguages)}.`,
  },
  [MUX_AI_ERROR_CODES.CAPTION_TRACK_LANGUAGE_MISSING]: {
    facts: ["trackId"],
    message: facts => `${facts.trackId ? `Track ${text(facts.trackId)}` : "The caption track"} has no language set, so its source language can't be determined.`,
  },
  [MUX_AI_ERROR_CODES.ASSET_NOT_FOUND]: {
    facts: ["assetId"],
    message: facts => (facts.assetId ? `Asset ${text(facts.assetId)} could not be found.` : "The asset could not be found."),
  },
  [MUX_AI_ERROR_CODES.PLAYBACK_ID_NOT_FOUND]: {
    message: "The asset has no public or signed playback ID. DRM playback IDs aren't supported.",
  },
  [MUX_AI_ERROR_CODES.TRANSCRIPT_EMPTY]: {
    message: "The transcript has no usable content.",
  },
  // Names the caller's own option; a consumer that exposes different names overrides the wording.
  [MUX_AI_ERROR_CODES.INVALID_PARAMETER]: {
    facts: ["parameter", "reason", "count", "max", "index", "length", "maxLength", "characters", "with", "withValue", "allowed", "value", "parameters", "format"],
    message: invalidParameterMessage,
  },
  [MUX_AI_ERROR_CODES.PARAMETER_OUT_OF_RANGE]: {
    facts: ["parameter", "value", "min", "max", "integer", "unit"],
    message: facts => `${text(facts.parameter) || "A parameter"} must be ${outOfRangeBound(facts)}${facts.value === undefined ? "" : ` (received ${text(facts.value)})`}.`,
  },
  [MUX_AI_ERROR_CODES.ASSET_DURATION_UNAVAILABLE]: {
    facts: ["assetId"],
    message: facts => (facts.assetId ? `Asset ${text(facts.assetId)} has no valid duration.` : "The asset has no valid duration."),
  },
  // Only the asset: the call, provider and model stay internal.
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_MISSING]: {
    facts: ["assetId"],
    // Sites set `retryable` when a new generation may succeed; the wording says so then.
    message: (facts, { retryable }) => `The AI model returned no usable output${facts.assetId ? ` for asset ${text(facts.assetId)}` : ""}.${retryable ? TRY_AGAIN : ""}`,
  },
  [MUX_AI_ERROR_CODES.MODEL_OUTPUT_INVALID]: {
    facts: ["assetId"],
    message: (facts, { retryable }) => `${facts.assetId ? `The AI model's output for asset ${text(facts.assetId)} couldn't be used.` : "The AI model's output couldn't be used."}${retryable ? TRY_AGAIN : ""}`,
  },
  [MUX_AI_ERROR_CODES.AUDIO_TRACK_UNSUPPORTED]: {
    facts: ["reason"],
    message: facts => wording(AUDIO_TRACK_UNSUPPORTED_MESSAGES, facts.reason) ?? "Mux doesn't support adding audio tracks to this asset.",
  },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_UNSUPPORTED]: {
    facts: ["reason", "mp4Support", "renditionStatus", "renditionName", "sizeBytes", "maxBytes"],
    message: facts => facts.reason === "too_large" ?
        legacyMp4SupportTooLargeMessage({ name: text(facts.renditionName), filesizeBytes: Number(facts.sizeBytes), maxBytes: Number(facts.maxBytes) }) :
        legacyMp4SupportUnusableMessage({ status: text(facts.renditionStatus) || undefined, mp4Support: text(facts.mp4Support) || undefined }),
  },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_FAILED]: {
    message: "Mux failed to create the static rendition this operation needs. Check the asset's static renditions in the Mux dashboard.",
  },
  [MUX_AI_ERROR_CODES.CONTENT_POLICY_BLOCKED]: {
    facts: ["reason", "category"],
    message: (facts) => {
      const detail = [facts.reason && `reason: ${text(facts.reason)}`, facts.category && `category: ${text(facts.category)}`].filter(Boolean).join("; ");
      return `The content was blocked by a content policy${detail ? ` (${detail})` : ""}.`;
    },
  },
  [MUX_AI_ERROR_CODES.DUBBING_LANGUAGE_UNSUPPORTED]: {
    facts: ["language", "which"],
    message: facts => `Audio dubbing doesn't support the ${text(facts.which) || "requested"} language "${text(facts.language)}".`,
  },
  [MUX_AI_ERROR_CODES.DUBBING_TIMEOUT]: {
    message: "Audio dubbing didn't finish in time. Please try again.",
  },
  [MUX_AI_ERROR_CODES.AUDIO_TRACK_MISSING]: {
    facts: ["assetId"],
    message: facts => `${facts.assetId ? `Asset ${text(facts.assetId)}` : "The asset"} has no audio track, so there is no audio to work with.`,
  },
  [MUX_AI_ERROR_CODES.PRIMARY_AUDIO_TRACK_CONFLICT]: {
    facts: ["languageCode"],
    message: facts => `The asset's primary audio track${facts.languageCode ? ` is in language '${text(facts.languageCode)}' and` : ""} can't be replaced. Choose a different target language.`,
  },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_CHANGED]: {
    message: "The asset's static rendition settings changed while it was being processed. Please try again.",
  },
  [MUX_AI_ERROR_CODES.STATIC_RENDITION_TIMEOUT]: {
    message: "The asset's static rendition wasn't ready in time. Please try again in a moment.",
  },
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_FAILED]: {
    facts: ["assetId"],
    message: facts => `Mux couldn't detect shots for ${assetPhrase(facts)}. Delete its shots and generate them again, then try again.`,
  },
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_SKIPPED]: {
    facts: ["assetId"],
    message: facts => `Mux skipped shot detection for ${assetPhrase(facts)}; it may have no video track.`,
  },
  [MUX_AI_ERROR_CODES.SHOTS_DELETED]: {
    facts: ["assetId"],
    message: facts => `The shots for ${assetPhrase(facts)} have been deleted. Generate them again, then try again.`,
  },
  [MUX_AI_ERROR_CODES.SHOTS_GENERATION_TIMEOUT]: {
    facts: ["assetId"],
    message: facts => `Shot detection for ${assetPhrase(facts)} wasn't finished in time. Please try again in a moment.`,
  },
  [MUX_AI_ERROR_CODES.DUBBING_FAILED]: {
    // The dubbing provider documents this text as safe to display.
    facts: ["providerError"],
    message: (facts, { retryable }) => `Audio dubbing failed${facts.providerError ? `: ${text(facts.providerError)}` : "."}${retryable ? TRY_AGAIN : ""}`,
  },
  [MUX_AI_ERROR_CODES.IMAGE_UNPROCESSABLE]: {
    message: "The asset's images couldn't be processed.",
  },
  [MUX_AI_ERROR_CODES.AUDIO_UNPROCESSABLE]: {
    facts: ["reason"],
    message: (facts) => {
      const why = wording(AUDIO_UNPROCESSABLE_REASONS, facts.reason);
      return `The asset's audio couldn't be processed${why ? `: ${why}` : ""}.`;
    },
  },
} as const satisfies Partial<Record<MuxAiErrorCode, PublicErrorMapping>>;

/** The SDK's wording for a failure without a public code: by source, then by type. */
export function genericPublicMessage(error: ClassifiedError): string {
  const retry = error.retryable ? TRY_AGAIN : "";
  switch (error.source) {
    case MUX_AI_ERROR_SOURCES.REQUEST:
      return MUX_AI_ERROR_GENERIC_MESSAGES.request;
    case MUX_AI_ERROR_SOURCES.ASSET:
      return `${MUX_AI_ERROR_GENERIC_MESSAGES.asset}${retry}`;
    case MUX_AI_ERROR_SOURCES.ACCOUNT:
      return MUX_AI_ERROR_GENERIC_MESSAGES.account;
  }
  switch (error.type) {
    case MUX_AI_ERROR_TYPES.TIMEOUT_ERROR:
      return `${MUX_AI_ERROR_GENERIC_MESSAGES.timeout}${retry}`;
    case MUX_AI_ERROR_TYPES.CAPACITY_ERROR:
      return `${MUX_AI_ERROR_GENERIC_MESSAGES.capacity}${retry}`;
    case MUX_AI_ERROR_TYPES.CONTENT_POLICY_ERROR:
      return MUX_AI_ERROR_GENERIC_MESSAGES.contentPolicy;
    default:
      return error.retryable ? `${MUX_AI_ERROR_GENERIC_MESSAGES.unavailable}${TRY_AGAIN}` : MUX_AI_ERROR_GENERIC_MESSAGES.failed;
  }
}

function allowedFacts(facts: MuxAiErrorFacts | undefined, allowed: readonly string[] | undefined): MuxAiErrorFacts | undefined {
  if (!facts || !allowed?.length) {
    return undefined;
  }
  const picked = Object.fromEntries(allowed.filter(key => facts[key] !== undefined).map(key => [key, facts[key]]));
  return Object.keys(picked).length > 0 ? picked : undefined;
}

/**
 * Builds the end-user view for errors on the shared model ({@link ClassifiedError}):
 * a code with a public mapping keeps its code and allowed facts and renders the
 * mapping's text; anything else renders `genericMessage`. Never includes the error's
 * own `message`. Consumers build one with their own mappings (which may include the
 * SDK's) and their own generic wording.
 */
export function createPublicErrorView<TType extends string, TCode extends string>(config: {
  mappings: Readonly<Partial<Record<TCode, PublicErrorMapping>>>;
  genericMessage: (error: ClassifiedError<TType, TCode>) => string;
}): (error: ClassifiedError<TType, TCode>) => PublicError<TType, TCode> {
  return (error) => {
    const mapping: PublicErrorMapping | undefined = error.code ? config.mappings[error.code] : undefined;
    if (!mapping) {
      return { type: error.type, message: config.genericMessage(error), retryable: error.retryable };
    }
    const facts = allowedFacts(error.facts, mapping.facts);
    return {
      type: error.type,
      code: error.code,
      message: typeof mapping.message === "string" ? mapping.message : mapping.message(facts ?? {}, error),
      retryable: error.retryable,
      ...(facts && { facts }),
    };
  };
}

/** The end-user view of a `MuxAiError`, with the SDK's public mappings and generic wording. */
export const toPublicError: (error: ClassifiedError<MuxAiErrorType, MuxAiErrorCode>) => MuxAiPublicError = createPublicErrorView<MuxAiErrorType, MuxAiErrorCode>({
  mappings: MUX_AI_ERROR_PUBLIC_MAPPINGS,
  genericMessage: genericPublicMessage,
});
