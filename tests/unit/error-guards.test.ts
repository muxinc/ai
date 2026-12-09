import { describe, expect, it } from "vitest";

import { classifiedErrorOf, isWorkflowControlFlowError, throwIfWorkflowControlFlow } from "../../src/lib/error-guards.ts";
import { MuxAiError, wrapError } from "../../src/lib/mux-ai-error.ts";
import { getErrorTokenUsage, rethrowWithTokenUsage } from "../../src/lib/token-usage.ts";

/** What Workflow DevKit throws into the workflow once a step's last attempt fails. */
function retriesExhausted(cause: unknown, message = "Step \"step//summarize\" failed after 3 retries: Provider unavailable") {
  return Object.assign(new Error(message), { name: "FatalError", fatal: true, cause });
}

function transientFailure() {
  return Object.assign(new MuxAiError("Provider unavailable", {
    code: "provider_unavailable",
    type: "capacity_error",
    source: "upstream",
    dependency: "ai_provider",
    facts: { call: "summarize", status: 503 },
  }), { usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 } });
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("classifiedErrorOf", () => {
  it("returns a classified error itself, including a non-transient one named FatalError", () => {
    const fatal = new MuxAiError("Bad request", { code: "invalid_parameter", type: "validation_error", source: "request", cause: transientFailure() });
    expect(fatal.name).toBe("FatalError");
    expect(classifiedErrorOf(fatal)).toBe(fatal);
  });

  it("returns the classified error inside Workflow DevKit's retries-exhausted wrapper, whatever its message", () => {
    const failure = transientFailure();
    expect(classifiedErrorOf(retriesExhausted(failure))).toBe(failure);
    expect(classifiedErrorOf(retriesExhausted(failure, "Step \"x\" exceeded max retries (3 retries)"))).toBe(failure);
  });

  it("finds a classified error further down any cause chain", () => {
    const failure = transientFailure();
    const nested = Object.assign(new Error("outer"), { cause: Object.assign(new Error("middle"), { cause: failure }) });
    expect(classifiedErrorOf(nested)).toBe(failure);
  });

  it("returns undefined with no classified error in the chain, a cycle, a chain past its depth, or a non-object", () => {
    const cyclic = new Error("a");
    Object.assign(cyclic, { cause: Object.assign(new Error("b"), { cause: cyclic }) });
    let deep: unknown = transientFailure();
    for (let i = 0; i < 5; i += 1) {
      deep = Object.assign(new Error(`level ${i}`), { cause: deep });
    }
    for (const value of [retriesExhausted(new Error("socket hang up")), cyclic, deep, "text", undefined, null]) {
      expect(classifiedErrorOf(value)).toBeUndefined();
    }
  });
});

describe("a step's error after Workflow DevKit wrapped it", () => {
  it("wrapError rethrows the classified error, with the site's facts merged in", () => {
    const failure = transientFailure();
    const error = thrown(() => wrapError(retriesExhausted(failure), "Failed to summarize", { assetId: "asset_1" }));
    expect(error).toBe(failure);
    expect(error).toMatchObject({ code: "provider_unavailable", type: "capacity_error", facts: { call: "summarize", status: 503, assetId: "asset_1" } });
  });

  it("rethrowWithTokenUsage rethrows the classified error with the collected usage added", () => {
    const failure = transientFailure();
    const error = thrown(() => rethrowWithTokenUsage(retriesExhausted(failure), [{ inputTokens: 100, outputTokens: 10, totalTokens: 110 }]));
    expect(error).toBe(failure);
    expect(error).toMatchObject({ code: "provider_unavailable", usage: { inputTokens: 140, outputTokens: 12, totalTokens: 152 } });
  });

  it("rethrowWithTokenUsage classifies a retries-exhausted wrapper with no cause, keeping the collected usage", () => {
    const outer = Object.assign(new Error("Step \"step//requestThumbnailModeration\" exceeded max retries (3 retries)"), { name: "FatalError", fatal: true });
    const error = thrown(() => rethrowWithTokenUsage(outer, [{ inputTokens: 8, outputTokens: 2, totalTokens: 10 }]));
    expect(error).toBeInstanceOf(MuxAiError);
    expect(error).toMatchObject({
      code: "step_attempts_exhausted",
      type: "server_error",
      source: "internal",
      transient: false,
      retryable: false,
      facts: { step: "step//requestThumbnailModeration", retries: 3 },
      usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
    });
    expect((error as MuxAiError).cause).toBe(outer);
  });

  it("rethrowWithTokenUsage rethrows any other unclassified error unchanged", () => {
    const outer = new Error("socket hang up");
    expect(thrown(() => rethrowWithTokenUsage(outer, []))).toBe(outer);
  });

  it("getErrorTokenUsage reads the usage the step's error carries", () => {
    expect(getErrorTokenUsage(retriesExhausted(transientFailure()))).toEqual({ inputTokens: 40, outputTokens: 2, totalTokens: 42 });
  });

  it("rethrowWithTokenUsage counts an outer error's own usage, not the classified error's inside it", () => {
    // 100 tokens on the outer error, 42 on the classified error inside it, 10 already collected.
    const outer = Object.assign(retriesExhausted(transientFailure()), { usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 } });
    const error = thrown(() => rethrowWithTokenUsage(outer, [{ inputTokens: 8, outputTokens: 2, totalTokens: 10 }]));
    expect(error).toMatchObject({ code: "provider_unavailable", usage: { inputTokens: 98, outputTokens: 12, totalTokens: 110 } });
  });

  it("wrapError carries an outer error's own usage onto the classified error it rethrows", () => {
    const outer = Object.assign(retriesExhausted(transientFailure()), { usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 } });
    const error = thrown(() => wrapError(outer, "Failed to summarize"));
    expect(error).toMatchObject({ code: "provider_unavailable", usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 } });
  });

  it("wrapError keeps the classified error's own usage when the outer error has none", () => {
    const error = thrown(() => wrapError(retriesExhausted(transientFailure()), "Failed to summarize"));
    expect(error).toMatchObject({ usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 } });
  });

  it("an unclassified step failure is still wrapped as this code's own failure", () => {
    const error = thrown(() => wrapError(retriesExhausted(new Error("socket hang up")), "Failed to summarize"));
    expect(error).toMatchObject({ type: "server_error", source: "internal" });
  });
});

/** As Workflow DevKit rejects a step's promise when a replay diverges. */
function replayDivergence() {
  return Object.assign(new Error("Replay divergence: step created but not found in invocation queue"), { name: "ReplayDivergenceError" });
}

describe("getErrorTokenUsage", () => {
  it("reads the error's own usage before the classified error inside it", () => {
    const outer = Object.assign(retriesExhausted(transientFailure()), { usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8 } });
    expect(getErrorTokenUsage(outer)).toEqual({ inputTokens: 7, outputTokens: 1, totalTokens: 8 });
  });

  it("falls back to the classified error's usage when the error has none of its own", () => {
    expect(getErrorTokenUsage(retriesExhausted(transientFailure()))).toEqual({ inputTokens: 40, outputTokens: 2, totalTokens: 42 });
  });

  it("returns undefined when neither has usage", () => {
    expect(getErrorTokenUsage(retriesExhausted(new Error("socket hang up")))).toBeUndefined();
    expect(getErrorTokenUsage("text")).toBeUndefined();
  });
});

describe("isWorkflowControlFlowError", () => {
  it("matches Workflow DevKit's control-flow errors by name, from any realm", () => {
    expect(isWorkflowControlFlowError(replayDivergence())).toBe(true);
    expect(isWorkflowControlFlowError({ name: "WorkflowSuspension", message: "1 step has not been run yet" })).toBe(true);
  });

  it("matches nothing else, including WDK's other errors and classified ones", () => {
    for (const value of [new Error("boom"), retriesExhausted(transientFailure()), transientFailure(), { name: 1 }, "ReplayDivergenceError", undefined, null]) {
      expect(isWorkflowControlFlowError(value)).toBe(false);
    }
  });
});

describe("throwIfWorkflowControlFlow", () => {
  it("rethrows each of Workflow DevKit's control-flow errors unchanged", () => {
    const suspension = { name: "WorkflowSuspension", message: "1 step has not been run yet" };
    // Another realm's class: an Error subclass this realm doesn't know, matched by name.
    const otherRealm = new (class ReplayDivergenceError extends Error {})("Replay divergence");
    Object.defineProperty(otherRealm, "name", { value: "ReplayDivergenceError" });
    for (const controlFlow of [replayDivergence(), suspension, otherRealm]) {
      expect(thrown(() => throwIfWorkflowControlFlow(controlFlow))).toBe(controlFlow);
    }
  });

  it("returns for ordinary, classified and wrapped errors and for non-errors", () => {
    for (const value of [new Error("boom"), transientFailure(), retriesExhausted(transientFailure()), "ReplayDivergenceError", undefined, null]) {
      expect(throwIfWorkflowControlFlow(value)).toBeUndefined();
    }
  });
});

describe("workflow DevKit's control flow", () => {
  it("passes through wrapError untouched", () => {
    const divergence = replayDivergence();
    expect(thrown(() => wrapError(divergence, "Failed to summarize", { call: "summarize" }))).toBe(divergence);
    expect(divergence).not.toHaveProperty("facts");
  });

  it("passes through rethrowWithTokenUsage without usage attached", () => {
    const divergence = replayDivergence();
    expect(thrown(() => rethrowWithTokenUsage(divergence, [{ inputTokens: 10, outputTokens: 1, totalTokens: 11 }]))).toBe(divergence);
    expect(divergence).not.toHaveProperty("usage");
  });
});
