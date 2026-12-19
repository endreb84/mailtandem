// Phase 3B reply context: selection and presentation of one thread's
// conversation for Sam's reply decision. Pure functions over rows that
// reply-suggestions.js already loaded through authoritative database
// relationships (one thread, only messages before the current one). Nothing
// here reads the database, and nothing here can reach an outbound or send
// module.
import { normalizeForDisplay } from "../text-normalize.js";

/**
 * Bounds for everything placed in the reply request. Character counts, not
 * tokens: roughly 4 characters per token for the mail this app handles, which
 * is precise enough for a budget whose job is to stay far below any model
 * context window rather than to fill one.
 */
export const REPLY_CONTEXT_LIMITS = Object.freeze({
  currentBodyChars: 12_000,
  historyTotalChars: 20_000,
  historyMaxMessages: 16,
  historyMessageChars: 3_000,
  // The newest earlier messages that are selected ahead of older ones.
  recentWindow: 6,
  currentAttachments: 10,
  historyAttachmentsPerMessage: 5,
  headerValueChars: 300,
  businessContextChars: 16_000,
  detectedQuestions: 10,
  questionChars: 300,
});

/** Hard ceiling for system + user content of one reply request (about 20k tokens). */
export const MAX_REPLY_REQUEST_CHARS = 80_000;

// Every marker in the untrusted user message starts with "<<<", and
// neutralizeMarkers() guarantees untrusted text can never contain that
// sequence, so email content cannot forge a record boundary or pose as the
// current message.
export const MARKERS = Object.freeze({
  analysisStart: "<<<SAM ANALYSIS OF THE CURRENT MESSAGE>>>",
  analysisEnd: "<<<END SAM ANALYSIS>>>",
  historyStart: "<<<EARLIER THREAD HISTORY (oldest first)>>>",
  historyEnd: "<<<END EARLIER THREAD HISTORY>>>",
  inboundRecord: "<<<MESSAGE · INBOUND · written by the sender>>>",
  outboundRecord: "<<<MESSAGE · OUTBOUND · sent by the organization>>>",
  recordEnd: "<<<END MESSAGE>>>",
  currentStart: "<<<CURRENT INBOUND MESSAGE · the message that needs a reply decision>>>",
  currentEnd: "<<<END CURRENT INBOUND MESSAGE>>>",
  questionsStart: "<<<QUESTION SENTENCES DETECTED IN THE CURRENT MESSAGE>>>",
  questionsEnd: "<<<END DETECTED QUESTIONS>>>",
});

/** One header value on one line: no control characters, bounded length. */
export function oneLine(value, max = REPLY_CONTEXT_LIMITS.headerValueChars) {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function neutralizeMarkers(text) {
  return String(text ?? "").replace(/<{3,}/g, (run) => run.split("").join(" "));
}

/** Keeps the start and the end of an over-long text, with an explicit omission note. */
export function clipText(text, max) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.75);
  const tail = max - head;
  return `${value.slice(0, head)}\n[... ${value.length - max} characters omitted ...]\n${value.slice(value.length - tail)}`;
}

const ATTRIBUTION = /^\s*(on|am|le|il|el|op)\b.{0,300}\b(wrote|schrieb|a écrit|ha scritto|escribió|schreef)\s*:\s*$/i;
const ORIGINAL_MESSAGE = /^\s*-{2,}\s*original message\s*-{2,}\s*$/i;
const HEADER_FROM = /^\s*\**from:\**\s+\S/i;
const HEADER_SENT = /^\s*\**(sent|date):\**\s/i;
const SEPARATOR = /^\s*[-_]{5,}\s*$/;

function quoteStartsAt(lines, i) {
  const line = lines[i];
  if (ORIGINAL_MESSAGE.test(line) || ATTRIBUTION.test(line)) return true;
  // Gmail wraps a long "On ... <address> wrote:" attribution across two lines.
  if (i + 1 < lines.length && /^\s*(on|am|le|il|el|op)\b/i.test(line) && ATTRIBUTION.test(`${line} ${lines[i + 1]}`)) {
    return true;
  }
  // Outlook-style quoted header block.
  return HEADER_FROM.test(line) && lines.slice(i + 1, i + 4).some((next) => HEADER_SENT.test(next));
}

/**
 * Removes the quoted copy of earlier mail that replies usually carry below
 * the new text (an attribution line or Outlook header block and everything
 * after it, then trailing ">" lines). Interleaved quotes are kept, because
 * inline answers need them. If nothing of the message's own text would
 * remain, the original is kept unchanged.
 */
export function stripQuotedText(text) {
  const original = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = original.split("\n");
  let end = lines.length;
  for (let i = 1; i < lines.length; i++) {
    if (quoteStartsAt(lines, i)) {
      end = i;
      break;
    }
  }
  while (end > 0 && (/^\s*>/.test(lines[end - 1]) || SEPARATOR.test(lines[end - 1]) || !lines[end - 1].trim())) {
    end -= 1;
  }
  const own = lines.slice(0, end).join("\n").trim();
  if (!own) return { text: original.trim(), quotedRemoved: false };
  return { text: own, quotedRemoved: own.length < original.trim().length };
}

/**
 * Sentences ending in "?" in the sender's own (unquoted) text. A deliberately
 * simple aid against silently dropping one part of a multi-part question; the
 * prompt tells the model the list can be incomplete.
 */
export function extractQuestionSentences(text, limits = REPLY_CONTEXT_LIMITS) {
  const own = stripQuotedText(text).text
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
  const found = [];
  for (const piece of own.split(/(?<=[.!?…])["'”’)\]]*\s+|\n+/)) {
    const sentence = piece.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, "").trim();
    if (!/\?["'”’)\]]*$/.test(sentence) || !/\p{L}{2}/u.test(sentence)) continue;
    const clipped = oneLine(sentence, limits.questionChars);
    if (!found.includes(clipped)) found.push(clipped);
    if (found.length >= limits.detectedQuestions) break;
  }
  return found;
}

/** Adds the weekday so relative scheduling ("Thursday works") can be resolved. */
export function formatWhen(value) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return oneLine(value, 40) || "unknown";
  const iso = new Date(ms).toISOString();
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(ms).getUTCDay()];
  return `${weekday} ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function subjectKey(subject) {
  let key = String(subject ?? "").trim().toLowerCase();
  let previous;
  do {
    previous = key;
    key = key.replace(/^(re|fwd?|sv|aw)\s*:\s*/, "").trim();
  } while (key !== previous);
  return key.replace(/\s+/g, " ");
}

function senderLine(message) {
  const address = oneLine(message.from_email) || "unknown";
  const name = oneLine(message.from_name, 120);
  return name ? `${name} <${address}>` : address;
}

function attachmentLines(attachments, max) {
  if (!attachments?.length) return [];
  const lines = ["Attachments (metadata only; contents not available):"];
  attachments.slice(0, max).forEach((a, index) => {
    const name = oneLine(a.filename || "attachment", 120);
    const type = oneLine(a.content_type || "application/octet-stream", 100);
    lines.push(`${index + 1}. ${name} (${type}, ${Number(a.size_bytes) || 0} bytes)`);
  });
  if (attachments.length > max) lines.push(`(${attachments.length - max} more not listed)`);
  return lines;
}

function renderHistoryRecord(message, thread, limits) {
  const inbound = message.direction === "inbound";
  const body = inbound ? normalizeForDisplay(message.body_text || "") : String(message.body_text || "");
  const stripped = stripQuotedText(body);
  const lines = [
    inbound ? `From: ${senderLine(message)}` : `From: ${oneLine(message.from_email)} (the organization)`,
    `To: ${oneLine(message.to_email)}`,
    `Date: ${formatWhen(message.created_at)}`,
  ];
  if (subjectKey(message.subject) !== subjectKey(thread.subject_display)) {
    lines.push(`Subject: ${oneLine(message.subject)}`);
  }
  lines.push(...attachmentLines(message.attachments, limits.historyAttachmentsPerMessage));
  if (stripped.quotedRemoved) lines.push("[Quoted copy of earlier mail removed from this message.]");
  lines.push("Body:", clipText(stripped.text, limits.historyMessageChars));
  return [
    inbound ? MARKERS.inboundRecord : MARKERS.outboundRecord,
    neutralizeMarkers(lines.join("\n")),
    MARKERS.recordEnd,
  ].join("\n");
}

function omittedNote(count) {
  return count === 1
    ? "[1 earlier message omitted here to stay within the context budget; do not assume what it said.]"
    : `[${count} earlier messages omitted here to stay within the context budget; do not assume what they said.]`;
}

/**
 * Chooses which earlier same-thread messages to show, then presents them in
 * chronological order with explicit gap notes. Selection priority, until the
 * message count or character budget is reached:
 *   1. the latest earlier message (what the current message most likely answers);
 *   2. the thread's opening message (the original request);
 *   3. the rest of the recent window, newest first;
 *   4. older messages the organization sent, newest first (what the sender was told
 *      or promised, which a reply must stay consistent with);
 *   5. every other older message, newest first.
 * An outbound row with send_error is a failed legacy send the sender never
 * received, so it is excluded and only counted.
 */
export function selectHistory({ priorMessages = [], thread, limits = REPLY_CONTEXT_LIMITS }) {
  const delivered = priorMessages.filter((m) => !(m.direction === "outbound" && m.send_error));
  const rendered = delivered.map((m) => renderHistoryRecord(m, thread, limits));
  const last = delivered.length - 1;

  const priority = [last, 0];
  for (let i = last - 1; i > last - limits.recentWindow; i--) priority.push(i);
  for (let i = last; i >= 0; i--) if (delivered[i].direction === "outbound") priority.push(i);
  for (let i = last; i >= 0; i--) priority.push(i);

  const chosen = new Set();
  let used = 0;
  for (const i of priority) {
    if (i < 0 || i >= rendered.length || chosen.has(i)) continue;
    if (chosen.size >= limits.historyMaxMessages) break;
    if (used + rendered[i].length > limits.historyTotalChars) continue;
    chosen.add(i);
    used += rendered[i].length;
  }

  const blocks = [];
  let gap = 0;
  for (let i = 0; i < delivered.length; i++) {
    if (!chosen.has(i)) {
      gap += 1;
      continue;
    }
    if (gap) blocks.push(omittedNote(gap));
    gap = 0;
    blocks.push(rendered[i]);
  }
  if (gap) blocks.push(omittedNote(gap));

  return {
    blocks,
    earlierCount: delivered.length,
    inboundCount: delivered.filter((m) => m.direction === "inbound").length,
    outboundCount: delivered.filter((m) => m.direction === "outbound").length,
    shownCount: chosen.size,
    omittedCount: delivered.length - chosen.size,
    undeliveredCount: priorMessages.length - delivered.length,
  };
}

/** The current inbound message is never quote-stripped or dropped, only bounded. */
export function renderCurrentMessage({ message, thread, attachments = [], limits = REPLY_CONTEXT_LIMITS }) {
  const lines = [
    `From: ${senderLine(message)}`,
    `To managed mailbox: ${oneLine(message.to_email)}`,
    `Date: ${formatWhen(message.created_at)}`,
    `Subject: ${oneLine(message.subject || thread.subject_display)}`,
    ...attachmentLines(attachments, limits.currentAttachments),
    "Body:",
    clipText(normalizeForDisplay(message.body_text || ""), limits.currentBodyChars),
  ];
  return neutralizeMarkers(lines.join("\n"));
}
