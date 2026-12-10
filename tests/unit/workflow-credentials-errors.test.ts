import { Buffer } from "node:buffer";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_WORKFLOW_SECRET_KEY = Buffer.alloc(32, 7).toString("base64");

/** A configuration failure of the service running the SDK: internal, and never step-retried. */
const CONFIGURATION = { type: "server_error", source: "internal", retryable: false, transient: false };

async function importCredentials() {
  return import("../../src/lib/workflow-credentials");
}

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  // The environment needs Mux credentials or a workflow secret key; each test removes what it checks.
  vi.stubEnv("MUX_TOKEN_ID", "test-token-id");
  vi.stubEnv("MUX_TOKEN_SECRET", "test-token-secret");
  vi.stubEnv("MUX_AI_WORKFLOW_SECRET_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("workflow credential errors", () => {
  it("codes encrypted credentials without a secret key as workflow_secret_key_invalid, naming the setting", async () => {
    const { encryptForWorkflow } = await import("../../src/lib/workflow-crypto");
    const encrypted = await encryptForWorkflow({ muxTokenId: "id", muxTokenSecret: "secret" }, TEST_WORKFLOW_SECRET_KEY);
    const { resolveWorkflowCredentials } = await importCredentials();

    await expect(resolveWorkflowCredentials(encrypted)).rejects.toMatchObject({
      code: "workflow_secret_key_invalid",
      ...CONFIGURATION,
      facts: { reason: "missing", setting: "MUX_AI_WORKFLOW_SECRET_KEY" },
    });
  });

  it("passes an unreadable payload's own classification through", async () => {
    vi.stubEnv("MUX_AI_WORKFLOW_SECRET_KEY", TEST_WORKFLOW_SECRET_KEY);
    const { encryptForWorkflow } = await import("../../src/lib/workflow-crypto");
    const encrypted = await encryptForWorkflow({ muxTokenId: "id" }, Buffer.alloc(32, 9));
    const { resolveWorkflowCredentials } = await importCredentials();

    await expect(resolveWorkflowCredentials(encrypted)).rejects.toMatchObject({
      code: "encrypted_payload_unreadable",
      ...CONFIGURATION,
      facts: { reason: "decrypt_failed" },
    });
  });

  it("codes plaintext credentials where they must be encrypted as workflow_credentials_unencrypted", async () => {
    vi.stubEnv("MUX_AI_WORKFLOW_SECRET_KEY", TEST_WORKFLOW_SECRET_KEY);
    const { resolveWorkflowCredentials } = await importCredentials();

    await expect(resolveWorkflowCredentials({ muxTokenId: "id", muxTokenSecret: "secret" })).rejects.toMatchObject({
      code: "workflow_credentials_unencrypted",
      ...CONFIGURATION,
    });
  });

  it("codes missing Mux credentials as mux_credentials_missing, naming settings only", async () => {
    vi.stubEnv("MUX_TOKEN_ID", "");
    vi.stubEnv("MUX_TOKEN_SECRET", "");
    vi.stubEnv("MUX_AI_WORKFLOW_SECRET_KEY", TEST_WORKFLOW_SECRET_KEY);
    const { resolveMuxClient } = await importCredentials();

    const error = await resolveMuxClient().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "mux_credentials_missing", ...CONFIGURATION, facts: { reason: "missing" } });
    expect((error as { facts: { settings: string[] } }).facts.settings).toEqual(["muxTokenId", "muxTokenSecret", "MUX_TOKEN_ID", "MUX_TOKEN_SECRET"]);
  });

  it("codes a token ID without its secret as incomplete Mux credentials, never echoing the token", async () => {
    const { resolveMuxClient } = await importCredentials();

    const error = await resolveMuxClient({ muxTokenId: "token-id-value" }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "mux_credentials_missing", ...CONFIGURATION, facts: { reason: "incomplete" } });
    expect(JSON.stringify((error as { facts: unknown }).facts)).not.toContain("token-id-value");
  });

  it("codes a credentials provider that returns a non-object as the service's configuration, never public", async () => {
    const { resolveWorkflowCredentials, setWorkflowCredentialsProvider } = await importCredentials();
    setWorkflowCredentialsProvider(() => "not credentials" as never);

    const error = await resolveWorkflowCredentials(undefined).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "workflow_credentials_provider_invalid", ...CONFIGURATION, facts: { returnedType: "string" } });
    const { toPublicError } = await import("../../src/lib/public-error");
    expect(toPublicError(error as never)).not.toHaveProperty("code");
  });

  it("names the setting for an environment key that is set but unusable", async () => {
    vi.stubEnv("MUX_AI_WORKFLOW_SECRET_KEY", Buffer.alloc(16, 7).toString("base64"));
    const { encryptForWorkflow } = await import("../../src/lib/workflow-crypto");
    const encrypted = await encryptForWorkflow({ muxTokenId: "id" }, TEST_WORKFLOW_SECRET_KEY);
    const { resolveWorkflowCredentials } = await importCredentials();

    await expect(resolveWorkflowCredentials(encrypted)).rejects.toMatchObject({
      code: "workflow_secret_key_invalid",
      ...CONFIGURATION,
      facts: { reason: "wrong_length", length: 16, setting: "MUX_AI_WORKFLOW_SECRET_KEY" },
    });
  });

  it("raises a missing Web Crypto API as an internal error", async () => {
    vi.stubGlobal("crypto", undefined);
    const { encryptForWorkflow } = await import("../../src/lib/workflow-crypto");

    await expect(encryptForWorkflow({ value: 1 }, TEST_WORKFLOW_SECRET_KEY)).rejects.toMatchObject({
      ...CONFIGURATION,
      facts: { missing: "web_crypto" },
    });
  });
});
