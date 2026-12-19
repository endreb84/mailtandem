// Telegram revision intake is synchronous persistence only. It deliberately
// has no provider, model, outbound, approval, SMTP, or Bot API dependency.
// The webhook calls this inside its existing deduplicating transaction.
import { db } from "../db.js";
import {
  ensureInitialRevision,
  getLatestRevision,
  MAX_REVISION_INSTRUCTION_CHARS,
} from "../revisions.js";

const RESERVED_SEND_COMMANDS = new Set([
  "SEND",
  "SEND IT",
  "APPROVE",
  "APPROVE AND SEND",
  "APPROVE AND SEND IT",
]);

export function isReservedSendCommand(text) {
  const normalized = String(text ?? "")
    .trim()
    .toUpperCase()
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ");
  return RESERVED_SEND_COMMANDS.has(normalized);
}

function setOutcome(operatorMessageId, revisionId, outcome) {
  db.prepare(
    `UPDATE telegram_operator_messages
     SET revision_id = ?, revision_outcome = ?, updated_at = datetime('now')
     WHERE id = ?`,
  ).run(revisionId || null, outcome, operatorMessageId);
}

/**
 * Turns one already-stored, exactly linked Telegram text into at most one
 * durable revision request. Returns immediately; model work happens later.
 * Called by the webhook for a reply to a Revise prompt, and by Sam's chat
 * processor (D-023) with `instruction` set to the operator's request restated
 * as a self-contained editing instruction. Either way the link comes from the
 * persisted notification, never from text.
 */
export function acceptTelegramRevisionInstruction(operatorMessage, linkedNotification, { instruction = null } = {}) {
  if (operatorMessage.classification !== "linked" || typeof operatorMessage.text !== "string") {
    return { outcome: "note-only" };
  }
  const suggestion = linkedNotification.suggestion_id
    ? db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ?`).get(linkedNotification.suggestion_id)
    : null;
  if (!suggestion || suggestion.status !== "suggested") {
    setOutcome(operatorMessage.id, null, "note-only");
    return { outcome: "note-only" };
  }

  // Old 3C.2A roots have no revision link. Their persisted suggestion body is
  // authoritative and can be snapshotted lazily without replaying model work.
  const initial = ensureInitialRevision(suggestion.id);
  let parent = linkedNotification.revision_id
    ? db.prepare(`SELECT * FROM sam_reply_revisions WHERE id = ?`).get(linkedNotification.revision_id)
    : initial;
  if (!parent || parent.suggestion_id !== suggestion.id) {
    setOutcome(operatorMessage.id, null, "note-only");
    return { outcome: "note-only" };
  }
  if (!linkedNotification.revision_id) {
    db.prepare(`UPDATE telegram_notifications SET revision_id = ? WHERE id = ? AND revision_id IS NULL`)
      .run(parent.id, linkedNotification.id);
  }

  const text = typeof instruction === "string" && instruction.trim() ? instruction.trim() : operatorMessage.text;
  if (!text.trim()) {
    setOutcome(operatorMessage.id, parent.id, "note-only");
    return { outcome: "note-only", revision: parent };
  }
  if (isReservedSendCommand(text) || isReservedSendCommand(operatorMessage.text)) {
    setOutcome(operatorMessage.id, parent.id, "reserved-send");
    return { outcome: "reserved-send", revision: parent };
  }
  if (text.length > MAX_REVISION_INSTRUCTION_CHARS) {
    setOutcome(operatorMessage.id, parent.id, "too-long");
    return { outcome: "too-long", revision: parent };
  }

  const latest = getLatestRevision(suggestion.id);
  if (!latest || latest.id !== parent.id) {
    setOutcome(operatorMessage.id, parent.id, "stale");
    return { outcome: "stale", revision: parent, latest };
  }
  const active = db.prepare(
    `SELECT id FROM sam_reply_revision_requests
     WHERE suggestion_id = ? AND status IN ('pending','processing') LIMIT 1`,
  ).get(suggestion.id);
  if (active) {
    setOutcome(operatorMessage.id, parent.id, "busy");
    return { outcome: "busy", revision: parent };
  }

  const inserted = db.prepare(
    `INSERT INTO sam_reply_revision_requests
       (telegram_operator_message_id, suggestion_id, parent_revision_id, instruction_text, status)
     VALUES (?, ?, ?, ?, 'pending')`,
  ).run(operatorMessage.id, suggestion.id, parent.id, text);
  setOutcome(operatorMessage.id, parent.id, "accepted");
  return {
    outcome: "accepted",
    revision: parent,
    requestId: Number(inserted.lastInsertRowid),
  };
}
