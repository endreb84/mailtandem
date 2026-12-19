// Single-call assessment + reply decision for a new inbound message.
//
// Before this, every inbound message cost two model calls: the analysis
// (analyze-message.js) and then a separate reply decision (reply-suggestions.js)
// that received the analysis as input. Both read the same conversation, and
// the second could disagree with the first (a take saying no reply was needed
// above a drafted reply). One call now produces both parts from the reply
// step's richer, bounded conversation context, and they are persisted through
// the unchanged lifecycles: the assessment via markAnalyzed(), the decision via
// processPendingReplySuggestion() without another model call.
//
// The reply step's rules, trust boundaries, business context and mailbox voice
// are reused verbatim (buildReplyMessages without an analysis), and so are the
// assessment rules and schema (ASSESSMENT_GUIDANCE / ASSESSMENT_SCHEMA), so the
// prompts cannot drift apart. If the reply part of the answer is invalid, the
// assessment is still kept and the caller falls back to a separate reply call.
// If the assessment itself is incomplete, both parts are discarded and the
// caller uses the two-call path: validateAnalysis() would otherwise fill the
// gaps with fallbacks (relevance 0, a generic take), which in a live check
// turned a real partner email into a silent "I'd leave this one alone".
// Like everything under src/agent/, this module only returns data: it cannot
// create, approve or send an outbound draft.
import { AGENT_MODEL } from "./config.js";
import { ASSESSMENT_GUIDANCE, ASSESSMENT_SCHEMA, buildMailboxContextNote, validateAnalysis } from "./analyze-message.js";
import { chatJSON } from "./openai-client.js";
import {
  ANALYSIS_AID_RULE,
  buildReplyMessages,
  REPLY_OUTPUT_CONTRACT,
  REPLY_PROVIDER,
  validateReplyDecision,
} from "./reply-suggestions.js";

export const COMBINED_PROMPT_VERSION = "phase5-combined-v1";
export const MAX_COMBINED_REQUEST_CHARS = 90_000;

const CONSISTENCY_RULE = `- Your assessment and your reply decision are one judgment: the operator reads
  notification_opening and notification_briefing right next to the reply
  decision, so they must agree. Never say nothing needs a reply and then draft
  one, or recommend replying and then decide no reply is needed.`;

const ASSESSMENT_TASK = `

ASSESSMENT (internal, for the operator only, never sent)
Besides the reply decision, write the operator an internal assessment of the current
inbound message.

${ASSESSMENT_GUIDANCE}

Return exactly one JSON object with exactly these two keys and no prose:
{"assessment": <the assessment object>, "reply": {"replyNeeded": true, "replyText": "..."}}
or, when no reply is needed, with "reply": {"replyNeeded": false, "replyText": null}.
The assessment object has exactly this shape:
${ASSESSMENT_SCHEMA}`;

/** Builds the one request; `context` is { message, thread, priorMessages, attachments }. */
export function buildCombinedMessages(context) {
  const [base, user] = buildReplyMessages({ ...context, analysis: null });
  if (!base.content.includes(REPLY_OUTPUT_CONTRACT) || !base.content.includes(ANALYSIS_AID_RULE)) {
    throw new Error("combined context could not locate the reply prompt sections it replaces");
  }
  const system = base.content
    .replace("preparing one reply decision", "assessing one inbound email and preparing one reply decision")
    .replace(ANALYSIS_AID_RULE, CONSISTENCY_RULE)
    .replace(REPLY_OUTPUT_CONTRACT, ASSESSMENT_TASK);
  const messages = [
    { role: "system", content: `${system}\n\n${buildMailboxContextNote(context.message)}` },
    { role: "user", content: user.content.replace("Return only the required JSON object.", 'Return only the required JSON object with "assessment" and "reply".') },
  ];
  if (messages[0].content.length + messages[1].content.length > MAX_COMBINED_REQUEST_CHARS) {
    throw new Error("combined context exceeds the configured request size limit");
  }
  return messages;
}

const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0;

/** The fields a notification depends on; any gap means the answer is not used. */
export function assessmentGaps(assessment) {
  if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) return ["assessment"];
  const gaps = [];
  if (!nonEmpty(assessment.category)) gaps.push("category");
  const score = assessment.relevance_score;
  const scoreGiven = typeof score === "number" || (typeof score === "string" && score.trim() !== "");
  if (!scoreGiven || !Number.isFinite(Number(score))) gaps.push("relevance_score");
  for (const field of ["message_summary", "relevance_reason", "notification_opening", "notification_briefing"]) {
    if (!nonEmpty(assessment[field])) gaps.push(field);
  }
  return gaps;
}

/**
 * Returns { analysis, decision, replyError, assessmentError }. An incomplete
 * assessment yields analysis = null and decision = null (use the two-call
 * path). A complete assessment with an invalid reply keeps the analysis and
 * yields decision = null (use a separate reply call).
 */
export function validateCombined(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("combined model output is not a JSON object");
  }
  const gaps = assessmentGaps(raw.assessment);
  if (gaps.length) {
    return { analysis: null, decision: null, replyError: null, assessmentError: `assessment is missing ${gaps.join(", ")}` };
  }
  const analysis = { ...validateAnalysis(raw.assessment), prompt_version: COMBINED_PROMPT_VERSION };
  try {
    const decision = validateReplyDecision(raw.reply);
    return {
      analysis,
      decision: { ...decision, provider: REPLY_PROVIDER, model: AGENT_MODEL, promptVersion: COMBINED_PROMPT_VERSION },
      replyError: null,
      assessmentError: null,
    };
  } catch (error) {
    return { analysis, decision: null, replyError: error.message, assessmentError: null };
  }
}

export async function analyzeAndDecide(context, { chat = chatJSON } = {}) {
  return validateCombined(await chat(buildCombinedMessages(context), { budgetMultiplier: 2 }));
}
