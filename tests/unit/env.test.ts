import { afterEach, describe, expect, it, vi } from "vitest";

import { reloadEnv } from "../../src/env";

describe("the MUX_AI_PROMPT_CANARY setting", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    reloadEnv();
  });

  function exitsOnReload(value: string): boolean {
    vi.stubEnv("MUX_AI_PROMPT_CANARY", value);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    try {
      reloadEnv();
    } catch {
      // The mocked exit stops the reload.
    }
    return exit.mock.calls.length > 0;
  }

  it("accepts a canary that keeps 16 characters after normalization", () => {
    expect(exitsOnReload("canary-0123456789abcdef")).toBe(false);
  });

  it("rejects a canary that normalizes to fewer than 16 characters", () => {
    expect(exitsOnReload(`canary${"​".repeat(12)}`)).toBe(true);
  });
});
