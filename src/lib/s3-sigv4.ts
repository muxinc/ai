import env from "../env.ts";

import { internalError, MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";
import { s3NoResponseError, s3ResponseError } from "./storage-errors.ts";

const AWS4_ALGORITHM = "AWS4-HMAC-SHA256";
const AWS4_REQUEST_TERMINATOR = "aws4_request";
const AWS4_SERVICE = "s3";

// Env flags for endpoint hardening.
// - S3_ALLOWED_ENDPOINT_HOSTS="s3.amazonaws.com,*.r2.cloudflarestorage.com"
//   restricts requests to explicit hostnames / wildcard suffixes.
const S3_ALLOWED_ENDPOINT_PATTERNS = parseEndpointAllowlist(
  env.S3_ALLOWED_ENDPOINT_HOSTS,
);

interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

interface S3Target {
  endpoint: string;
  region: string;
  bucket: string;
  key: string;
}

export interface PutObjectOptions extends S3Target, S3Credentials {
  body: string | Uint8Array;
  contentType?: string;
}

export interface PresignGetObjectOptions extends S3Target, S3Credentials {
  expiresInSeconds?: number;
  responseContentType?: string;
  responseContentDisposition?: string;
}

function getCrypto() {
  const webCrypto = globalThis.crypto as any;
  if (!webCrypto?.subtle) {
    throw internalError("Web Crypto API is required for S3 signing.", MUX_AI_ERROR_CODES.RUNTIME_UNSUPPORTED, { missing: "web_crypto" });
  }

  return webCrypto;
}

const textEncoder = new TextEncoder();

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? textEncoder.encode(value) : value;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const digest = await getCrypto().subtle.digest("SHA-256", toBytes(value));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256Raw(key: Uint8Array, value: string): Promise<Uint8Array> {
  const cryptoKey = await getCrypto().subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await getCrypto().subtle.sign("HMAC", cryptoKey, textEncoder.encode(value));
  return new Uint8Array(signature);
}

async function deriveSigningKey(
  secretAccessKey: string,
  shortDate: string,
  region: string,
): Promise<Uint8Array> {
  const kDate = await hmacSha256Raw(textEncoder.encode(`AWS4${secretAccessKey}`), shortDate);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, AWS4_SERVICE);
  return hmacSha256Raw(kService, AWS4_REQUEST_TERMINATOR);
}

function formatAmzDate(date = new Date()): { amzDate: string; shortDate: string } {
  const iso = date.toISOString(); // always UTC
  const shortDate = iso.slice(0, 10).replace(/-/g, "");
  const amzDate = `${iso.slice(0, 19).replace(/[-:]/g, "")}Z`;
  return { amzDate, shortDate };
}

function encodeRFC3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char: string) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodePath(path: string): string {
  return path.split("/").map(segment => encodeRFC3986(segment)).join("/");
}

/**
 * An S3 endpoint the SDK won't use: the service running the SDK configured it, so it's
 * `internal`, like a missing one. The endpoint stays out of facts and the message, since a
 * URL can carry credentials.
 */
function storageEndpointError(message: string, reason: "endpoint_invalid" | "endpoint_insecure" | "endpoint_not_allowed", cause?: unknown): MuxAiError {
  return new MuxAiError(message, {
    code: MUX_AI_ERROR_CODES.STORAGE_NOT_CONFIGURED,
    type: MUX_AI_ERROR_TYPES.SERVER_ERROR,
    source: MUX_AI_ERROR_SOURCES.INTERNAL,
    facts: { reason, settings: reason === "endpoint_not_allowed" ? ["S3_ALLOWED_ENDPOINT_HOSTS", "S3_ENDPOINT"] : ["S3_ENDPOINT"] },
    cause,
  });
}

function normalizeEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw storageEndpointError("Invalid S3 endpoint: not a URL.", "endpoint_invalid", error);
  }

  if (url.search || url.hash) {
    throw storageEndpointError("S3 endpoint must not include query params or hash fragments.", "endpoint_invalid");
  }

  enforceEndpointPolicy(url);

  return url;
}

function parseEndpointAllowlist(allowlist: string | undefined): string[] {
  if (!allowlist) {
    return [];
  }

  return allowlist
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

function hostnameMatchesPattern(hostname: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }

  return hostname === pattern;
}

function enforceEndpointPolicy(url: URL): void {
  const hostname = url.hostname.toLowerCase();

  // Enforce secure transport for all S3 uploads/signing flows.
  if (url.protocol !== "https:") {
    throw storageEndpointError(`Insecure S3 endpoint protocol "${url.protocol}" is not allowed. Use HTTPS.`, "endpoint_insecure");
  }

  // Optional allowlist enforcement to prevent exfiltration/SSRF-like endpoint misuse.
  // When unset, behavior remains backward compatible (any host allowed).
  if (
    S3_ALLOWED_ENDPOINT_PATTERNS.length > 0 &&
    !S3_ALLOWED_ENDPOINT_PATTERNS.some(pattern => hostnameMatchesPattern(hostname, pattern))
  ) {
    throw storageEndpointError("S3 endpoint host is not in S3_ALLOWED_ENDPOINT_HOSTS.", "endpoint_not_allowed");
  }
}

function buildCanonicalUri(endpoint: URL, bucket: string, key: string): string {
  const endpointPath =
    endpoint.pathname === "/" ? "" : encodePath(endpoint.pathname.replace(/\/+$/, ""));
  const encodedBucket = encodeRFC3986(bucket);
  const encodedKey = encodePath(key);

  return `${endpointPath}/${encodedBucket}/${encodedKey}`;
}

function buildCanonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map(key => `${encodeRFC3986(key)}=${encodeRFC3986(params[key])}`)
    .join("&");
}

async function signString(
  secretAccessKey: string,
  shortDate: string,
  region: string,
  value: string,
): Promise<string> {
  const signingKey = await deriveSigningKey(secretAccessKey, shortDate, region);
  const signatureBytes = await hmacSha256Raw(signingKey, value);
  return bytesToHex(signatureBytes);
}

function buildCredentialScope(shortDate: string, region: string): string {
  return `${shortDate}/${region}/${AWS4_SERVICE}/${AWS4_REQUEST_TERMINATOR}`;
}

export async function putObjectToS3({
  accessKeyId,
  secretAccessKey,
  endpoint,
  region,
  bucket,
  key,
  body,
  contentType,
}: PutObjectOptions): Promise<void> {
  const resolvedEndpoint = normalizeEndpoint(endpoint);
  const canonicalUri = buildCanonicalUri(resolvedEndpoint, bucket, key);
  const host = resolvedEndpoint.host;
  const normalizedContentType = contentType?.trim();
  const { amzDate, shortDate } = formatAmzDate();
  const payloadHash = await sha256Hex(body);

  const signingHeaders = [
    ["host", host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
    ...(normalizedContentType ? [["content-type", normalizedContentType] as const] : []),
  ].sort(([a], [b]) => a.localeCompare(b));
  const canonicalHeaders = signingHeaders.map(([name, value]) => `${name}:${value}`).join("\n");
  const signedHeaders = signingHeaders.map(([name]) => name).join(";");
  const canonicalRequest = [
    "PUT",
    canonicalUri,
    "",
    `${canonicalHeaders}\n`,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const credentialScope = buildCredentialScope(shortDate, region);
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const signature = await signString(secretAccessKey, shortDate, region, stringToSign);
  const authorization = `${AWS4_ALGORITHM} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const requestUrl = `${resolvedEndpoint.origin}${canonicalUri}`;

  let response: Response;
  try {
    response = await fetch(requestUrl, {
      method: "PUT",
      headers: {
        "Authorization": authorization,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        ...(normalizedContentType ? { "content-type": normalizedContentType } : {}),
      },
      body,
    });
  } catch (error) {
    throw s3NoResponseError("S3 PUT got no response", "put_object", error);
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    const detail = errorBody ? ` ${errorBody}` : "";
    const message = `S3 PUT failed (${response.status} ${response.statusText}).${detail}`;
    // S3's body can carry signed URLs, so it stays out of the message and reaches the
    // record only through the scrubbed cause summary.
    throw s3ResponseError(`S3 PUT failed (${response.status} ${response.statusText}).`, "put_object", response, errorBody, undefined, new Error(message));
  }
}

export async function createPresignedGetUrl({
  accessKeyId,
  secretAccessKey,
  endpoint,
  region,
  bucket,
  key,
  expiresInSeconds = 3600,
  responseContentType,
  responseContentDisposition,
}: PresignGetObjectOptions): Promise<string> {
  const resolvedEndpoint = normalizeEndpoint(endpoint);
  const canonicalUri = buildCanonicalUri(resolvedEndpoint, bucket, key);
  const host = resolvedEndpoint.host;
  const { amzDate, shortDate } = formatAmzDate();
  const credentialScope = buildCredentialScope(shortDate, region);
  const signedHeaders = "host";
  const queryParams = {
    "X-Amz-Algorithm": AWS4_ALGORITHM,
    "X-Amz-Credential": `${accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": `${expiresInSeconds}`,
    "X-Amz-SignedHeaders": signedHeaders,
    ...(responseContentType ? { "response-content-type": responseContentType } : {}),
    ...(responseContentDisposition ? { "response-content-disposition": responseContentDisposition } : {}),
  };
  const canonicalQuery = buildCanonicalQuery(queryParams);
  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const signature = await signString(secretAccessKey, shortDate, region, stringToSign);
  const queryWithSignature = `${canonicalQuery}&X-Amz-Signature=${signature}`;

  return `${resolvedEndpoint.origin}${canonicalUri}?${queryWithSignature}`;
}
