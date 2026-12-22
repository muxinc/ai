import { afterEach, describe, expect, it, vi } from "vitest";

describe("optional workflow peer dependency", () => {
  afterEach(() => {
    vi.doUnmock("workflow");
    vi.resetModules();
  });

  it("imports @mux/ai and @mux/ai/workflows without the optional workflow package installed", async () => {
    vi.resetModules();
    vi.doMock("workflow", () => {
      throw Object.assign(new Error("Cannot find package 'workflow'"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    });

    const workflows = await import("../../src/workflows/index.ts");
    const root = await import("../../src/index.ts");

    expect(typeof workflows.translateAudio).toBe("function");
    expect(typeof root.workflows.translateAudio).toBe("function");
  });
});
