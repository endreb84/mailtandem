// Storage side of an inbound delivery: dedup, thread lookup, the message
// insert itself, and queuing an agent task. Split out of server.js's
// POST /inbound route so this logic (in particular the dedup behavior) can
// be exercised directly in tests without booting the HTTP server -- the
// route's own job stays limited to authenticating and shape-validating the
// Worker's payload before handing off to this.
import { db } from "./db.js";
import { findOrCreateThread, normalizeEmail } from "./threading.js";
import { insertAttachments } from "./attachments.js";
import { queueAgentTask } from "./agent/tasks.js";
import { MAX_MESSAGE_ID_HEADER_CHARS } from "./message-ids.js";
import {
  OPERATOR_CLASSIFICATION,
  classifyInbound,
  findExistingOperatorMessage,
  recordOperatorMessage,
} from "./operator-channel.js";

// The Worker assigns every accepted SMTP delivery a crypto.randomUUID() at
// receipt (see worker/inbound.js). Accepted case-insensitively, stored
// lowercase.
const DELIVERY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidDeliveryId(value) {
  return typeof value === "string" && DELIVERY_ID_RE.test(value);
}

/**
 * Blocked sender mail resolves to { blocked: true } without any writes.
 * Customer mail resolves to { duplicate, matchedBy?, messageId, threadId }.
 * Mail recognized on Sam's operator channel (Phase 3C.1, see
 * src/operator-channel.js) instead resolves to { duplicate, matchedBy?,
 * channel: "operator", operatorMessageId, classification, ackState? } and
 * touches no customer table.
 */
const BLOCKED_SENDER_DOMAINS = new Set((process.env.INBOUND_BLOCKED_SENDER_DOMAINS || "")
  .split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean));

export function insertInboundMessage({
  deliveryId,
  from,
  fromName,
  envelopeFrom,
  to,
  subject,
  text,
  messageId,
  inReplyTo,
  references,
  autoSubmitted,
  occurredAt,
  attachments,
}) {
  // Check both the parsed MIME sender and the SMTP envelope.
  if ([from, envelopeFrom].some((address) =>
    typeof address === "string" && BLOCKED_SENDER_DOMAINS.has(address.trim().toLowerCase().split("@").at(-1))
      && address.includes("@"))) {
    return { blocked: true };
  }

  const cleanDeliveryId = isValidDeliveryId(deliveryId) ? deliveryId.toLowerCase() : null;
  const cleanMessageId = typeof messageId === "string" && messageId.trim() ? messageId.trim() : null;

  const toNormalized = normalizeEmail(to);
  const subjectSafe = typeof subject === "string" && subject.trim() ? subject.trim() : "(no subject)";
  const occurred = occurredAt && !Number.isNaN(Date.parse(occurredAt))
    ? new Date(occurredAt).toISOString()
    : new Date().toISOString();
  const fromNameSafe = typeof fromName === "string" && fromName.trim() ? fromName.trim().slice(0, 255) : null;
  const envelopeFromSafe = typeof envelopeFrom === "string" && envelopeFrom.trim() ? envelopeFrom.trim() : null;
  const referencesSafe = typeof references === "string" && references.trim()
    ? references.trim().slice(0, MAX_MESSAGE_ID_HEADER_CHARS)
    : null;

  // The duplicate check and every write it guards -- thread bump, message,
  // attachments, agent task -- are one write-locked transaction. A redelivery
  // can never observe a half-written ingestion, and a crash can never leave a
  // committed message without its task (which a later redelivery, answered as
  // a duplicate, would then never create).
  const ingest = db.transaction(() => {
    const existingOperator = findExistingOperatorMessage(cleanDeliveryId, cleanMessageId, toNormalized);
    if (existingOperator) return { duplicate: true, channel: "operator", ...existingOperator };
    const existing = findExistingInbound(cleanDeliveryId, cleanMessageId, toNormalized);
    if (existing) return { duplicate: true, ...existing };

    // Phase 3C.1: operator-channel mail (and our own notifications coming
    // back) is decided before anything customer-facing happens, and never
    // reaches the thread/message/agent-task writes below.
    const classified = classifyInbound({
      to: toNormalized,
      from,
      messageId: cleanMessageId,
      inReplyTo: typeof inReplyTo === "string" ? inReplyTo : undefined,
      references: referencesSafe ?? undefined,
    });
    if (classified.classification !== OPERATOR_CLASSIFICATION.EXTERNAL) {
      const stored = recordOperatorMessage(classified, {
        deliveryId: cleanDeliveryId,
        mailbox: toNormalized,
        from,
        fromName: fromNameSafe,
        envelopeFrom: envelopeFromSafe,
        subject: subjectSafe,
        text,
        messageId: cleanMessageId,
        inReplyTo: typeof inReplyTo === "string" ? inReplyTo : undefined,
        references: referencesSafe ?? undefined,
        autoSubmitted,
        receivedAt: occurred,
        attachments,
      });
      return { duplicate: false, channel: "operator", ...stored };
    }

    const threadId = findOrCreateThread({
      mailboxAddress: toNormalized,
      counterpartEmail: from,
      subject: subjectSafe,
      occurredAt: occurred,
      markUnread: true,
    });

    const { lastInsertRowid } = db.prepare(
      `INSERT INTO messages (thread_id, direction, from_email, from_name, envelope_from, to_email, subject, body_text, message_id, in_reply_to, references_header, inbound_delivery_id, created_at)
       VALUES (?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      threadId,
      normalizeEmail(from),
      fromNameSafe,
      envelopeFromSafe,
      toNormalized,
      subjectSafe,
      text.slice(0, 200_000),
      cleanMessageId,
      inReplyTo || null,
      referencesSafe,
      cleanDeliveryId,
      occurred,
    );
    insertAttachments(lastInsertRowid, attachments || []);

    // Only newly-arrived mail gets a task -- historical mail is never
    // auto-enqueued just because the agent turns on later (see queueAgentTask).
    queueAgentTask(lastInsertRowid, threadId);

    return { duplicate: false, messageId: lastInsertRowid, threadId };
  });

  return ingest.immediate();
}

/**
 * Durable Queue delivery is at-least-once, and the app's 2xx can be lost
 * after the insert committed, so the same delivery can arrive again. Its
 * Worker-assigned delivery id is checked first: it identifies one SMTP
 * delivery even when the mail has no Message-ID.
 *
 * The MIME Message-ID remains the secondary, legacy check (a pre-Phase-2C
 * Worker sends no delivery id), scoped to the receiving managed mailbox: one
 * email addressed to both Info and Sam is two legitimate inbound messages,
 * while a retry or re-send of it to the same mailbox is still a duplicate.
 * `mailbox` is the normalized recipient, exactly as stored in to_email.
 * Mail with neither id is always inserted, same as before either check existed.
 */
function findExistingInbound(deliveryId, messageId, mailbox) {
  if (deliveryId) {
    const row = db.prepare(`SELECT id, thread_id FROM messages WHERE inbound_delivery_id = ?`).get(deliveryId);
    if (row) return { matchedBy: "delivery-id", messageId: row.id, threadId: row.thread_id };
  }
  if (messageId) {
    const row = db
      .prepare(`SELECT id, thread_id FROM messages WHERE direction = 'inbound' AND message_id = ? AND to_email = ?`)
      .get(messageId, mailbox);
    if (row) return { matchedBy: "message-id", messageId: row.id, threadId: row.thread_id };
  }
  return null;
}
