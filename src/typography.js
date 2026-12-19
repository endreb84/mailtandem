// Phase 3C.2C: typography for Sam-generated text. Sam's prompts ask for no em
// or en dashes, and this is the narrow defensive pass for when a model ignores
// that. It runs exactly once, on freshly generated output, BEFORE the text is
// persisted and hashed, so the stored, hashed, shown, approved and sent bytes
// are all the same already-normalized text. It is never applied on read, never
// to customer mail or quoted customer text, and never to historical immutable
// revisions (rewriting those would invalidate their content hashes).
//
// The characters are written as escapes so this file itself stays free of
// them (see test/runtime-copy-typography.test.js).
const EM_DASH = "\u2014";
const EN_DASH = "\u2013";
const DASH = `[${EM_DASH}${EN_DASH}]`;

const NUMERIC_RANGE = new RegExp(`(\\d)[ \\t]*${DASH}[ \\t]*(?=\\d)`, "g");
const LINE_START = new RegExp(`^([ \\t]*)${DASH}[ \\t]*`, "gm");
const LINE_END = new RegExp(`[ \\t]*${DASH}[ \\t]*$`, "gm");
const SPACED = new RegExp(`[ \\t]+${DASH}[ \\t]+|[ \\t]*${EM_DASH}[ \\t]*`, "g");
const REMAINING = new RegExp(DASH, "g");

/**
 * Replaces em/en dashes in Sam-authored text with ordinary punctuation:
 * numeric ranges ("9<en dash>5") become "9-5", a dash opening a line becomes a
 * hyphen list marker, a dangling dash at a line end is dropped, a spaced or
 * unspaced em dash becomes ", ", and anything left (an unspaced en dash such as
 * "Paris<en dash>London") becomes "-". Returns non-strings unchanged.
 */
export function normalizeSamTypography(text) {
  if (!containsLongDash(text)) return text;
  return text
    .replace(NUMERIC_RANGE, "$1-")
    .replace(LINE_START, "$1- ")
    .replace(LINE_END, "")
    .replace(SPACED, ", ")
    .replace(REMAINING, "-")
    // A dash replaced right before other punctuation must not leave ", ." or ",,".
    .replace(/,[ \t]*([,.;:!?])/g, "$1");
}

export function containsLongDash(text) {
  return typeof text === "string" && (text.includes(EM_DASH) || text.includes(EN_DASH));
}
