import { describe, expect, it, vi } from "vitest";

import type { RepairPlan } from "../../src/workflows/index.ts";
import { applyTextRepair, planTextRepair, repairJsonSchema, runTextRepairLoop } from "../../src/workflows/index.ts";

describe("bounded text repair", () => {
  it("does not call a model for content already within the cap", async () => {
    const generate = vi.fn();
    const result = await runTextRepairLoop({ content: "Fits.", limits: [{ unit: "characters", value: 5 }], generate });
    expect(result.status).toBe("valid");
    expect(generate).not.toHaveBeenCalled();
  });

  it("does not accept an empty draft merely because its length fits", async () => {
    const generate = vi.fn();
    expect(await runTextRepairLoop({ content: "  ", limits: [{ unit: "characters", value: 100 }], generate })).toMatchObject({ status: "failed", outcome: "empty_draft" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("preserves untouched text and exact blank-line separators", () => {
    const content = `Keep.\r\n \r\n${"Long text ".repeat(20)}`;
    const plan = planTextRepair(content, [{ unit: "characters", value: 170 }])!;
    expect(plan.spans).toHaveLength(1);
    expect(applyTextRepair(content, plan, { [plan.spans[0].id]: "Short." })).toEqual({ accepted: true, content: "Keep.\r\n \r\nShort." });
  });

  it("spreads cuts when one paragraph would require extreme compression", () => {
    const content = `${"a ".repeat(50)}\n\n${"b ".repeat(50)}\n\n${"c ".repeat(50)}`;
    const plan = planTextRepair(content, [{ unit: "words", value: 120 }])!;
    expect(plan.spans).toHaveLength(3);
    expect(plan.spans.every(span => span.budgets[0].value >= 35)).toBe(true);
  });

  it.each([
    { content: `${"long ".repeat(100)}\n\nEnd.`, limits: [{ unit: "words" as const, value: 10 }] },
    { content: `${"x".repeat(1000)}\n\nY`, limits: [{ unit: "characters" as const, value: 100 }] },
    { content: `${"long ".repeat(100)}\n\n😀`, limits: [{ unit: "words" as const, value: 10 }, { unit: "characters" as const, value: 100 }] },
  ])("repairs large overshoots with short or zero-word sibling paragraphs ($limits)", async ({ content, limits }) => {
    const generate = vi.fn(async (_plan: RepairPlan) => ({ replacements: { p_0: "Brief.", p_2: content.split("\n\n")[1] }, elapsedMs: 1 }));
    const result = await runTextRepairLoop({ content, limits, generate });
    expect(result.status).toBe("valid");
    expect(generate).toHaveBeenCalledTimes(1);
    const plan = generate.mock.calls[0][0];
    expect(plan.spans).toHaveLength(2);
    expect(plan.spans.every(span => span.budgets.every(budget => budget.value >= 1))).toBe(true);
    for (const [index, limit] of limits.entries())
      expect(plan.spans.reduce((sum, span) => sum + span.budgets[index].value, 0)).toBeLessThanOrEqual(limit.value);
  });

  it("uses SDK word segmentation for hyphenated text and code points for emoji", async () => {
    const noCall = vi.fn();
    expect((await runTextRepairLoop({ content: "😀😀", limits: [{ unit: "characters", value: 2 }], generate: noCall })).status).toBe("valid");
    expect(noCall).not.toHaveBeenCalled();
    expect(planTextRepair("state-of-the-art video workflow", [{ unit: "words", value: 5 }])).not.toBeNull();
  });

  it("repairs emoji-only text under simultaneous word and character caps", async () => {
    const result = await runTextRepairLoop({
      content: "😀".repeat(20),
      limits: [{ unit: "words", value: 5 }, { unit: "characters", value: 10 }],
      generate: async () => ({ replacements: { p_0: "😀".repeat(5) }, elapsedMs: 1 }),
    });
    expect(result.status).toBe("valid");
    if (result.status === "valid")
      expect(result.content).toBe("😀".repeat(5));
  });

  it("restricts edit fields without forcing truncated prose through a character pattern", () => {
    const plan = planTextRepair("Long content ".repeat(30), [{ unit: "characters", value: 280 }])!;
    const schema = repairJsonSchema(plan);
    expect(schema.required).toEqual(["p_0"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.p_0).toEqual({ type: "string" });
    expect(plan.spans[0].budgets).toEqual([{ unit: "characters", value: 270 }]);
  });

  it("rejects unexpected IDs, stale plans, blank text and escaped or new paragraphs", () => {
    const content = "Long content ".repeat(30);
    const plan = planTextRepair(content, [{ unit: "characters", value: 280 }])!;
    for (const [replacements, code] of [
      [null, "invalid_object"],
      [{}, "span_ids"],
      [{ p_0: "short", other: "extra" }, "span_ids"],
      [{ p_0: "" }, "empty_replacement"],
      [{ p_0: "x\\ny" }, "literal_escapes"],
      [{ p_0: "x\n\ny" }, "split_paragraph"],
    ] as const) {
      expect(applyTextRepair(content, plan, replacements)).toMatchObject({ accepted: false, code });
    }
    expect(applyTextRepair("Changed.", plan, { p_0: "Short." })).toMatchObject({ accepted: false, code: "stale_plan" });
  });

  it("preserves Markdown and existing literal escapes in repaired paragraphs", () => {
    const content = `# Guide\r\n \r\n${String.raw`Use \n and \r with **care**. `}${"Long explanation. ".repeat(30)}`;
    const plan = planTextRepair(content, [{ unit: "characters", value: 450 }])!;
    expect(plan.spans).toHaveLength(1);
    const replacement = String.raw`- Keep **care** when using \n and \r.`;
    expect(applyTextRepair(content, plan, { p_2: replacement })).toEqual({ accepted: true, content: `# Guide\r\n \r\n${replacement}` });
    expect(applyTextRepair(content, plan, { p_2: replacement + String.raw`\n` }).accepted).toBe(false);
  });

  it("checks protected terms in edited spans even when they occur elsewhere", () => {
    const content = `Mux.\n\nMux ${"long ".repeat(30)}`;
    const plan = planTextRepair(content, [{ unit: "characters", value: 150 }], ["Mux", "absent"])!;
    expect(plan.protectedTerms).toEqual(["Mux"]);
    expect(applyTextRepair(content, plan, { [plan.spans[0].id]: "Short." })).toMatchObject({ accepted: false, code: "protected_term" });
  });

  it("validates both limits before returning an assembled output", async () => {
    const generate = vi.fn(async () => ({ replacements: { p_0: "state-of-the-art video workflow" }, elapsedMs: 1 }));
    const result = await runTextRepairLoop({ content: "long ".repeat(30), limits: [{ unit: "words", value: 5 }, { unit: "characters", value: 100 }], generate });
    expect(result).toMatchObject({ status: "failed", outcome: "exhausted" });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result).not.toHaveProperty("content");
    // Each applied repair records the limit it still missed.
    expect(result.attempts.map(attempt => attempt.overLimit)).toEqual([
      { limit: { unit: "words", value: 5 }, actual: 6 },
      { limit: { unit: "words", value: 5 }, actual: 6 },
    ]);
  });

  it.each([
    { content: "x".repeat(200), replacement: "Short words.", limits: [{ unit: "words" as const, value: 5 }, { unit: "characters" as const, value: 100 }] },
    { content: "a b c d e f", replacement: "One longer replacement.", limits: [{ unit: "words" as const, value: 5 }, { unit: "characters" as const, value: 100 }] },
  ])("accepts a repair meeting every cap even when the other unit grows ($replacement)", async ({ content, replacement, limits }) => {
    const generate = vi.fn(async () => ({ replacements: { p_0: replacement }, usage: { tokens: 12 }, elapsedMs: 1 }));
    const result = await runTextRepairLoop({ content, limits, generate, maxAttempts: 1 });
    expect(result).toMatchObject({ status: "valid", content: replacement });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.attempts[0].call.usage).toEqual({ tokens: 12 });
  });

  it("replans a smaller candidate and retains usage for each bounded attempt", async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce({ replacements: { p_0: "x".repeat(110) }, usage: { tokens: 20 }, elapsedMs: 1 })
      .mockResolvedValueOnce({ replacements: { p_0: "Short." }, usage: { tokens: 10 }, elapsedMs: 1 });
    const result = await runTextRepairLoop({ content: "x".repeat(200), limits: [{ unit: "characters", value: 100 }], generate });
    expect(result).toMatchObject({ status: "valid", content: "Short." });
    expect(result.attempts.map(attempt => attempt.call.usage)).toEqual([{ tokens: 20 }, { tokens: 10 }]);
    expect(generate.mock.calls[1][0].spans[0].text).toHaveLength(110);
  });

  it("gives the model each paragraph's measured length alongside its budget", () => {
    const plan = planTextRepair("word ".repeat(30).trim(), [{ unit: "words", value: 20 }, { unit: "characters", value: 400 }])!;
    expect(plan.spans[0].lengths).toEqual([{ unit: "words", value: 30 }, { unit: "characters", value: 149 }]);
  });

  it("asks the second call to cut what the first call's replacements overshot their budgets by", async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce({ replacements: { p_0: "word ".repeat(22).trim() }, elapsedMs: 1 })
      .mockResolvedValueOnce({ replacements: { p_0: "word ".repeat(14).trim() }, elapsedMs: 1 });
    const result = await runTextRepairLoop({ content: "word ".repeat(30).trim(), limits: [{ unit: "words", value: 20 }], generate });
    expect(result.status).toBe("valid");
    // 20 words less 2 of headroom; then the first reply's 4 words over its budget of 18 come off too.
    expect(generate.mock.calls.map(([plan]) => plan.spans[0].budgets[0].value)).toEqual([18, 14]);
  });

  it("plans the second call without the extra cut when it would leave no feasible budget", async () => {
    const generate = vi.fn(async (_plan: RepairPlan) => ({ replacements: { p_0: "a b c d e f" }, elapsedMs: 1 }));
    const result = await runTextRepairLoop({ content: "a b c d e f", limits: [{ unit: "words", value: 3 }], generate });
    expect(result).toMatchObject({ status: "failed", outcome: "exhausted" });
    expect(generate.mock.calls.map(([plan]) => plan.spans[0].budgets[0].value)).toEqual([3, 3]);
  });

  it("doesn't carry a miss from replacements that were discarded for growing another unit", async () => {
    const generate = vi.fn(async (_plan: RepairPlan) => ({ replacements: { p_0: "wordyyyy ".repeat(22).trim() }, elapsedMs: 1 }));
    await runTextRepairLoop({ content: "word ".repeat(30).trim(), limits: [{ unit: "words", value: 20 }, { unit: "characters", value: 400 }], generate });
    // The reply grew in characters, so it was discarded and the second plan is the first one again.
    expect(generate.mock.calls.map(([plan]) => plan.spans[0].budgets[0].value)).toEqual([18, 18]);
  });

  it("carries the net miss, not the gross overshoot, when replacements miss in both directions", async () => {
    // Two 20-word paragraphs, cap 30, budgets 13 and 13. The first reply is 8 words over its
    // budget and the second 3 under: 31 words. The net miss is 5, capped at the 1 word still
    // over plus 3 of headroom, so the next plan keeps 4 more words free, not the gross 8.
    const content = `${"word ".repeat(20).trim()}\n\n${"word ".repeat(20).trim()}`;
    const limits = [{ unit: "words" as const, value: 30 }];
    const generate = vi.fn(async (plan: RepairPlan) => ({
      replacements: Object.fromEntries(plan.spans.map((span, index) => [span.id, "word ".repeat(span.budgets[0].value + (index === 0 ? 8 : -3)).trim()])),
      elapsedMs: 1,
    }));
    const result = await runTextRepairLoop({ content, limits, generate });
    const applied = applyTextRepair(content, result.attempts[0].plan, result.attempts[0].call.replacements as Record<string, string>);
    if (!applied.accepted)
      throw new Error("expected the first reply to be kept");
    const kept = applied.content;
    expect(result.attempts[0].overLimit).toBeDefined();
    expect(generate.mock.calls[1][0]).toEqual(planTextRepair(kept, limits, [], { words: 4 }));
    expect(generate.mock.calls[1][0].spans.map(span => span.budgets[0].value)).toEqual([15, 7]);
  });

  it("ignores a reserve that isn't a finite, positive number", () => {
    const content = "word ".repeat(30).trim();
    const limits = [{ unit: "words" as const, value: 20 }];
    const plain = planTextRepair(content, limits)!;
    expect(planTextRepair(content, limits, [], { words: Number.NaN })).toEqual(plain);
    expect(planTextRepair(content, limits, [], { words: -4 })).toEqual(plain);
  });

  it("stops after provider errors and retains reported failed-call usage", async () => {
    const generate = vi.fn(async () => ({ error: "refusal", usage: { tokens: 12 }, elapsedMs: 1 }));
    const result = await runTextRepairLoop({ content: "x".repeat(200), limits: [{ unit: "characters", value: 100 }], generate });
    expect(result).toMatchObject({ status: "failed", outcome: "call_failed" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.attempts[0].call.usage).toEqual({ tokens: 12 });
  });

  it("rejects unbounded retries and reports impossible budgets without calling a model", async () => {
    const generate = vi.fn();
    await expect(runTextRepairLoop({ content: "x", limits: [{ unit: "characters", value: 1 }], generate, maxAttempts: 3 })).rejects.toThrow("one or two");
    const result = await runTextRepairLoop({ content: "long\n\ntext", limits: [{ unit: "characters", value: 1 }], generate });
    expect(result).toMatchObject({ status: "failed", outcome: "no_plan" });
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("runTextRepairLoop options", () => {
  const generate = vi.fn();

  it.each([0, 3, 1.5])("rejects maxAttempts of %s as the caller's out-of-range option", async (maxAttempts) => {
    await expect(runTextRepairLoop({ content: "Too long.", limits: [{ unit: "characters", value: 5 }], maxAttempts, generate })).rejects.toMatchObject({
      code: "parameter_out_of_range",
      source: "request",
      retryable: false,
      facts: { parameter: "maxAttempts", value: maxAttempts, min: 1, max: 2, integer: true },
    });
  });

  it("rejects an empty limits list as the caller's invalid option", async () => {
    await expect(runTextRepairLoop({ content: "Too long.", limits: [], generate })).rejects.toMatchObject({
      code: "invalid_parameter",
      source: "request",
      facts: { parameter: "limits", reason: "empty" },
    });
  });

  it("names the limit that isn't a positive integer", async () => {
    await expect(runTextRepairLoop({ content: "Too long.", limits: [{ unit: "characters", value: 5 }, { unit: "words", value: 0 }], generate })).rejects.toMatchObject({
      code: "invalid_parameter",
      facts: { parameter: "limits", reason: "not_positive", index: 1 },
    });
    expect(generate).not.toHaveBeenCalled();
  });
});
