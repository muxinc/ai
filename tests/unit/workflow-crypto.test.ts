import { Buffer } from "node:buffer";

import { gcm } from "@noble/ciphers/aes.js";
import { describe, expect, it } from "vitest";

import { decryptFromWorkflow, encryptForWorkflow } from "../../src/lib/workflow-crypto";

describe("workflow crypto helpers", () => {
  it("round-trips encrypt/decrypt payloads", async () => {
    const key = Buffer.alloc(32, 7);
    const payload = { muxTokenId: "id", muxTokenSecret: "secret", provider: "openai" };

    const encrypted = await encryptForWorkflow(payload, key);
    const decrypted = await decryptFromWorkflow<typeof payload>(encrypted, key);

    expect(decrypted).toEqual(payload);
  });

  it("fails to decrypt with the wrong key", async () => {
    const key = Buffer.alloc(32, 1);
    const wrongKey = Buffer.alloc(32, 2);

    const encrypted = await encryptForWorkflow({ value: "secret" }, key);

    await expect(decryptFromWorkflow(encrypted, wrongKey)).rejects.toMatchObject({
      code: "encrypted_payload_unreadable",
      type: "server_error",
      source: "internal",
      retryable: false,
      transient: false,
      facts: { reason: "decrypt_failed" },
    });
  });

  it("keeps decrypted text that isn't JSON out of the error and its causes", async () => {
    const key = Buffer.alloc(32, 4);
    const iv = Buffer.alloc(12, 5);
    const sealed = gcm(key, iv).encrypt(new TextEncoder().encode("token=plaintext-secret"));
    const encrypted = {
      ...await encryptForWorkflow({ value: 1 }, key),
      iv: iv.toString("base64"),
      ciphertext: Buffer.from(sealed.subarray(0, -16)).toString("base64"),
      tag: Buffer.from(sealed.subarray(-16)).toString("base64"),
    };

    const error = await decryptFromWorkflow(encrypted, key).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "encrypted_payload_unreadable", facts: { reason: "not_json" } });
    expect(JSON.stringify(error)).not.toContain("plaintext-secret");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it("rejects malformed payloads", async () => {
    const key = Buffer.alloc(32, 3);
    const malformed = {
      v: 1,
      alg: "aes-256-gcm",
      iv: "bad",
      tag: "bad",
      ciphertext: "bad",
    } as const;

    await expect(decryptFromWorkflow(malformed, key)).rejects.toMatchObject({ code: "encrypted_payload_unreadable", facts: { reason: "malformed" } });
  });

  it("rejects a value it can't serialize as the caller's input", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(encryptForWorkflow(circular, Buffer.alloc(32, 1))).rejects.toMatchObject({
      code: "invalid_parameter",
      type: "validation_error",
      source: "request",
      facts: { parameter: "value", reason: "invalid_format" },
    });
  });

  it("keeps the key and payload out of facts", async () => {
    const key = Buffer.alloc(32, 1);
    const encrypted = await encryptForWorkflow({ value: "secret" }, key);

    const error = await decryptFromWorkflow(encrypted, Buffer.alloc(32, 2)).catch((caught: unknown) => caught);

    expect(JSON.stringify((error as { facts?: unknown }).facts)).not.toContain(encrypted.ciphertext);
    expect(JSON.stringify((error as { facts?: unknown }).facts)).not.toContain(key.toString("base64"));
  });

  describe("secret key validation errors", () => {
    const validPayload = {
      v: 1 as const,
      alg: "aes-256-gcm" as const,
      iv: "AAAAAAAAAAAAAAAA", // 12 bytes
      tag: "AAAAAAAAAAAAAAAAAAAAAA==", // 16 bytes
      ciphertext: "AAAA",
    };
    const keyError = (facts: Record<string, unknown>) => ({
      code: "workflow_secret_key_invalid",
      type: "server_error",
      source: "internal",
      retryable: false,
      transient: false,
      facts,
    });

    it.each([
      ["an empty key", "", { reason: "missing" }],
      ["a key that isn't base64", "not-valid-base64!!!", { reason: "not_base64" }],
      ["a key that is too short", Buffer.alloc(16, 1).toString("base64"), { reason: "wrong_length", length: 16 }],
      ["a key that is too long", Buffer.alloc(64, 1).toString("base64"), { reason: "wrong_length", length: 64 }],
    ])("rejects %s on encrypt", async (_label, key, facts) => {
      await expect(encryptForWorkflow({ test: true }, key)).rejects.toMatchObject(keyError(facts));
    });

    it("rejects an empty key on decrypt", async () => {
      await expect(decryptFromWorkflow(validPayload, "")).rejects.toMatchObject(keyError({ reason: "missing" }));
    });
  });

  describe("encrypted payload validation errors", () => {
    const validKey = Buffer.alloc(32, 1);
    const payloadWith = (fields: Record<string, unknown>) => ({
      v: 1 as const,
      alg: "aes-256-gcm" as const,
      iv: "AAAAAAAAAAAAAAAA",
      tag: "AAAAAAAAAAAAAAAAAAAAAA==",
      ciphertext: "AAAA",
      ...fields,
    });

    it.each([
      ["a missing iv", { iv: "" }, { reason: "malformed", field: "iv", problem: "missing" }],
      ["an iv that isn't base64", { iv: "not-valid!!!" }, { reason: "malformed", field: "iv", problem: "not_base64" }],
      ["an iv of the wrong length", { iv: "AAAA" }, { reason: "malformed", field: "iv", problem: "wrong_length" }],
      ["a missing tag", { tag: "" }, { reason: "malformed", field: "tag", problem: "missing" }],
      ["a tag that isn't base64", { tag: "!!!invalid!!!" }, { reason: "malformed", field: "tag", problem: "not_base64" }],
      ["a tag of the wrong length", { tag: "AAAA" }, { reason: "malformed", field: "tag", problem: "wrong_length" }],
      ["a missing ciphertext", { ciphertext: "" }, { reason: "malformed", field: "ciphertext", problem: "missing" }],
      ["a ciphertext that isn't base64", { ciphertext: "!!!bad!!!" }, { reason: "malformed", field: "ciphertext", problem: "not_base64" }],
      ["an unsupported version", { v: 2 }, { reason: "unsupported_version" }],
      ["an unsupported algorithm", { alg: "aes-128-gcm" }, { reason: "unsupported_algorithm" }],
    ])("rejects a payload with %s", async (_label, fields, facts) => {
      await expect(decryptFromWorkflow(payloadWith(fields) as never, validKey)).rejects.toMatchObject({
        code: "encrypted_payload_unreadable",
        type: "server_error",
        source: "internal",
        retryable: false,
        facts,
      });
    });
  });

  describe("key ID (kid) support", () => {
    it("includes kid in payload when provided", async () => {
      const key = Buffer.alloc(32, 4);
      const payload = { secret: "value" };

      const encrypted = await encryptForWorkflow(payload, key, "key-2026-01");

      expect(encrypted.kid).toBe("key-2026-01");
    });

    it("omits kid from payload when not provided", async () => {
      const key = Buffer.alloc(32, 5);
      const payload = { secret: "value" };

      const encrypted = await encryptForWorkflow(payload, key);

      expect(encrypted.kid).toBeUndefined();
      expect("kid" in encrypted).toBe(false);
    });

    it("round-trips with kid intact", async () => {
      const key = Buffer.alloc(32, 6);
      const payload = { muxTokenId: "id", muxTokenSecret: "secret" };

      const encrypted = await encryptForWorkflow(payload, key, "rotation-key-v2");
      const decrypted = await decryptFromWorkflow<typeof payload>(encrypted, key);

      expect(encrypted.kid).toBe("rotation-key-v2");
      expect(decrypted).toEqual(payload);
    });

    it("allows empty string as kid", async () => {
      const key = Buffer.alloc(32, 8);
      const payload = { value: "test" };

      const encrypted = await encryptForWorkflow(payload, key, "");

      expect(encrypted.kid).toBe("");
    });

    it("decrypts payloads without kid (backwards compatibility)", async () => {
      const key = Buffer.alloc(32, 9);
      const payload = { legacy: "data" };

      // Simulate a legacy payload without kid
      const encrypted = await encryptForWorkflow(payload, key);
      expect(encrypted.kid).toBeUndefined();

      const decrypted = await decryptFromWorkflow<typeof payload>(encrypted, key);
      expect(decrypted).toEqual(payload);
    });
  });
});
