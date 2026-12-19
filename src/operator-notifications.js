// Persistent correlation registry for internal notifications (Phase 3C.1,
// D-015). Every internal email Sam sends the operator -- an analysis
// notification, a dead-letter alert, an operator-channel acknowledgement --
// first gets an operator_notifications row holding the application-generated
// RFC Message-ID it is sent with, plus server-side links to the context it is
// about. An operator's reply is later tied back to that context only through
// its In-Reply-To / References headers and this table, never through the
// subject line.
//
// Trust boundary: this module only ever reaches the internal
// sendOperatorNotification transport (injected by callers). The recipient is
// the caller's configured MAIL_AGENT_NOTIFY_TO, recorded on the row; no value
// from any email is used as an address, and nothing here can create, approve
// or send customer mail.
import { db } from "./db.js";
import { sendOperatorNotification } from "./mailer.js";
import { generateNotificationMessageId, isNotificationMessageId, parseMessageIdList } from "./message-ids.js";
import { sanitizeError } from "./sanitize-error.js";

export const NOTIFICATION_KIND = Object.freeze({
  SAM_ANALYSIS: "sam-analysis",
  DEAD_LETTER: "inbound-dead-letter",
  OPERATOR_ACK: "operator-ack",
});

// The one source row each kind of notification belongs to. A fixed map, so a
// column name here is never caller-controlled.
const SOURCE_COLUMN = {
  [NOTIFICATION_KIND.SAM_ANALYSIS]: "agent_task_id",
  [NOTIFICATION_KIND.DEAD_LETTER]: "inbound_alert_id",
  [NOTIFICATION_KIND.OPERATOR_ACK]: "operator_message_id",
};

const idOrNull = (value) => (Number.isInteger(value) && value > 0 ? value : null);

/**
 * Returns the notification row for one source (agent task, dead-letter alert
 * or operator message), creating it -- with a fresh Message-ID -- the first
 * time. Idempotent: a retry, a restart or a concurrent caller always gets the
 * same row and therefore the same Message-ID, so a re-sent notification can
 * never be correlated to a different context. A row that was never sent
 * follows a changed MAIL_AGENT_NOTIFY_TO; a sent row keeps the address it
 * actually went to.
 */
export function ensureNotificationRecord({
  kind,
  notifyTo,
  subject,
  sourceThreadId = null,
  sourceMessageId = null,
  agentTaskId = null,
  inboundAlertId = null,
  operatorMessageId = null,
  parentNotificationId = null,
}) {
  const sourceColumn = SOURCE_COLUMN[kind];
  if (!sourceColumn) throw new Error(`unknown notification kind: ${kind}`);
  if (typeof notifyTo !== "string" || !notifyTo) throw new Error("a configured notification recipient is required");
  const links = {
    source_thread_id: idOrNull(sourceThreadId),
    source_message_id: idOrNull(sourceMessageId),
    agent_task_id: idOrNull(agentTaskId),
    inbound_alert_id: idOrNull(inboundAlertId),
    operator_message_id: idOrNull(operatorMessageId),
    parent_notification_id: idOrNull(parentNotificationId),
  };
  const sourceId = links[sourceColumn];
  if (!sourceId) throw new Error(`${kind} notification requires ${sourceColumn}`);

  const ensure = db.transaction(() => {
    db.prepare(
      `INSERT INTO operator_notifications
         (kind, rfc_message_id, notify_to, subject, source_thread_id, source_message_id,
          agent_task_id, inbound_alert_id, operator_message_id, parent_notification_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    ).run(
      kind,
      generateNotificationMessageId(),
      notifyTo,
      String(subject ?? ""),
      links.source_thread_id,
      links.source_message_id,
      links.agent_task_id,
      links.inbound_alert_id,
      links.operator_message_id,
      links.parent_notification_id,
    );
    const row = db.prepare(`SELECT * FROM operator_notifications WHERE kind = ? AND ${sourceColumn} = ?`).get(kind, sourceId);
    if (!row) throw new Error("could not record the notification");
    if (row.sent_at === null && row.notify_to !== notifyTo) {
      db.prepare(`UPDATE operator_notifications SET notify_to = ? WHERE id = ? AND sent_at IS NULL`).run(notifyTo, row.id);
      return db.prepare(`SELECT * FROM operator_notifications WHERE id = ?`).get(row.id);
    }
    return row;
  });
  return ensure();
}

/**
 * Sends one recorded notification with its persisted Message-ID and records
 * the outcome on the row (first sent_at, or a sanitized send_error). Never
 * throws for a send failure. Callers keep their own retry state machines --
 * agent_tasks.notification_state, inbound_alerts.notification_state,
 * operator_messages.ack_state -- this only records the correlation facts.
 */
export async function deliverNotification(
  record,
  { text, inReplyTo, references, autoSubmitted, send = sendOperatorNotification, now = Date.now } = {},
) {
  db.prepare(`UPDATE operator_notifications SET last_attempt_at = ? WHERE id = ?`).run(new Date(now()).toISOString(), record.id);

  let result;
  try {
    result = await send({
      to: record.notify_to,
      subject: record.subject,
      text,
      messageId: record.rfc_message_id,
      inReplyTo,
      references,
      autoSubmitted,
    });
  } catch (error) {
    result = { outcome: "failed", error };
  }

  if (result?.outcome === "sent") {
    db.prepare(
      `UPDATE operator_notifications SET sent_at = COALESCE(sent_at, ?), send_error = NULL WHERE id = ?`,
    ).run(new Date(now()).toISOString(), record.id);
    return { outcome: "sent", messageId: record.rfc_message_id };
  }
  const error = sanitizeError(result?.error ?? "unknown send failure");
  db.prepare(`UPDATE operator_notifications SET send_error = ? WHERE id = ?`).run(error, record.id);
  return { outcome: "failed", error };
}

/** Any notification row with this exact Message-ID, sent or not (used to recognize our own mail coming back). */
export function findNotificationByMessageId(messageId) {
  const key = typeof messageId === "string" ? messageId.toLowerCase() : "";
  if (!isNotificationMessageId(key)) return null;
  return db.prepare(`SELECT * FROM operator_notifications WHERE rfc_message_id = ?`).get(key) || null;
}

/**
 * Correlates a reply to a notification that was actually sent to the
 * currently configured notification address. Candidates are In-Reply-To
 * first, then References newest (rightmost) first; the first id that is one
 * of our own sent notifications wins, so a reply is linked to exactly one
 * notification and one context. Ids that are not in our generated format are
 * skipped without a lookup. The subject line plays no part.
 *
 * @returns {{ notification: object, header: "in-reply-to" | "references", matchedId: string } | null}
 */
export function correlateReply({ inReplyTo, references, notifyTo }) {
  if (typeof notifyTo !== "string" || !notifyTo) return null;
  const candidates = [
    ...parseMessageIdList(inReplyTo).reverse().map((id) => ({ id, header: "in-reply-to" })),
    ...parseMessageIdList(references).reverse().map((id) => ({ id, header: "references" })),
  ];
  const lookup = db.prepare(
    `SELECT * FROM operator_notifications
     WHERE rfc_message_id = ? AND sent_at IS NOT NULL AND lower(notify_to) = lower(?)`,
  );
  for (const { id, header } of candidates) {
    const key = id.toLowerCase();
    if (!isNotificationMessageId(key)) continue;
    const notification = lookup.get(key, notifyTo.trim());
    if (notification) return { notification, header, matchedId: key };
  }
  return null;
}
