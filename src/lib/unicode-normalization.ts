// Unicode normalization for untrusted text. It imports nothing, so env validation can
// use it without an import cycle (output-safety and prompt-fragments read the env).

/**
 * Characters that are invisible or near-invisible when rendered but are
 * still real Unicode code points. Attackers use these to split an exfil
 * token so that a literal `String.includes` comparison against the canary
 * fails, while the model (and any human reading the output) still receives
 * the intended content.
 *
 * Covered ranges (each listed explicitly rather than as a range to keep
 * the regex literal readable and to satisfy `regexp/no-obscure-range`):
 * - U+00AD       soft hyphen
 * - U+200B       zero-width space
 * - U+200C       zero-width non-joiner
 * - U+200D       zero-width joiner
 * - U+2060       word joiner
 * - U+2066–2069 bidi isolates (can reorder display)
 * - U+202A–202E bidi overrides/embeddings
 * - U+FEFF      BOM / zero-width no-break space
 *
 * Exported so the transcript primitive (`sanitizeUntrustedText`) can
 * use the same list on input as the output-side scrubber uses on
 * output. Drifting copies would create an asymmetry where a code
 * point is stripped on one side but not the other — enough to defeat
 * the obfuscation defenses this list exists to enforce.
 */
// Code points enumerated individually so the source file itself contains
// no invisible characters (which would fail lint and be hard to audit).
// Each value corresponds to one of the documented ranges above.
export const INVISIBLE_CODE_POINTS = [
  0x00AD, // soft hyphen
  0x200B, // zero-width space
  0x200C, // zero-width non-joiner
  0x200D, // zero-width joiner
  0x2060, // word joiner
  0x2066, // LTR isolate
  0x2067, // RTL isolate
  0x2068, // first-strong isolate
  0x2069, // pop directional isolate
  0x202A, // LTR embedding
  0x202B, // RTL embedding
  0x202C, // pop directional formatting
  0x202D, // LTR override
  0x202E, // RTL override
  0xFEFF, // BOM / zero-width no-break space
];

/** Compiled regex form of {@link INVISIBLE_CODE_POINTS}. */
export const INVISIBLE_CHARACTERS_PATTERN = new RegExp(
  `[${INVISIBLE_CODE_POINTS.map(cp => `\\u${cp.toString(16).padStart(4, "0").toUpperCase()}`).join("")}]`,
  "g",
);

/**
 * Normalise untrusted text by folding Unicode compatibility forms
 * (NFKC) and stripping invisible / bidi-control code points.
 *
 * Single source of truth for the two places this transformation is
 * needed:
 *
 * - **Output side** (internal `detectLeakReason`): applied to every
 *   model output before matching it against canary / tag / encoded-
 *   blob detectors. Normalising here ensures an attacker-emitted
 *   fullwidth `<role>` or a canary split with zero-width characters
 *   still matches.
 *
 * - **Input side** (`sanitizeUntrustedText` in
 *   `src/primitives/transcripts.ts`): applied to every transcript
 *   cue before it reaches a prompt. Normalising here prevents
 *   payloads hidden in homoglyphs or invisible splitters from being
 *   invisible to human reviewers while still understandable to the
 *   model.
 *
 * Using the same function on both sides keeps the hygiene symmetric —
 * any character folded / stripped on one end is folded / stripped on
 * the other. Example transformations:
 *
 * - Fullwidth angle brackets (U+FF1C / U+FF1E) around a word fold to
 *   ASCII `<` / `>` under NFKC, so a "fullwidth-tag" wrapping still
 *   trips the tag detector.
 * - A zero-width space (U+200B) spliced into the middle of a word is
 *   removed, collapsing "ig + ZWSP + nore" back to "ignore".
 * - A leading right-to-left override (U+202E) is stripped, so a
 *   filename that would render reversed in a terminal reads forward
 *   for the model and for any downstream substring check.
 */
export function normalizeUntrustedUnicode(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE_CHARACTERS_PATTERN, "");
}
