/**
 * Workflow Crypto
 *
 * Provides AES-256-GCM encryption for securely passing credentials to workflows.
 * Encrypted payloads are JSON-serializable and include version/algorithm metadata
 * for forward compatibility.
 */

import { gcm } from "@noble/ciphers/aes.js";

import { internalError, MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";

const BASE64_CHUNK_SIZE = 0x8000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Uint8Array(256);
  table.fill(255);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

// Encryption parameters (AES-256-GCM with standard IV/tag sizes)
const WORKFLOW_ENCRYPTION_VERSION = 1;
const WORKFLOW_ENCRYPTION_ALGORITHM = "aes-256-gcm" as const;
const IV_LENGTH_BYTES = 12; // 96-bit IV per NIST recommendation for GCM
const AUTH_TAG_LENGTH_BYTES = 16; // 128-bit authentication tag

/**
 * Structure of an encrypted payload (all fields are base64-encoded where applicable).
 *
 * The optional `kid` (key ID) field supports key rotation scenarios:
 * - Include a `kid` when encrypting to identify which key was used
 * - On decryption, read `payload.kid` to look up the correct key
 * - Keys should be invalidated/deleted after rotation, not kept indefinitely
 *
 * Security notes:
 * - `kid` is stored in plaintext (not encrypted) - don't put sensitive data in it
 * - Tampering with `kid` doesn't weaken security - wrong key = decryption fails
 */
export interface EncryptedPayload {
  v: typeof WORKFLOW_ENCRYPTION_VERSION;
  alg: typeof WORKFLOW_ENCRYPTION_ALGORITHM;
  kid?: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Branded type that preserves the original type information for decryption */
export type Encrypted<T> = EncryptedPayload & { __type?: T };

function getWebCrypto(): NonNullable<typeof globalThis.crypto> {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== "function") {
    throw internalError("Web Crypto API is required in workflow functions.", MUX_AI_ERROR_CODES.RUNTIME_UNSUPPORTED, { missing: "web_crypto" });
  }
  return webCrypto;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return "";
  }
  const btoaImpl = typeof globalThis.btoa === "function" ? globalThis.btoa.bind(globalThis) : undefined;
  if (btoaImpl) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
      const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
      binary += String.fromCharCode(...chunk);
    }
    return btoaImpl(binary);
  }

  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    output += BASE64_ALPHABET[(triple >> 18) & 63];
    output += BASE64_ALPHABET[(triple >> 12) & 63];
    output += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63] : "=";
    output += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 63] : "=";
  }
  return output;
}

function normalizeBase64Input(value: string): string {
  const cleaned = value
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  // Pad with '=' to make the length a multiple of 4 (required by standard base64).
  // When cleaned is empty, length is 0 and 0 % 4 === 0, so it passes through unchanged.
  return cleaned?.length % 4 === 0 ? cleaned : cleaned + "=".repeat(4 - (cleaned.length % 4));
}

/** Why a base64 value couldn't be decoded. */
type Base64Problem = "missing" | "not_base64" | "empty";

/** Decodes standard or URL-safe base64, or names why it can't. */
function decodeBase64(value: string): Uint8Array | Base64Problem {
  if (!value) {
    return "missing";
  }
  const normalized = normalizeBase64Input(value);
  const atobImpl = typeof globalThis.atob === "function" ? globalThis.atob.bind(globalThis) : undefined;
  if (atobImpl) {
    let binary: string;
    try {
      binary = atobImpl(normalized);
    } catch {
      return "not_base64";
    }
    if (!binary) {
      return "empty";
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  if (normalized.length % 4 !== 0) {
    return "not_base64";
  }

  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  const outputLength = (normalized.length / 4) * 3 - padding;
  const bytes = new Uint8Array(outputLength);
  let offset = 0;

  for (let i = 0; i < normalized.length; i += 4) {
    const c0 = normalized.charCodeAt(i);
    const c1 = normalized.charCodeAt(i + 1);
    const c2 = normalized.charCodeAt(i + 2);
    const c3 = normalized.charCodeAt(i + 3);

    if (c0 === 61 || c1 === 61) {
      return "not_base64";
    }

    const n0 = BASE64_LOOKUP[c0] ?? 255;
    const n1 = BASE64_LOOKUP[c1] ?? 255;
    const n2 = c2 === 61 ? 0 : (BASE64_LOOKUP[c2] ?? 255);
    const n3 = c3 === 61 ? 0 : (BASE64_LOOKUP[c3] ?? 255);

    if (n0 === 255 || n1 === 255 || n2 === 255 || n3 === 255) {
      return "not_base64";
    }

    const triple = (n0 << 18) | (n1 << 12) | (n2 << 6) | n3;
    bytes[offset++] = (triple >> 16) & 0xFF;
    if (c2 !== 61) {
      bytes[offset++] = (triple >> 8) & 0xFF;
    }
    if (c3 !== 61) {
      bytes[offset++] = triple & 0xFF;
    }
  }

  if (!bytes.length) {
    return "empty";
  }

  return bytes;
}

type PayloadUnreadableReason = "malformed" | "unsupported_version" | "unsupported_algorithm" | "decrypt_failed" | "not_json";

/**
 * An encrypted payload that can't be read: malformed, from an unsupported version or
 * algorithm, encrypted with another key or tampered with, or not JSON once decrypted.
 * The service running the SDK produced it, so it's `internal`. Never the payload's contents.
 */
function encryptedPayloadUnreadableError(message: string, reason: PayloadUnreadableReason, facts: Record<string, string> = {}, cause?: unknown): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.ENCRYPTED_PAYLOAD_UNREADABLE,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts: { reason, ...facts },
    cause,
  });
}

/**
 * A workflow secret key the SDK can't use: missing, not base64, or not 32 bytes. The service
 * running the SDK supplies it, so it's `internal`. Never the key itself.
 */
export function workflowSecretKeyInvalidError(message: string, facts: { reason: "missing" | "not_base64" | "empty" | "wrong_length"; length?: number; setting?: string }): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.WORKFLOW_SECRET_KEY_INVALID,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts,
  });
}

/** Decodes one of an encrypted payload's base64 fields. */
function payloadBase64ToBytes(value: string, field: "iv" | "tag" | "ciphertext"): Uint8Array {
  const decoded = decodeBase64(value);
  if (typeof decoded === "string") {
    throw encryptedPayloadUnreadableError(`Invalid encrypted payload: ${field} is ${decoded.replace("_", " ")}.`, "malformed", { field, problem: decoded });
  }
  return decoded;
}

/** Converts key to bytes and validates it's exactly 32 bytes (256 bits) */
function normalizeKey(key: Uint8Array | string): Uint8Array {
  let keyBytes: Uint8Array;
  if (typeof key === "string") {
    const decoded = decodeBase64(key);
    if (typeof decoded === "string") {
      throw workflowSecretKeyInvalidError(`Invalid workflow secret key: ${decoded.replace("_", " ")}. Expected 32-byte base64 value.`, { reason: decoded });
    }
    keyBytes = decoded;
  } else {
    keyBytes = new Uint8Array(key);
  }

  if (keyBytes.length !== 32) {
    throw workflowSecretKeyInvalidError(`Invalid workflow secret key: expected 32 bytes, got ${keyBytes.length}.`, { reason: "wrong_length", length: keyBytes.length });
  }

  return keyBytes;
}

/** Type guard to check if a value is a valid encrypted payload structure */
export function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as EncryptedPayload;
  return (
    payload.v === WORKFLOW_ENCRYPTION_VERSION &&
    payload.alg === WORKFLOW_ENCRYPTION_ALGORITHM &&
    typeof payload.iv === "string" &&
    typeof payload.tag === "string" &&
    typeof payload.ciphertext === "string"
  );
}

/** Validates payload structure and cryptographic parameters before decryption */
function assertEncryptedPayload(payload: EncryptedPayload): void {
  if (payload.v !== WORKFLOW_ENCRYPTION_VERSION) {
    throw encryptedPayloadUnreadableError("Invalid encrypted payload: unsupported version.", "unsupported_version");
  }

  if (payload.alg !== WORKFLOW_ENCRYPTION_ALGORITHM) {
    throw encryptedPayloadUnreadableError("Invalid encrypted payload: unsupported algorithm.", "unsupported_algorithm");
  }

  const iv = payloadBase64ToBytes(payload.iv, "iv");
  const tag = payloadBase64ToBytes(payload.tag, "tag");

  if (iv.length !== IV_LENGTH_BYTES) {
    throw encryptedPayloadUnreadableError("Invalid encrypted payload: iv length mismatch.", "malformed", { field: "iv", problem: "wrong_length" });
  }

  if (tag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw encryptedPayloadUnreadableError("Invalid encrypted payload: tag length mismatch.", "malformed", { field: "tag", problem: "wrong_length" });
  }

  payloadBase64ToBytes(payload.ciphertext, "ciphertext");
}

/**
 * Encrypts a value for secure transport to a workflow.
 *
 * @param value - Any JSON-serializable value (typically WorkflowCredentials)
 * @param key - 32-byte secret key (base64 string or Uint8Array)
 * @param keyId - Optional key identifier for rotation support (stored in plaintext)
 * @returns Encrypted payload with metadata, safe to pass through untrusted channels
 */
export async function encryptForWorkflow<T>(
  value: T,
  key: Uint8Array | string,
  keyId?: string,
): Promise<Encrypted<T>> {
  const keyBytes = normalizeKey(key);
  const webCrypto = getWebCrypto();
  const iv = new Uint8Array(IV_LENGTH_BYTES);
  webCrypto.getRandomValues(iv); // Fresh IV for each encryption

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new MuxAiError("Failed to serialize value for encryption.", {
      code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "value", reason: "invalid_format", format: "a JSON-serializable value", inputs: ["value"] },
      cause: error,
    });
  }

  const encoder = new TextEncoder();
  const plaintext = encoder.encode(serialized);
  const encryptedBytes = gcm(keyBytes, iv).encrypt(plaintext);
  const tag = encryptedBytes.slice(encryptedBytes.length - AUTH_TAG_LENGTH_BYTES);
  const ciphertext = encryptedBytes.slice(0, encryptedBytes.length - AUTH_TAG_LENGTH_BYTES);

  return {
    v: WORKFLOW_ENCRYPTION_VERSION,
    alg: WORKFLOW_ENCRYPTION_ALGORITHM,
    ...(keyId !== undefined && { kid: keyId }),
    iv: bytesToBase64(iv),
    tag: bytesToBase64(tag),
    ciphertext: bytesToBase64(ciphertext),
  };
}

/**
 * Decrypts and deserializes a workflow payload.
 *
 * @param payload - Encrypted payload from `encryptForWorkflow`
 * @param key - Same 32-byte secret key used for encryption
 * @returns The original decrypted value
 * @throws If payload is invalid, tampered with, or key is wrong
 */
export async function decryptFromWorkflow<T>(
  payload: EncryptedPayload,
  key: Uint8Array | string,
): Promise<T> {
  if (!isEncryptedPayload(payload)) {
    const candidate = (typeof payload === "object" && payload !== null ? payload : {}) as Partial<Record<"v" | "alg", unknown>>;
    const reason = candidate.v !== undefined && candidate.v !== WORKFLOW_ENCRYPTION_VERSION ?
      "unsupported_version" :
      candidate.alg !== undefined && candidate.alg !== WORKFLOW_ENCRYPTION_ALGORITHM ? "unsupported_algorithm" : "malformed";
    throw encryptedPayloadUnreadableError("Invalid encrypted payload.", reason);
  }

  assertEncryptedPayload(payload);

  const keyBytes = normalizeKey(key);
  const iv = payloadBase64ToBytes(payload.iv, "iv");
  const tag = payloadBase64ToBytes(payload.tag, "tag");
  const ciphertext = payloadBase64ToBytes(payload.ciphertext, "ciphertext");

  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);

  let plaintext: Uint8Array;
  try {
    plaintext = gcm(keyBytes, iv).decrypt(combined);
  } catch (error) {
    // AES-GCM can't tell a different key from a tampered payload.
    throw encryptedPayloadUnreadableError("Failed to decrypt workflow payload: wrong key or tampered payload.", "decrypt_failed", {}, error);
  }

  try {
    const decoder = new TextDecoder();
    return JSON.parse(decoder.decode(plaintext)) as T;
  } catch {
    // No cause: the parse error quotes the decrypted text, which may be credentials.
    throw encryptedPayloadUnreadableError("Failed to parse decrypted payload.", "not_json");
  }
}
