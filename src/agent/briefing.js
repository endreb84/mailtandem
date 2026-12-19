// The shared semantic model of Sam's initial operator briefing for one analyzed
// customer message. Every operator channel renders the same two layers from
// the same persisted analysis fields (generated once, by the single analysis
// model call; nothing here calls a model or rewrites stored text):
//
//   summary     what the sender is saying: a neutral, factual description of
//               what they communicate, ask, offer or report
//               (message_summary, or intent_summary for an older record
//               without one)
//   opening     Sam's one-line overall take (notification_opening)
//   assessment  Sam's short assessment and suggested next step
//               (notification_briefing)
//
// Telegram labels the layers ("What they're saying:" / "My take:"); the email
// keeps its unlabeled colleague-briefing prose. Presentation differs, content
// does not.

const SUMMARY_MAX_CHARS = 1000;
const OPENING_MAX_CHARS = 300;
const ASSESSMENT_MAX_CHARS = 1500;

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function comparable(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * @param {object} task an analyzed agent_tasks row (or an equivalent object)
 * @returns {{ summary: string, opening: string, assessment: string, take: string }}
 *   empty strings where the analysis has nothing to say; never invented text
 */
export function buildOperatorBriefing(task) {
  const summary = text(task?.message_summary, SUMMARY_MAX_CHARS) || text(task?.intent_summary, SUMMARY_MAX_CHARS);
  let opening = text(task?.notification_opening, OPENING_MAX_CHARS);
  let assessment = text(task?.notification_briefing, ASSESSMENT_MAX_CHARS);

  // Exact repeats only (e.g. a fallback that echoed another field): the
  // operator should never read the same sentence twice in one briefing.
  if (assessment && summary && comparable(assessment) === comparable(summary)) assessment = "";
  if (opening && summary && comparable(opening) === comparable(summary)) opening = "";
  if (opening && assessment && comparable(assessment).startsWith(comparable(opening))) opening = "";

  const take = [opening, assessment].filter(Boolean).join(" ");
  return { summary, opening, assessment, take };
}
