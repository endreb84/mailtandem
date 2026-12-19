// Sam's operator reply channel (Phase 3C.1, D-015).
//
// Internal notifications come from the configured agent mailbox. When the configured
// operator replies to one, the reply arrives through the normal durable
// inbound path (Worker -> POST /inbound). Before any customer-mail processing,
// src/inbound-mail.js asks classifyInbound() here what it is:
//
//   notification-echo  one of our own notifications delivered back to a managed
//                      mailbox (an auto-forward, a bounce-back). Stored as
//                      ignored and never acted on -- this is what keeps a
//                      forwarded notification from becoming a new Sam task and
//                      another notification, i.e. a loop.
//   operator-linked    delivered to Sam, From the configured operator address,
//                      and In-Reply-To/References names a notification we
//                      actually sent to the configured notification address.
//   operator-unlinked  delivered to Sam, From the configured operator address,
//                      no such correlation.
//   external           everything else -- the unchanged customer workflow.
//
// Operator mail is stored in operator_messages, never in messages/threads, and
// never creates an agent task, a reply suggestion or an outbound draft. Sam
// then sends a short, fixed acknowledgement to MAIL_AGENT_NOTIFY_TO.
//
// Trust boundary. The From address can be forged, and nothing in the inbound
// path authenticates it (see D-015). Recognition therefore grants NO authority:
// no external send, no approval, no draft, no change to Sam's work. This
// module imports only the internal sendOperatorNotification transport; the
// acknowledgement recipient is configuration, never a value from the email;
// and the relationships of a stored message come from persisted notification
// rows, never from the payload or the browser. Message text and attachments
// are stored and displayed, never interpreted as instructions.
import { db } from "./db.js";
import { SAM_ADDRESS } from "./sam-identity.js";
import {
  AGENT_NAME,
  NOTIFY_MAX_ATTEMPTS,
  NOTIFY_TO,
  OPERATOR_EMAIL,
  isNotifyConfigured,
  isOperatorChannelConfigured,
} from "./agent/config.js";
import { sendOperatorNotification } from "./mailer.js";
import { MAX_MESSAGE_ID_HEADER_CHARS, normalizeMessageId, parseMessageIdList } from "./message-ids.js";
import {
  NOTIFICATION_KIND,
  correlateReply,
  deliverNotification,
  ensureNotificationRecord,
  findNotificationByMessageId,
} from "./operator-notifications.js";
import { normalizeForDisplay } from "./text-normalize.js";
import { sanitizeError } from "./sanitize-error.js";
import { listTelegramActivity, listTelegramNotesForThread } from "./telegram/channel.js";

export const OPERATOR_CLASSIFICATION = Object.freeze({
  LINKED: "operator-linked",
  UNLINKED: "operator-unlinked",
  ECHO: "notification-echo",
  EXTERNAL: "external",
});

// A 'sending' acknowledgement claim older than this belongs to a process that
// died mid-send (SMTP timeouts are at most 60 s) and may be reclaimed.
export const ACK_SENDING_STALE_MS = 10 * 60 * 1000;
// Circuit breaker: an acknowledgement is a courtesy, so past this many sent in
// the last hour further ones are skipped. Bounds any loop with a responder
// that ignores Auto-Submitted, and any flood of forged operator mail.
export const ACK_HOURLY_LIMIT = 20;
const ACK_RETRY_INTERVAL_MS = 60 * 1000;
const MAX_BODY_CHARS = 200_000;

export const ACK_TEXT = Object.freeze({
  linkedConversation:
    "Got it. I recognized your reply and linked it to the relevant conversation. I haven't sent anything externally.",
  linkedNotification:
    "Got it. I recognized your reply to my earlier notification and saved it. I haven't sent anything externally.",
  unlinked:
    `I received your message, but I couldn't link it to a specific ${AGENT_NAME} notification or customer conversation. I haven't taken any external action.`,
});

const normalizeAddress = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
const boundedString = (value, max) => (typeof value === "string" && value ? value.slice(0, max) : null);

/**
 * Decides which channel an inbound delivery belongs to. Read-only; runs inside
 * the inbound ingestion transaction. The operator address and notification
 * address default to server configuration -- the parameters exist for unit
 * tests and are not reachable from any request.
 */
export function classifyInbound(
  { to, from, messageId, inReplyTo, references },
  { operatorEmail = OPERATOR_EMAIL, notifyTo = NOTIFY_TO } = {},
) {
  const ownId = normalizeMessageId(messageId);
  const echoOf = ownId ? findNotificationByMessageId(ownId) : null;
  if (echoOf) {
    return { classification: OPERATOR_CLASSIFICATION.ECHO, notification: echoOf, correlationHeader: "message-id" };
  }

  // The channel belongs to Sam: operator-looking mail to Info stays ordinary mail.
  if (!SAM_ADDRESS || !operatorEmail || normalizeAddress(to) !== SAM_ADDRESS || normalizeAddress(from) !== operatorEmail) {
    return { classification: OPERATOR_CLASSIFICATION.EXTERNAL };
  }

  const match = correlateReply({ inReplyTo, references, notifyTo });
  return match
    ? { classification: OPERATOR_CLASSIFICATION.LINKED, notification: match.notification, correlationHeader: match.header }
    : { classification: OPERATOR_CLASSIFICATION.UNLINKED, notification: null, correlationHeader: null };
}

/** RFC 3834 Auto-Submitted keyword, lowercased, or null when absent. */
function autoSubmittedKeyword(value) {
  if (typeof value !== "string") return null;
  return value.split(";")[0].trim().toLowerCase().slice(0, 64) || null;
}

/**
 * Previously stored operator-channel delivery, by Worker delivery id first and
 * then by (mailbox, canonical Message-ID) -- the same two idempotency keys as
 * customer mail. Checked before classification, so a redelivery is recognized
 * even if configuration changed in between.
 */
export function findExistingOperatorMessage(deliveryId, messageId, mailbox) {
  if (deliveryId) {
    const row = db.prepare(`SELECT id, classification FROM operator_messages WHERE inbound_delivery_id = ?`).get(deliveryId);
    if (row) return { matchedBy: "delivery-id", operatorMessageId: row.id, classification: row.classification };
  }
  const canonical = normalizeMessageId(messageId);
  if (canonical) {
    const row = db
      .prepare(`SELECT id, classification FROM operator_messages WHERE mailbox_address = ? AND mime_message_id = ?`)
      .get(mailbox, canonical);
    if (row) return { matchedBy: "message-id", operatorMessageId: row.id, classification: row.classification };
  }
  return null;
}

/**
 * Persists one operator-channel delivery and its attachment bytes. Must run
 * inside the caller's ingestion transaction (see insertInboundMessage). Every
 * relationship is copied from the correlated notification row.
 */
export function recordOperatorMessage(
  classified,
  { deliveryId, mailbox, from, fromName, envelopeFrom, subject, text, messageId, inReplyTo, references, autoSubmitted, receivedAt, attachments },
  { operatorEmail = OPERATOR_EMAIL } = {},
) {
  const { classification, notification, correlationHeader } = classified;
  const isEcho = classification === OPERATOR_CLASSIFICATION.ECHO;
  const autoKeyword = autoSubmittedKeyword(autoSubmitted);
  const automated = Boolean(autoKeyword && autoKeyword !== "no");
  const context = !isEcho && notification ? notification : {};

  // What was actually known about this sender when it was classified. Recorded
  // for audit; none of it is a verified identity (D-015).
  const evidence = {
    version: 1,
    recipient: mailbox,
    fromHeaderMatchesOperator: Boolean(operatorEmail) && normalizeAddress(from) === operatorEmail,
    envelopeSenderMatchesOperator: envelopeFrom && operatorEmail ? normalizeAddress(envelopeFrom) === operatorEmail : null,
    correlation: notification ? { header: correlationHeader, notificationId: notification.id, notificationKind: notification.kind } : null,
    autoSubmitted: autoKeyword,
    receivingAuthenticationVerdict: "not-available",
  };

  const ackState = isEcho ? "not-applicable" : automated ? "skipped" : "pending";

  const { lastInsertRowid } = db.prepare(
    `INSERT INTO operator_messages
       (classification, status, notification_id, correlation_header, source_thread_id, source_message_id,
        agent_task_id, inbound_alert_id, inbound_delivery_id, mailbox_address, from_email, from_name, envelope_from,
        subject, body_text, mime_message_id, in_reply_to, references_header, identity_evidence,
        ack_state, ack_skip_reason, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    classification,
    isEcho ? "ignored" : "received",
    notification?.id ?? null,
    notification ? correlationHeader : null,
    context.source_thread_id ?? null,
    context.source_message_id ?? null,
    context.agent_task_id ?? null,
    context.inbound_alert_id ?? null,
    deliveryId,
    mailbox,
    normalizeAddress(from),
    fromName,
    envelopeFrom,
    subject,
    text.slice(0, MAX_BODY_CHARS),
    normalizeMessageId(messageId),
    boundedString(inReplyTo, MAX_MESSAGE_ID_HEADER_CHARS),
    boundedString(references, MAX_MESSAGE_ID_HEADER_CHARS),
    JSON.stringify(evidence),
    ackState,
    automated ? "auto-submitted" : null,
    receivedAt,
  );

  const insertAttachment = db.prepare(
    `INSERT INTO operator_message_attachments (operator_message_id, filename, content_type, size_bytes, content)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const a of attachments || []) {
    insertAttachment.run(lastInsertRowid, a.filename, a.contentType, a.content.length, a.content);
  }

  return { operatorMessageId: lastInsertRowid, classification, ackState };
}

function acknowledgementSubject(subject) {
  const clean = String(subject ?? "").replace(/[\x00-\x1F\x7F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "(no subject)";
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

/** Deterministic, fixed wording -- never model-generated, never quoting the operator's text. */
export function buildAcknowledgementText(message) {
  let sentence = ACK_TEXT.unlinked;
  if (message.classification === OPERATOR_CLASSIFICATION.LINKED) {
    sentence = message.source_thread_id ? ACK_TEXT.linkedConversation : ACK_TEXT.linkedNotification;
  }
  const signature = String(AGENT_NAME).replace(/[\x00-\x1F\x7F]/g, " ").slice(0, 60);
  return `${sentence}\n\n${signature}`;
}

function skipAcknowledgement(id, reason) {
  db.prepare(
    `UPDATE operator_messages SET ack_state = 'skipped', ack_skip_reason = ?, updated_at = datetime('now')
     WHERE id = ? AND ack_state IN ('pending','sending')`,
  ).run(reason, id);
}

/**
 * Sends (or retries) the acknowledgement for one stored operator message, at
 * most once: an atomic pending -> sending claim, then sent, or back to pending
 * (failed once NOTIFY_MAX_ATTEMPTS is reached). The acknowledgement is its own
 * operator_notifications row with its own Message-ID and the same context as
 * the message, and it replies to the operator's message (In-Reply-To /
 * References), so the conversation stays one thread in the operator's mail
 * client and a reply to the acknowledgement correlates to the same context.
 * Never throws. `send`, `notifyConfigured` and `now` are injectable for tests;
 * the recipient is not.
 */
export async function sendOperatorAcknowledgement(
  operatorMessageId,
  { send = sendOperatorNotification, notifyConfigured = isNotifyConfigured(), now = Date.now } = {},
) {
  let claimed;
  try {
    const nowMs = now();
    const staleBefore = new Date(nowMs - ACK_SENDING_STALE_MS).toISOString();
    const hourAgo = new Date(nowMs - 60 * 60 * 1000).toISOString();

    const claim = db.transaction(() => {
      const message = db.prepare(`SELECT * FROM operator_messages WHERE id = ?`).get(operatorMessageId);
      if (!message) return { outcome: "not-found" };
      if (message.ack_state === "sent") return { outcome: "duplicate" };
      const reclaimable = message.ack_state === "pending"
        || (message.ack_state === "sending" && (message.ack_last_attempt_at || "") < staleBefore);
      if (message.ack_state === "sending" && !reclaimable) return { outcome: "in-progress" };
      if (!reclaimable) return { outcome: message.ack_state };

      if (!notifyConfigured) {
        skipAcknowledgement(message.id, "notifications-disabled");
        return { outcome: "skipped" };
      }
      const recentAcks = db
        .prepare(`SELECT COUNT(*) c FROM operator_notifications WHERE kind = 'operator-ack' AND sent_at >= ?`)
        .get(hourAgo).c;
      if (recentAcks >= ACK_HOURLY_LIMIT) {
        skipAcknowledgement(message.id, "hourly-limit");
        return { outcome: "skipped" };
      }

      const row = db.prepare(
        `UPDATE operator_messages
         SET ack_state = 'sending', ack_attempts = ack_attempts + 1, ack_last_attempt_at = ?, updated_at = datetime('now')
         WHERE id = ? AND ack_state = ?
         RETURNING *`,
      ).get(new Date(nowMs).toISOString(), message.id, message.ack_state);
      if (!row) return { outcome: "in-progress" };

      const record = ensureNotificationRecord({
        kind: NOTIFICATION_KIND.OPERATOR_ACK,
        notifyTo: NOTIFY_TO,
        subject: acknowledgementSubject(row.subject),
        sourceThreadId: row.source_thread_id,
        sourceMessageId: row.source_message_id,
        agentTaskId: row.agent_task_id,
        inboundAlertId: row.inbound_alert_id,
        operatorMessageId: row.id,
        parentNotificationId: row.notification_id,
      });
      return { outcome: "claimed", message: row, record };
    });
    claimed = claim.immediate();
  } catch (err) {
    console.error(`operator channel: acknowledgement for operator message #${operatorMessageId} could not start: ${sanitizeError(err)}`);
    return { outcome: "failed", error: sanitizeError(err) };
  }
  if (claimed.outcome !== "claimed") return { outcome: claimed.outcome };

  const { message, record } = claimed;
  // Thread the acknowledgement onto the operator's own message: its References
  // (or, without them, its In-Reply-To) followed by its Message-ID.
  const ancestors = parseMessageIdList(message.references_header);
  const chain = ancestors.length ? ancestors : parseMessageIdList(message.in_reply_to);
  const ownId = message.mime_message_id;
  const references = ownId ? [...chain.filter((id) => id !== ownId), ownId] : chain;
  const inReplyTo = ownId || chain.at(-1) || null;

  const result = await deliverNotification(record, {
    text: buildAcknowledgementText(message),
    inReplyTo,
    references,
    autoSubmitted: "auto-replied",
    send,
    now,
  });

  if (result.outcome === "sent") {
    db.prepare(
      `UPDATE operator_messages SET ack_state = 'sent', ack_sent_at = ?, ack_error = NULL, updated_at = datetime('now')
       WHERE id = ? AND ack_state = 'sending'`,
    ).run(new Date(now()).toISOString(), message.id);
    return { outcome: "sent", notificationId: record.id, messageId: record.rfc_message_id };
  }
  db.prepare(
    `UPDATE operator_messages
     SET ack_state = CASE WHEN ack_attempts >= ? THEN 'failed' ELSE 'pending' END,
         ack_error = ?, updated_at = datetime('now')
     WHERE id = ? AND ack_state = 'sending'`,
  ).run(NOTIFY_MAX_ATTEMPTS, result.error, message.id);
  return { outcome: "failed", notificationId: record.id, error: result.error };
}

/** Retries acknowledgements left pending by a failed send, or claimed by a process that died mid-send. */
export async function retryPendingAcknowledgements({ limit = 5, send, now = Date.now } = {}) {
  if (!isNotifyConfigured()) return { attempted: 0 };
  const staleBefore = new Date(now() - ACK_SENDING_STALE_MS).toISOString();
  const ids = db.prepare(
    `SELECT id FROM operator_messages
     WHERE classification IN ('operator-linked','operator-unlinked')
       AND (ack_state = 'pending' OR (ack_state = 'sending' AND ack_last_attempt_at < ?))
     ORDER BY received_at ASC, id ASC LIMIT ?`,
  ).all(staleBefore, limit).map((r) => r.id);
  for (const id of ids) {
    await sendOperatorAcknowledgement(id, { ...(send ? { send } : {}), now });
  }
  return { attempted: ids.length };
}

let sweeping = false;

/** Started from startServer() only -- importing this module starts nothing. */
export function startOperatorChannel() {
  // Deliberately never logs the configured operator address itself.
  console.log(
    `operator channel: operator recognition ${isOperatorChannelConfigured() ? "enabled" : "disabled (MAIL_AGENT_OPERATOR_EMAIL not set)"}; acknowledgements ${isNotifyConfigured() ? "enabled" : "disabled"}.`,
  );
  setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await retryPendingAcknowledgements();
    } catch (err) {
      console.error(`operator channel: acknowledgement retry pass failed: ${sanitizeError(err)}`);
    } finally {
      sweeping = false;
    }
  }, ACK_RETRY_INTERVAL_MS).unref();
}

// ---------------------------------------------------------------------------
// Read-only views for the operator UI. Neither exposes the sender address,
// envelope, identity evidence or header values: the browser only needs the
// note itself. There is deliberately no write API for operator messages at
// all -- their relationships are fixed when the delivery is stored.
// ---------------------------------------------------------------------------

const ACK_LABELS = {
  pending: "Acknowledgement pending",
  sending: "Acknowledging",
  sent: `${AGENT_NAME} acknowledged`,
  failed: "Acknowledgement failed",
  skipped: "Not acknowledged",
};

function attachmentsByOperatorMessage(ids) {
  const byMessage = new Map();
  if (!ids.length) return byMessage;
  const rows = db
    .prepare(
      `SELECT id, operator_message_id, filename, content_type, size_bytes FROM operator_message_attachments
       WHERE operator_message_id IN (${ids.map(() => "?").join(",")}) ORDER BY id ASC`,
    )
    .all(...ids);
  for (const a of rows) {
    if (!byMessage.has(a.operator_message_id)) byMessage.set(a.operator_message_id, []);
    byMessage.get(a.operator_message_id).push({ id: a.id, filename: a.filename, contentType: a.content_type, sizeBytes: a.size_bytes });
  }
  return byMessage;
}

function contextLabel(row) {
  if (row.classification === OPERATOR_CLASSIFICATION.UNLINKED) return `Not linked to a ${AGENT_NAME} notification`;
  if (row.inbound_alert_id) return "Reply to a dead-letter alert";
  if (row.notification_kind === NOTIFICATION_KIND.SAM_ANALYSIS) return "The linked conversation no longer exists";
  if (row.notification_kind === NOTIFICATION_KIND.OPERATOR_ACK) return `Reply to one of ${AGENT_NAME}'s acknowledgements`;
  return `Reply to a ${AGENT_NAME} notification`;
}

function shapeNote(row, attachments) {
  return {
    id: row.id,
    channel: "Email",
    classification: row.classification,
    subject: row.subject,
    bodyText: normalizeForDisplay(row.body_text),
    receivedAt: row.received_at,
    relatesToMessageId: row.source_message_id,
    acknowledgement: ACK_LABELS[row.ack_state] || null,
    attachments: attachments.get(row.id) || [],
  };
}

/** Operator notes correlated to this conversation, oldest first. */
export function listOperatorNotesForThread(threadId) {
  const rows = db
    .prepare(
      `SELECT * FROM operator_messages
       WHERE source_thread_id = ? AND classification = 'operator-linked'
       ORDER BY received_at ASC, id ASC`,
    )
    .all(threadId);
  const attachments = attachmentsByOperatorMessage(rows.map((r) => r.id));
  return [...rows.map((r) => shapeNote(r, attachments)), ...listTelegramNotesForThread(threadId)]
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.channel.localeCompare(b.channel) || a.id - b.id);
}

/** Recent operator messages that belong to no conversation (unlinked, or their conversation is gone). */
export function listOperatorActivity({ limit = 50 } = {}) {
  const rows = db
    .prepare(
      `SELECT om.*, n.kind AS notification_kind
       FROM operator_messages om LEFT JOIN operator_notifications n ON n.id = om.notification_id
       WHERE om.classification IN ('operator-linked','operator-unlinked') AND om.source_thread_id IS NULL
       ORDER BY om.received_at DESC, om.id DESC LIMIT ?`,
    )
    .all(limit);
  const attachments = attachmentsByOperatorMessage(rows.map((r) => r.id));
  return [
    ...rows.map((r) => ({ ...shapeNote(r, attachments), context: contextLabel(r) })),
    ...listTelegramActivity({ limit }),
  ].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.channel.localeCompare(b.channel) || b.id - a.id).slice(0, limit);
}

/** One stored attachment, addressed by BOTH ids so it can only be read through the message it belongs to. */
export function getOperatorMessageAttachment(operatorMessageId, attachmentId) {
  return (
    db
      .prepare(
        `SELECT filename, content_type, size_bytes, content FROM operator_message_attachments
         WHERE id = ? AND operator_message_id = ?`,
      )
      .get(attachmentId, operatorMessageId) || null
  );
}
