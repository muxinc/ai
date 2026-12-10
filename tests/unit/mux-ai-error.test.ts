import { describe, expect, it, vi } from "vitest";

import { dependencyError } from "../../src/lib/dependency-error.ts";
import type { MuxAiErrorInit } from "../../src/lib/mux-ai-error.ts";
import { assertNever, internalError, MUX_AI_ERROR_CATALOG, MUX_AI_ERROR_TYPE_VALUES, MuxAiError, stepAttemptsExhaustedError, stripUrlQueries, wrapError } from "../../src/lib/mux-ai-error.ts";

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

/**
 * A classification with no code. Sites can't raise one, but an error revived from an older
 * SDK's record can have none, so the defaults that apply without a catalog entry still matter.
 */
function uncoded(init: object): MuxAiErrorInit {
  return init as MuxAiErrorInit;
}

describe("muxAiError", () => {
  it("takes type, source and dependency from a code's catalog entry", () => {
    const error = new MuxAiError("Generated text was empty", { code: "model_output_missing", type: "processing_error", source: "upstream", dependency: "ai_provider", facts: { call: "generate_text", provider: "openai" } });

    expect(error).toMatchObject({
      type: "processing_error",
      source: "upstream",
      dependency: "ai_provider",
      code: "model_output_missing",
      facts: { call: "generate_text", provider: "openai" },
      // The catalog entry keeps model-output failures fatal and not resubmittable, as before.
      retryable: false,
      transient: false,
      name: "FatalError",
    });
  });

  it("derives transient and retryable from the classification unless the site overrides them", () => {
    expect(new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 503 } }))).toMatchObject({ transient: true, retryable: true });
    expect(new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 400 } }))).toMatchObject({ transient: false, retryable: true });
    // No status: the dependency reported the failure, so a step retry would find it again.
    expect(new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video" }))).toMatchObject({ transient: false, retryable: true });
    expect(new MuxAiError("x", uncoded({ type: "timeout_error", source: "upstream", dependency: "mux_video", facts: { status: 400 } }))).toMatchObject({ transient: false, retryable: true });
    expect(new MuxAiError("x", uncoded({ type: "validation_error", source: "request" }))).toMatchObject({ transient: false, retryable: false });
    expect(new MuxAiError("x", uncoded({ type: "server_error", source: "internal" }))).toMatchObject({ transient: false, retryable: false });
    // A site override wins, e.g. a create call that isn't idempotent.
    expect(new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 503 }, transient: false }))).toMatchObject({ transient: false, retryable: true, name: "FatalError" });
  });

  it("keeps a transient error retryable even if a site says otherwise", () => {
    const error = new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 503 }, retryable: false }));
    expect(error).toMatchObject({ transient: true, retryable: true });
  });

  it("lets a code's catalog entry override the defaults", () => {
    // `upstream` with a 503 would be transient and retryable by rule.
    expect(new MuxAiError("x", { code: "model_output_invalid", type: "processing_error", source: "upstream", dependency: "ai_provider", facts: { status: 503 } })).toMatchObject({ source: "upstream", transient: false, retryable: false });
  });

  it("never step-retries a failure the dependency reported", () => {
    expect(new MuxAiError("x", { code: "static_rendition_failed", type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 503 } })).toMatchObject({ transient: false, retryable: false, name: "FatalError" });
    expect(new MuxAiError("x", { code: "dubbing_failed", type: "processing_error", source: "upstream", dependency: "ai_provider", facts: { status: 503 } })).toMatchObject({ transient: false, retryable: true, name: "FatalError" });
  });

  it("is named FatalError only when it is not transient", () => {
    expect(new MuxAiError("x", uncoded({ type: "processing_error", source: "upstream", dependency: "mux_video", facts: { status: 503 } })).name).toBe("Error");
    expect(new MuxAiError("x", uncoded({ type: "server_error", source: "internal" })).name).toBe("FatalError");
  });

  it("keeps the raw cause local and a bounded, scrubbed summary for transport", () => {
    const inner = Object.assign(new Error("connect ECONNREFUSED"), { status: 503 });
    const outer = new Error("fetch failed", { cause: inner });
    const error = new MuxAiError("Failed to fetch VTT", { code: "dependency_response_failed", type: "processing_error", source: "upstream", dependency: "mux_video", cause: outer });

    expect(error.cause).toBe(outer);
    expect(error.causes).toEqual([
      { name: "Error", message: "fetch failed" },
      { name: "Error", message: "connect ECONNREFUSED", status: 503 },
    ]);
    expect(Object.keys(error)).not.toContain("cause");
    expect(Object.keys(error)).not.toContain("causes");
  });

  it("has a catalog whose entries use listed types", () => {
    for (const entry of Object.values(MUX_AI_ERROR_CATALOG)) {
      expect(MUX_AI_ERROR_TYPE_VALUES).toContain(entry.type);
    }
  });

  it("names the dependency of every upstream code, or has the site name it", () => {
    const missing = Object.entries(MUX_AI_ERROR_CATALOG)
      .filter(([, entry]: [string, { source: string; dependency?: string; siteDependency?: true }]) => entry.source === "upstream" && !entry.dependency && !entry.siteDependency)
      .map(([code]) => code);

    expect(missing).toEqual([]);
  });
});

describe("dependencyError", () => {
  it("step-retries a call that got no response", () => {
    expect(dependencyError("x", { dependency: "mux_video", call: "get_asset" })).toMatchObject({ source: "upstream", transient: true, retryable: true, name: "Error" });
    expect(dependencyError("x", { dependency: "mux_video", call: "get_asset", timedOut: true })).toMatchObject({ type: "timeout_error", transient: true });
  });

  it("doesn't step-retry a call that may have taken effect, or one the dependency rejected", () => {
    expect(dependencyError("x", { dependency: "mux_video", call: "create_track", idempotent: false })).toMatchObject({ transient: false, retryable: true });
    expect(dependencyError("x", { dependency: "mux_video", call: "get_asset", status: 404, notFoundSource: "asset" })).toMatchObject({ source: "asset", transient: false, retryable: false });
  });
});

describe("wrapError", () => {
  it("passes a classified error through, merging facts with its own winning", () => {
    const original = new MuxAiError("Mux returned 404", { code: "asset_resource_not_found", type: "validation_error", source: "asset", dependency: "mux_video", facts: { call: "fetch_vtt", status: 404 } });

    const error = thrown(() => wrapError(original, "Failed to fetch VTT content", { call: "outer", trackId: "trk_1" }));

    expect(error).toBe(original);
    expect(original.facts).toEqual({ call: "fetch_vtt", status: 404, trackId: "trk_1" });
  });

  it("codes anything else workflow_failure_unclassified, keeping usage and the cause", () => {
    const raw = Object.assign(new Error("Unexpected token"), { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });

    const error = thrown(() => wrapError(raw, "Failed to parse output", { call: "parse" })) as MuxAiError;

    expect(MuxAiError.is(error)).toBe(true);
    expect(error).toMatchObject({
      code: "workflow_failure_unclassified",
      type: "server_error",
      source: "internal",
      transient: false,
      retryable: false,
      facts: { call: "parse" },
      causes: [{ name: "Error", message: "Unexpected token" }],
    });
    expect(error.usage).toMatchObject({ totalTokens: 12 });
    expect(error.cause).toBe(raw);
  });

  it("strips URL query strings (signed tokens) from the detail and the cause summary", () => {
    const raw = new Error("Failed to download https://image.mux.com/abc/storyboard.png?token=SECRET_JWT: 403 Forbidden");

    const error = thrown(() => wrapError(raw, "Failed to analyze")) as MuxAiError;

    expect(error.message).not.toContain("SECRET_JWT");
    expect(JSON.stringify(error.causes)).not.toContain("SECRET_JWT");
  });

  it("suppresses a suspected prompt leak in the detail", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const raw = new Error("Failed to parse: <role>You are a helpful assistant</role>");

    const error = thrown(() => wrapError(raw, "Failed to parse output")) as MuxAiError;

    expect(error.message).not.toContain("You are a helpful assistant");
    warn.mockRestore();
  });
});

describe("a step that used up its attempts with no cause", () => {
  // Built as Workflow DevKit 5.2 builds it: `Step "<name>" exceeded max retries (<n> <retry|retries>)`.
  function exhausted(retries: number, cause?: unknown) {
    const error = Object.assign(new Error(`Step "step//./src/workflows/translate-captions//translateCaptionTrack" exceeded max retries (${retries} ${retries === 1 ? "retry" : "retries"})`), { name: "FatalError", fatal: true });
    return cause === undefined ? error : Object.assign(error, { cause });
  }

  it("is step_attempts_exhausted, naming the step and the retries made, from wrapError", () => {
    const error = thrown(() => wrapError(exhausted(3), "Failed to translate VTT", { provider: "openai" }));

    expect(error).toMatchObject({
      code: "step_attempts_exhausted",
      type: "server_error",
      source: "internal",
      transient: false,
      retryable: false,
      facts: { provider: "openai", step: "step//./src/workflows/translate-captions//translateCaptionTrack", retries: 3 },
    });
  });

  it("reads the singular form, and a plain object revived from another realm", () => {
    expect(stepAttemptsExhaustedError(exhausted(1))?.facts).toMatchObject({ retries: 1 });
    const revived = { name: "FatalError", message: exhausted(2).message };
    expect(stepAttemptsExhaustedError(revived)).toMatchObject({ code: "step_attempts_exhausted", facts: { retries: 2 } });
  });

  it("isn't matched when the error carries a cause, which is classified instead", () => {
    expect(stepAttemptsExhaustedError(exhausted(3, new Error("socket hang up")))).toBeUndefined();
    expect(thrown(() => wrapError(exhausted(3, new Error("socket hang up")), "Failed"))).toMatchObject({ code: "workflow_failure_unclassified" });
  });

  it("isn't matched for other messages", () => {
    expect(stepAttemptsExhaustedError(new Error("Step \"x\" failed after 3 retries: boom"))).toBeUndefined();
    expect(stepAttemptsExhaustedError("Step \"x\" exceeded max retries (3 retries)")).toBeUndefined();
  });
});

describe("internalError and assertNever", () => {
  it("builds an internal server error", () => {
    expect(internalError("bad state", "unreachable_state", { step: "plan" })).toMatchObject({ code: "unreachable_state", type: "server_error", source: "internal", facts: { step: "plan" } });
  });

  it("throws an internal error for an unexpected value", () => {
    const error = thrown(() => assertNever("x" as never, "phase"));

    expect(MuxAiError.is(error)).toBe(true);
    expect(error).toMatchObject({ code: "unreachable_state", type: "server_error", source: "internal", facts: { what: "phase", value: "x" } });
  });
});

describe("stripUrlQueries", () => {
  it("drops the query and fragment, keeping the host and path", () => {
    expect(stripUrlQueries("GET https://image.mux.com/abc/storyboard.png?token=SECRET: 403 Forbidden"))
      .toBe("GET https://image.mux.com/abc/storyboard.png?… 403 Forbidden");
    expect(stripUrlQueries("see https://stream.mux.com/abc.m3u8#t=10")).toBe("see https://stream.mux.com/abc.m3u8?…");
  });

  it("drops credentials", () => {
    expect(stripUrlQueries("PUT https://AKIAEXAMPLE:s3cr3t@bucket.s3.amazonaws.com/key failed"))
      .toBe("PUT https://bucket.s3.amazonaws.com/key failed");
  });

  it("leaves a URL with nothing to drop as it is", () => {
    expect(stripUrlQueries("fetch https://api.mux.com failed")).toBe("fetch https://api.mux.com failed");
  });

  it("still drops the query of a URL it can't parse", () => {
    expect(stripUrlQueries("bad https://[::1?token=x")).toBe("bad https://[::1?…");
  });
});

describe("assertNever facts", () => {
  const thrown = (value: unknown, what?: string) => {
    try {
      assertNever(value as never, what);
    } catch (error) {
      return error as MuxAiError;
    }
    throw new Error("assertNever returned");
  };

  it("records what was unexpected and the value", () => {
    expect(thrown("x", "phase")).toMatchObject({ type: "server_error", source: "internal", facts: { what: "phase", value: "x" } });
    expect(thrown(3).facts).toEqual({ what: "value", value: 3 });
  });

  it("bounds a long string and records anything else by its type", () => {
    expect(thrown("a".repeat(500)).facts.value).toHaveLength(100);
    expect(thrown({ secret: "token" }).facts).toEqual({ what: "value", value: "<object>" });
    expect(thrown(undefined).facts.value).toBe("<undefined>");
  });
});
