import { MUX_AI_ERROR_CODES, MUX_AI_ERROR_SOURCES, MUX_AI_ERROR_TYPES, MuxAiError } from "./mux-ai-error.ts";
import type { TextLengthLimit } from "./text-length.ts";
import { findGenerateTextLengthViolation, measureGenerateTextLength } from "./text-length.ts";

const PARAGRAPH_SEPARATOR = /(\r?\n(?:[\t ]*\r?\n)+)/;
const INVALID_REPLACEMENT = /\r?\n[\t ]*\r?\n/;

function defaultHeadroom(limit: TextLengthLimit) {
  return Math.min(limit.unit === "words" ? 5 : 10, Math.floor(limit.value * 0.1));
}

/** Extra length to keep free below each cap, per unit, on top of the default headroom. */
export type RepairReserve = Partial<Record<TextLengthLimit["unit"], number>>;

export interface RepairSpan {
  id: string;
  text: string;
  /**
   * The paragraph's measured length, one per limit, so the model needn't count. Always set by
   * `planTextRepair()`; optional so plans built by hand stay valid.
   */
  lengths?: TextLengthLimit[];
  budgets: TextLengthLimit[];
}

export interface RepairPlan {
  spans: RepairSpan[];
  protectedTerms: string[];
}

// Preserve separators as well as paragraphs, including CRLF and blank-line spacing.
function split(content: string) {
  return content.split(PARAGRAPH_SEPARATOR);
}

/**
 * Picks the paragraphs to shorten and gives each a budget. `reserve` keeps extra room below
 * each cap: the repair loop passes what a previous call's replacements overshot their budgets by.
 */
export function planTextRepair(content: string, limits: readonly TextLengthLimit[], protectedTerms: readonly string[] = [], reserve: RepairReserve = {}): RepairPlan | null {
  if (!findGenerateTextLengthViolation(content, [...limits]))
    return null;
  const extra = (unit: TextLengthLimit["unit"]) => {
    const value = reserve[unit] ?? 0;
    return Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;
  };
  const headroom = (limit: TextLengthLimit) => defaultHeadroom(limit) + extra(limit.unit);
  const parts = split(content);
  const ranked = parts.map((text, index) => ({ text, index }))
    .filter(span => span.index % 2 === 0 && span.text.trim())
    .sort((a, b) => Math.max(...limits.map(limit => measureGenerateTextLength(b.text, limit.unit) / limit.value)) -
      Math.max(...limits.map(limit => measureGenerateTextLength(a.text, limit.unit) / limit.value)));
  const selected = new Set<number>();
  // Prefer several gentle edits to an extreme cut in one paragraph.
  for (const span of ranked) {
    selected.add(span.index);
    const fixed = parts.map((text, index) => selected.has(index) ? "" : text).join("");
    const gentleEnough = limits.every((limit) => {
      const selectedLength = [...selected].reduce((sum, index) => sum + measureGenerateTextLength(parts[index], limit.unit), 0);
      const allowance = limit.value - measureGenerateTextLength(fixed, limit.unit) - headroom(limit);
      return allowance >= selectedLength * 0.7;
    });
    if (gentleEnough)
      break;
  }
  const fixed = parts.map((text, index) => selected.has(index) ? "" : text).join("");
  const spans = [...selected].sort((a, b) => a - b).map(index => ({
    id: `p_${index}`,
    text: parts[index],
    lengths: limits.map(limit => ({ unit: limit.unit, value: measureGenerateTextLength(parts[index], limit.unit) })),
    budgets: limits.map((limit) => {
      const total = [...selected].reduce((sum, selectedIndex) => sum + measureGenerateTextLength(parts[selectedIndex], limit.unit), 0);
      const allowance = limit.value - measureGenerateTextLength(fixed, limit.unit) - headroom(limit);
      if (allowance < selected.size)
        return { unit: limit.unit, value: 0 };
      // Reserve a positive budget for every span before weighting the remainder.
      // Short or zero-word paragraphs must not make an otherwise feasible plan fail.
      const remaining = allowance - selected.size;
      const length = measureGenerateTextLength(parts[index], limit.unit);
      const share = total === 0 ? remaining / selected.size : length * remaining / total;
      return { unit: limit.unit, value: Math.min(Math.max(1, length), 1 + Math.floor(share)) };
    }),
  }));
  if (!spans.length || spans.some(span => span.budgets.some(budget => budget.value < 1)))
    return null;
  const editedText = spans.map(span => span.text).join("\n\n");
  return { spans, protectedTerms: protectedTerms.filter(term => term.length > 0 && editedText.includes(term)) };
}

// Constrain edit fields, not prose length at decoding: hard character patterns
// produced clipped/garbled endings in the live experiment. Count after assembly.
export function repairJsonSchema(plan: RepairPlan) {
  return {
    type: "object" as const,
    additionalProperties: false,
    required: plan.spans.map(span => span.id),
    properties: Object.fromEntries(plan.spans.map(span => [span.id, { type: "string" as const }])),
  };
}

/** Why a model's paragraph replacements were not applied. */
export type RepairRejectionCode =
  | "invalid_object" |
  "span_ids" |
  "stale_plan" |
  "empty_replacement" |
  "split_paragraph" |
  "literal_escapes" |
  "protected_term";

function rejected(code: RepairRejectionCode, reason: string) {
  return { accepted: false, code, reason } as const;
}

export function applyTextRepair(content: string, plan: RepairPlan, replacements: unknown) {
  if (!replacements || typeof replacements !== "object" || Array.isArray(replacements))
    return rejected("invalid_object", "Invalid replacement object");
  const values = replacements as Record<string, unknown>;
  if (Object.keys(values).length !== plan.spans.length || Object.keys(values).some(key => !plan.spans.some(span => span.id === key)))
    return rejected("span_ids", "Unexpected or missing span IDs");
  const parts = split(content);
  for (const span of plan.spans) {
    const index = Number(span.id.slice(2));
    const replacement = values[span.id];
    if (parts[index] !== span.text)
      return rejected("stale_plan", "Stale repair plan");
    if (typeof replacement !== "string" || !replacement.trim())
      return rejected("empty_replacement", "Empty or incompatible paragraph replacement");
    if (INVALID_REPLACEMENT.test(replacement))
      return rejected("split_paragraph", "Empty or incompatible paragraph replacement");
    if (introducesLiteralEscapes(span.text, replacement))
      return rejected("literal_escapes", "Empty or incompatible paragraph replacement");
    parts[index] = replacement;
  }
  const editedText = plan.spans.map(span => values[span.id]).join("\n\n");
  if (plan.protectedTerms.some(term => !editedText.includes(term)))
    return rejected("protected_term", "Protected term removed from edited spans");
  return { accepted: true, content: parts.join("") } as const;
}

// Literal escapes can be intentional prose or Markdown code. Preserve existing
// sequences, but reject newly introduced double escaping from the model.
function introducesLiteralEscapes(source: string, replacement: string): boolean {
  return [String.raw`\n`, String.raw`\r`].some(sequence =>
    replacement.split(sequence).length > source.split(sequence).length);
}

export interface RepairCall<Usage> {
  replacements?: unknown;
  usage?: Usage;
  elapsedMs: number;
  error?: string;
  /** Original failure, retaining classification/metadata alongside the message. */
  errorCause?: unknown;
}

// Model-agnostic kernel. The caller owns generation, accounting, semantic review,
// and durable step boundaries. A failed candidate is never returned as success.
export interface RepairAttempt<Usage> {
  plan: RepairPlan;
  call: RepairCall<Usage>;
  rejection?: string;
  /** Set with `rejection`: why the replacements were not applied. */
  rejectionCode?: RepairRejectionCode;
  /** Set when the replacements were applied but the text was still over a limit. */
  overLimit?: { limit: TextLengthLimit; actual: number };
}

/** Current repair policy: paragraph edits and at most two generation calls. */
export interface RepairOptions<Usage> {
  content: string;
  limits: TextLengthLimit[];
  protectedTerms?: string[];
  generate: (plan: RepairPlan) => Promise<RepairCall<Usage>>;
  maxAttempts?: number;
}

/**
 * Why a repair failed: an empty draft, no feasible span budget, a failed generation
 * call, or both calls used without bringing the text under its limits.
 */
export type RepairFailureOutcome = "empty_draft" | "no_plan" | "call_failed" | "exhausted";

export type RepairResult<Usage> =
  | { status: "valid"; content: string; attempts: RepairAttempt<Usage>[] } |
  { status: "failed"; attempts: RepairAttempt<Usage>[]; reason: string; outcome?: RepairFailureOutcome };

/** Orchestrates paragraph repair through a caller-supplied generation callback. */
export async function runTextRepairLoop<Usage>(options: RepairOptions<Usage>): Promise<RepairResult<Usage>> {
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2) {
    throw new MuxAiError("Repair is limited to one or two calls", {
      code: MUX_AI_ERROR_CODES.PARAMETER_OUT_OF_RANGE,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "maxAttempts", value: Number.isFinite(maxAttempts) ? maxAttempts : String(maxAttempts), min: 1, max: 2, integer: true },
    });
  }
  if (!options.limits.length) {
    throw new MuxAiError("Repair requires at least one length limit", {
      code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "limits", reason: "empty" },
    });
  }
  const invalidLimit = options.limits.findIndex(limit => !Number.isInteger(limit.value) || limit.value < 1);
  if (invalidLimit !== -1) {
    throw new MuxAiError("Repair requires positive integer length limits", {
      code: MUX_AI_ERROR_CODES.INVALID_PARAMETER,
      type: MUX_AI_ERROR_TYPES.VALIDATION_ERROR,
      source: MUX_AI_ERROR_SOURCES.REQUEST,
      facts: { parameter: "limits", reason: "not_positive", index: invalidLimit },
    });
  }
  let content = options.content;
  const attempts: RepairAttempt<Usage>[] = [];
  if (!content.trim())
    return { status: "failed" as const, attempts, reason: "Empty draft has no substance to preserve", outcome: "empty_draft" };
  // What the last applied call's replacements overshot their budgets by: models that undercount
  // tend to miss by a similar amount again, so the next plan asks for that much more.
  let reserve: RepairReserve = {};
  for (let index = 0; index < maxAttempts; index++) {
    if (!findGenerateTextLengthViolation(content, options.limits))
      return { status: "valid" as const, content, attempts };
    // Too large a reserve can leave no feasible budget; plan without it rather than give up.
    const plan = planTextRepair(content, options.limits, options.protectedTerms, reserve) ??
      planTextRepair(content, options.limits, options.protectedTerms);
    if (!plan)
      return { status: "failed" as const, attempts, reason: "No feasible span budget", outcome: "no_plan" };
    const call = await options.generate(plan);
    const applied = applyTextRepair(content, plan, call.replacements);
    const overLimit = applied.accepted ? findGenerateTextLengthViolation(applied.content, options.limits) : undefined;
    attempts.push({
      plan,
      call,
      ...(!applied.accepted && { rejection: applied.reason, rejectionCode: applied.code }),
      ...(overLimit && { overLimit }),
    });
    // No additional call after a refusal, truncation, timeout, or provider error.
    if (call.error)
      return { status: "failed" as const, attempts, reason: call.error, outcome: "call_failed" };
    if (applied.accepted && !overLimit)
      return { status: "valid" as const, content: applied.content, attempts };
    // Only text that is kept informs the next plan.
    reserve = {};
    if (applied.accepted && options.limits.every(limit => measureGenerateTextLength(applied.content, limit.unit) <= measureGenerateTextLength(content, limit.unit))) {
      reserve = budgetMiss(plan, call.replacements as Record<string, string>, applied.content, options.limits);
      content = applied.content;
    }
  }
  return !findGenerateTextLengthViolation(content, options.limits) ?
      { status: "valid" as const, content, attempts } :
      { status: "failed" as const, attempts, reason: "Repair budget exhausted without a valid output", outcome: "exhausted" };
}

/**
 * For each unit the kept text is still over its cap in: how far the replacements went over
 * their spans' budgets in total, net of spans that came in under, and at most how far the text
 * is still over plus the default headroom. A unit that already fit can grow without being a miss.
 */
function budgetMiss(plan: RepairPlan, replacements: Record<string, string>, content: string, limits: readonly TextLengthLimit[]): RepairReserve {
  const miss: RepairReserve = {};
  for (const limit of limits) {
    const over = measureGenerateTextLength(content, limit.unit) - limit.value;
    if (over <= 0)
      continue;
    const net = plan.spans.reduce((sum, span) => {
      const budget = span.budgets.find(candidate => candidate.unit === limit.unit);
      return budget ? sum + measureGenerateTextLength(replacements[span.id], limit.unit) - budget.value : sum;
    }, 0);
    if (net > 0)
      miss[limit.unit] = Math.min(net, over + defaultHeadroom(limit));
  }
  return miss;
}

/**
 * The plan as sent to a model: every span with its measured `lengths`, which the repair prompt
 * relies on, filled in for a plan built without them.
 */
export function withMeasuredLengths(plan: RepairPlan): RepairPlan {
  return {
    ...plan,
    spans: plan.spans.map(span => span.lengths ?
      span :
        { ...span, lengths: span.budgets.map(budget => ({ unit: budget.unit, value: measureGenerateTextLength(span.text, budget.unit) })) }),
  };
}
