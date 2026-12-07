import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("workflow", () => ({ getStepMetadata: vi.fn() }));
vi.mock("../../src/env", () => ({ default: { MUX_TOKEN_ID: "token-id", MUX_TOKEN_SECRET: "token-secret" } }));

const { getStepMetadata } = await import("workflow");
const { resolveMuxClient } = await import("../../src/lib/workflow-credentials");

beforeEach(() => {
  vi.mocked(getStepMetadata).mockReset();
});

describe("the Mux client's own retries", () => {
  it("are off inside a Workflow DevKit step, where the step retries", async () => {
    vi.mocked(getStepMetadata).mockReturnValue({ attempt: 1, stepName: "step//@mux/ai//createTrack" } as ReturnType<typeof getStepMetadata>);

    const client = await (await resolveMuxClient()).createClient();

    expect(client.maxRetries).toBe(0);
  });

  it("stay at the client's default outside a step, where nothing else retries", async () => {
    vi.mocked(getStepMetadata).mockImplementation(() => {
      throw new Error("getStepMetadata() can only be called inside a step function");
    });

    const client = await (await resolveMuxClient()).createClient();

    expect(client.maxRetries).toBe(2);
  });
});
