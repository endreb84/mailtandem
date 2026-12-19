import { AGENT_NAME } from "../sam-identity.js";
// Phase 3C.2A Telegram operator channel. This module can send only Telegram
// bot messages; it has no SMTP, outbound-draft or LLM dependency. Phase 3C.2C
// adds inline proposal controls: their callbacks are persisted and validated in
// controls.js, and a confirmed send is executed elsewhere
// (src/telegram-approval.js), never from here. Phase 4A (D-023): operator text
// becomes a durable chat request that the agent runner answers; this module
// only stores it and never calls a model itself.
import { timingSafeEqual } from "node:crypto";
import { openComposeForDirectChat } from "../compose-proposals.js";
import { db } from "../db.js";
import { normalizeForDisplay } from "../text-normalize.js";
import { sanitizeError } from "../sanitize-error.js";
import { createTelegramClient, telegramErrorText } from "./client.js";
import { TELEGRAM_CONFIG, isTelegramConfigured } from "./config.js";
import { createRevisionControl, storeTelegramCallback } from "./controls.js";
import { controlForNotification, ensureNotificationParts, sha256, splitTelegramText, TELEGRAM_MAX_PART_CHARS } from "./outbox.js";
import { acceptTelegramRevisionInstruction, isReservedSendCommand } from "./revision-intake.js";
import { buildOperatorBriefing } from "../agent/briefing.js";
import { isAgentConfigured, isObserveMode } from "../agent/config.js";

export { splitTelegramText, TELEGRAM_MAX_PART_CHARS };
export const TELEGRAM_MAX_ATTEMPTS = 3;
export const TELEGRAM_SENDING_STALE_MS = 10 * 60 * 1000;
const RETRY_INTERVAL_MS = 60 * 1000;
const MAX_INBOUND_TEXT_CHARS = 10_000;
// Longest operator message Sam will take as a chat request (D-023).
export const MAX_CHAT_REQUEST_CHARS = 4000;
// Below this relevance a new-mail notification arrives without a sound.
export const QUIET_RELEVANCE_BELOW = 20;

// Fixed replies for the cases Sam answers without a model: /start, content it
// cannot read, send-like text, and the note-only fallback used while the
// agent is off or not configured.
export const TELEGRAM_ACK_TEXT = Object.freeze({
  linked: "Got it. I saved that as a note on this conversation.",
  unlinked: "Got it. I saved that as a note.",
  unsupported: "I can only read text messages for now.",
  start: "MailTandem is connected. I'll post new mail here. Reply to any of my messages to ask about that email, change a proposed reply or ask for one, or just write to me with a question about the inbox, to have me write a new email from the assistant mailbox, or to follow up in a conversation.",
});

/** Whether Sam can answer typed messages right now (agent on and configured). */
export function isSamChatAvailable() {
  return isObserveMode() && isAgentConfigured();
}

function revisionAcknowledgement(message) {
  const revision = message.revision_id
    ? db.prepare(`SELECT version FROM sam_reply_revisions WHERE id = ?`).get(message.revision_id)
    : null;
  const latest = message.suggestion_id
    ? db.prepare(`SELECT version FROM sam_reply_revisions WHERE suggestion_id = ? ORDER BY version DESC LIMIT 1`).get(message.suggestion_id)
    : null;
  switch (message.revision_outcome) {
    case "accepted":
      return `Got it. I'm revising proposal v${revision?.version || 1}.`;
    case "reserved-send":
      return latest
        ? `Typing that won't send anything. Tap Send on the latest proposal (v${latest.version}) and confirm, and it goes out.`
        : "Typing that won't send anything. Sending only happens with the Send button on a proposal, followed by Confirm Send.";
    case "stale":
      return `That proposal is no longer current. The latest is v${latest?.version || "?"}. Reply to that one if you want me to change it.`;
    case "busy":
      return "I'm already revising that proposal. Wait for the next version, then tell me what else to change.";
    case "too-long":
      return "That's too long for an editing instruction (the limit is 2,000 characters). Could you shorten it?";
    case "chat-too-long":
      return `That's longer than I can take in one message (${MAX_CHAT_REQUEST_CHARS.toLocaleString("en-US")} characters). Could you shorten it?`;
    default:
      return null;
  }
}

function idString(value) {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return value;
  return Number.isSafeInteger(value) ? String(value) : null;
}

export function webhookSecretMatches(received, expected = TELEGRAM_CONFIG.webhookSecret) {
  if (typeof received !== "string" || !received || typeof expected !== "string" || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeLine(value, fallback, max = 500) {
  const text = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return (text || fallback).slice(0, max);
}

function senderLabel(message) {
  const address = safeLine(message.from_email, "unknown sender", 320);
  const name = safeLine(message.from_name, "", 160);
  return name ? `${name} <${address}>` : address;
}

function attachmentLines(messageId) {
  const rows = db.prepare(
    `SELECT filename, content_type, size_bytes FROM attachments WHERE message_id = ? ORDER BY id ASC`,
  ).all(messageId);
  if (!rows.length) return [];
  return ["", `Attachments: ${rows.map((row) => `${safeLine(row.filename, "attachment", 255)} (${safeLine(row.content_type, "file", 120)}, ${row.size_bytes} bytes)`).join("; ")}`];
}

export function renderTaskNotification(taskId) {
  const row = db.prepare(
    `SELECT t.*, m.from_email, m.from_name, m.subject, th.mailbox_address,
            s.id AS suggestion_id, s.status AS suggestion_status, s.body_text AS suggestion_body,
            r.id AS revision_id, r.version AS revision_version, r.body_text AS revision_body
     FROM agent_tasks t
     JOIN messages m ON m.id = t.message_id
     JOIN threads th ON th.id = t.thread_id
     JOIN sam_reply_suggestions s ON s.agent_task_id = t.id
     LEFT JOIN sam_reply_revisions r ON r.suggestion_id = s.id AND r.version = 1
     WHERE t.id = ? AND t.state = 'analyzed' AND s.status IN ('suggested','no_reply','failed')`,
  ).get(taskId);
  if (!row) throw new Error("Telegram notification task is not terminal");

  // Two separate layers from the shared briefing model (src/agent/briefing.js):
  // what the sender is saying, then Sam's own take. The proposed reply is the
  // exact persisted v1 revision body, placed on its own lines unchanged.
  const briefing = buildOperatorBriefing(row);
  if (row.suggestion_status === "no_reply") {
    // Compact (D-023): who, what they say, and Sam's take, without labels or
    // disclaimers. Delivered silently (see ensureTaskNotification); replying
    // still reaches Sam.
    const lines = [
      `No reply needed · ${senderLabel(row)}`,
      safeLine(row.subject, "(no subject)", 500),
      ...(briefing.summary ? ["", briefing.summary] : []),
      "",
      briefing.take || `${AGENT_NAME}'s analysis is available in the inbox.`,
      "",
      "Reply if you want a draft anyway or have a question about it.",
    ];
    return { row, text: lines.join("\n") };
  }
  const title = row.suggestion_status === "suggested"
    ? `${AGENT_NAME}: reply suggested`
    : `${AGENT_NAME}: reply suggestion unavailable`;
  const lines = [
    title,
    "",
    `Mailbox: ${safeLine(row.mailbox_address, "unknown")}`,
    `From: ${senderLabel(row)}`,
    `Subject: ${safeLine(row.subject, "(no subject)", 500)}`,
    ...attachmentLines(row.message_id),
  ];
  if (briefing.summary) lines.push("", "What they're saying:", briefing.summary);
  lines.push("", "My take:", briefing.take || `${AGENT_NAME}'s analysis is available in the inbox.`);
  if (row.suggestion_status === "suggested") {
    lines.push("", "Proposed reply:", row.revision_body || row.suggestion_body);
  } else {
    lines.push("", "I couldn't prepare a reply suggestion. The message and analysis remain available in the inbox.");
  }
  lines.push(
    "",
    row.suggestion_status === "suggested"
      ? "Reply here to ask me about it or tell me what to change, or use the buttons below."
      : "Reply here if you want me to try a draft or have a question about it.",
  );
  return { row, text: lines.join("\n") };
}

function ensureTaskNotification(taskId) {
  if (!isTelegramConfigured()) return null;
  const eligible = db.prepare(
    `SELECT id FROM sam_reply_suggestions WHERE agent_task_id = ? AND telegram_eligible_at IS NOT NULL`,
  ).get(taskId);
  if (!eligible) return null;
  const rendered = renderTaskNotification(taskId);
  const ensure = db.transaction(() => {
    const silent = rendered.row.suggestion_status === "no_reply"
      || (Number.isFinite(rendered.row.relevance_score) && rendered.row.relevance_score < QUIET_RELEVANCE_BELOW);
    db.prepare(
      `INSERT INTO telegram_notifications
         (kind, chat_id, source_thread_id, source_message_id, agent_task_id, suggestion_id,
          revision_id, silent, status, rendered_text, rendered_sha256)
       VALUES ('sam-analysis', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT DO NOTHING`,
    ).run(
      TELEGRAM_CONFIG.operatorChatId,
      rendered.row.thread_id,
      rendered.row.message_id,
      rendered.row.id,
      rendered.row.suggestion_id,
      rendered.row.revision_id,
      silent ? 1 : 0,
      rendered.text,
      sha256(rendered.text),
    );
    const notification = db.prepare(
      `SELECT * FROM telegram_notifications WHERE kind = 'sam-analysis' AND agent_task_id = ?`,
    ).get(taskId);
    if (!notification) throw new Error("could not create Telegram notification");
    if (!db.prepare(`SELECT 1 FROM telegram_notification_parts WHERE notification_id = ? LIMIT 1`).get(notification.id)) {
      // Phase 3C.2C: a successful proposal gets Send / Revise / Cancel on its
      // final part. Created only together with the parts, so a notification
      // persisted before this phase never acquires buttons retroactively.
      if (rendered.row.suggestion_status === "suggested" && notification.revision_id) {
        createRevisionControl({
          notificationId: notification.id,
          suggestionId: notification.suggestion_id,
          revisionId: notification.revision_id,
        });
      }
      ensureNotificationParts(notification);
    }
    return notification;
  });
  return ensure.immediate();
}

let configuredClient;

/** Test-only injection seam, matching mailer's transport shape. Production never calls it. */
export function configureTelegramClient({ client } = {}) {
  configuredClient = client;
}

function telegramClient() {
  return configuredClient || createTelegramClient({ token: TELEGRAM_CONFIG.botToken });
}

export async function deliverTelegramNotification(notificationId, { client = telegramClient(), now = Date.now } = {}) {
  const nowMs = now();
  const staleBefore = new Date(nowMs - TELEGRAM_SENDING_STALE_MS).toISOString();
  const claimed = db.prepare(
    `UPDATE telegram_notifications
     SET status = 'sending', attempt_count = attempt_count + 1, last_attempt_at = ?, updated_at = datetime('now')
     WHERE id = ? AND attempt_count < ?
       AND (status = 'pending' OR (status = 'sending' AND last_attempt_at < ?))
     RETURNING *`,
  ).get(new Date(nowMs).toISOString(), notificationId, TELEGRAM_MAX_ATTEMPTS, staleBefore);
  if (!claimed) return { outcome: "skipped" };

  try {
    ensureNotificationParts(claimed);
    const parts = db.prepare(
      `SELECT * FROM telegram_notification_parts WHERE notification_id = ? ORDER BY part_index ASC`,
    ).all(claimed.id);
    for (const part of parts) {
      if (part.telegram_message_id) continue;
      const replyMarkup = deliverableMarkup(claimed, part, now);
      const sent = await client.sendMessage({
        chatId: claimed.chat_id,
        text: part.text,
        // Acknowledgements and Sam's chat answers are threaded onto the
        // operator's own message; only the first part carries the reply link.
        ...(claimed.reply_to_message_id && part.part_index === 0
          ? { replyToMessageId: claimed.reply_to_message_id }
          : {}),
        ...(replyMarkup ? { replyMarkup } : {}),
        ...(claimed.silent ? { silent: true } : {}),
      });
      const sentAt = new Date(now()).toISOString();
      db.prepare(
        `UPDATE telegram_notification_parts SET telegram_message_id = ?, sent_at = ?
         WHERE id = ? AND telegram_message_id IS NULL`,
      ).run(sent.messageId, sentAt, part.id);
      if (part.part_index === 0) {
        db.prepare(`UPDATE telegram_notifications SET telegram_message_id = ? WHERE id = ?`)
          .run(sent.messageId, claimed.id);
      }
      if (part.reply_markup) recordControlMessage(claimed, sent.messageId, Boolean(replyMarkup), sentAt);
    }
    const sentAt = new Date(now()).toISOString();
    db.prepare(
      `UPDATE telegram_notifications SET status = 'sent', sent_at = COALESCE(sent_at, ?), last_error = NULL,
       updated_at = datetime('now') WHERE id = ? AND status = 'sending'`,
    ).run(sentAt, claimed.id);
    if (claimed.kind === "operator-ack") {
      db.prepare(
        `UPDATE telegram_operator_messages SET ack_state = 'sent', ack_sent_at = ?, ack_error = NULL,
         updated_at = datetime('now') WHERE id = ?`,
      ).run(sentAt, claimed.operator_message_id);
    }
    return { outcome: "sent" };
  } catch (error) {
    const safe = telegramErrorText(error);
    const terminal = claimed.attempt_count >= TELEGRAM_MAX_ATTEMPTS;
    db.prepare(
      `UPDATE telegram_notifications SET status = ?, last_error = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'sending'`,
    ).run(terminal ? "failed" : "pending", safe, claimed.id);
    if (claimed.kind === "operator-ack") {
      db.prepare(
        `UPDATE telegram_operator_messages SET ack_state = ?, ack_error = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(terminal ? "failed" : "pending", safe, claimed.operator_message_id);
    }
    return { outcome: terminal ? "failed-final" : "failed", error: safe };
  }
}

/**
 * The persisted markup for a part, unless what it controls stopped being
 * actionable before delivery (a superseded or cancelled proposal, a stale or
 * expired confirmation): then the message goes out without buttons. Server-side
 * validation of every callback remains the authority either way.
 */
function deliverableMarkup(notification, part, now) {
  if (!part.reply_markup) return null;
  const control = controlForNotification(notification.id);
  if (control) return control.status === "active" ? JSON.parse(part.reply_markup) : null;
  if (notification.confirmation_id) {
    const confirmation = db.prepare(`SELECT status, expires_at FROM telegram_send_confirmations WHERE id = ?`)
      .get(notification.confirmation_id);
    return confirmation?.status === "pending" && Date.parse(confirmation.expires_at) > now()
      ? JSON.parse(part.reply_markup)
      : null;
  }
  return JSON.parse(part.reply_markup);
}

/** Binds a control or confirmation to the exact Telegram message that carries its buttons. */
function recordControlMessage(notification, messageId, withMarkup, sentAt) {
  const cleared = withMarkup ? null : sentAt;
  db.prepare(
    `UPDATE telegram_revision_controls SET telegram_message_id = ?, markup_cleared_at = COALESCE(markup_cleared_at, ?),
     updated_at = datetime('now') WHERE notification_id = ? AND telegram_message_id IS NULL`,
  ).run(messageId, cleared, notification.id);
  db.prepare(
    `UPDATE telegram_send_confirmations SET telegram_message_id = ?, markup_cleared_at = COALESCE(markup_cleared_at, ?)
     WHERE notification_id = ? AND telegram_message_id IS NULL`,
  ).run(messageId, cleared, notification.id);
}

export async function processTelegramNotificationForTask(taskId, options = {}) {
  try {
    const record = ensureTaskNotification(taskId);
    if (!record || record.status === "sent" || record.status === "failed") return { outcome: "skipped" };
    return await deliverTelegramNotification(record.id, options);
  } catch (error) {
    console.error(`Telegram operator channel: task notification could not be prepared: ${sanitizeError(error)}`);
    return { outcome: "failed", error: sanitizeError(error) };
  }
}

function findNotificationByTelegramMessage(chatId, messageId) {
  if (!chatId || !messageId) return null;
  return db.prepare(
    `SELECT n.* FROM telegram_notification_parts p
     JOIN telegram_notifications n ON n.id = p.notification_id
     WHERE p.chat_id = ? AND p.telegram_message_id = ? AND p.sent_at IS NOT NULL`,
  ).get(chatId, messageId) || null;
}

function isStartCommand(text) {
  return typeof text === "string" && /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text.trim());
}

function acknowledgementFor(classification) {
  return TELEGRAM_ACK_TEXT[classification] || TELEGRAM_ACK_TEXT.unlinked;
}

function ensureAcknowledgement(message) {
  const text = revisionAcknowledgement(message) || acknowledgementFor(message.classification);
  db.prepare(
    `INSERT INTO telegram_notifications
       (kind, chat_id, source_thread_id, source_message_id, agent_task_id, suggestion_id,
        revision_id, operator_message_id, parent_notification_id, reply_to_message_id, status, rendered_text, rendered_sha256)
     VALUES ('operator-ack', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run(
    TELEGRAM_CONFIG.operatorChatId,
    message.source_thread_id,
    message.source_message_id,
    message.agent_task_id,
    message.suggestion_id,
    message.revision_id,
    message.id,
    message.notification_id,
    message.telegram_message_id,
    text,
    sha256(text),
  );
  const notification = db.prepare(
    `SELECT * FROM telegram_notifications WHERE kind = 'operator-ack' AND operator_message_id = ?`,
  ).get(message.id);
  if (!db.prepare(`SELECT 1 FROM telegram_notification_parts WHERE notification_id = ?`).get(notification.id)) {
    db.prepare(
      `INSERT INTO telegram_notification_parts (notification_id, part_index, chat_id, text, text_sha256)
       VALUES (?, 0, ?, ?, ?)`,
    ).run(notification.id, notification.chat_id, text, sha256(text));
  }
  return notification;
}

export function storeTelegramUpdate(update, { now = Date.now } = {}) {
  // Inline-button presses have their own deduplicated store and validation.
  if (update && typeof update === "object" && "callback_query" in update) {
    return { kind: "callback", ...storeTelegramCallback(update, { now }) };
  }
  const updateId = idString(update?.update_id);
  if (!updateId) return { accepted: false, reason: "invalid-update-id" };
  const message = update?.message;
  const messageId = idString(message?.message_id);
  const senderUserId = idString(message?.from?.id);
  const chatId = idString(message?.chat?.id);
  const chatType = typeof message?.chat?.type === "string" ? message.chat.type.slice(0, 32) : null;
  const replyToMessageId = idString(message?.reply_to_message?.message_id);
  const operator = Boolean(
    messageId
    && senderUserId === TELEGRAM_CONFIG.operatorUserId
    && chatId === TELEGRAM_CONFIG.operatorChatId
    && chatType === "private"
    && message?.from?.is_bot !== true,
  );
  const hasText = typeof message?.text === "string";
  const linked = operator && hasText ? findNotificationByTelegramMessage(chatId, replyToMessageId) : null;
  const classification = !operator
    ? "non-operator"
    : isStartCommand(message.text)
      ? "start"
      : !hasText
        ? "unsupported"
        : linked
          ? "linked"
          : "unlinked";
  const context = linked || {};
  const receivedDate = Number.isSafeInteger(message?.date) && message.date >= 0
    ? new Date(message.date * 1000)
    : null;
  const receivedAt = receivedDate && !Number.isNaN(receivedDate.getTime())
    ? receivedDate.toISOString()
    : new Date(now()).toISOString();

  const store = db.transaction(() => {
    const existing = db.prepare(`SELECT * FROM telegram_operator_messages WHERE update_id = ?`).get(updateId);
    if (existing) return { duplicate: true, message: existing };
    if (chatId && messageId) {
      const nativeDuplicate = db.prepare(
        `SELECT * FROM telegram_operator_messages WHERE chat_id = ? AND telegram_message_id = ?`,
      ).get(chatId, messageId);
      if (nativeDuplicate) return { duplicate: true, message: nativeDuplicate };
    }
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO telegram_operator_messages
       (update_id, telegram_message_id, sender_user_id, chat_id, chat_type, reply_to_message_id,
        notification_id, source_thread_id, source_message_id, agent_task_id, suggestion_id,
        classification, status, text, received_at, ack_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      updateId,
      messageId,
      senderUserId,
      chatId,
      chatType,
      replyToMessageId,
      linked?.id ?? null,
      context.source_thread_id ?? null,
      context.source_message_id ?? null,
      context.agent_task_id ?? null,
      context.suggestion_id ?? null,
      classification,
      operator ? "received" : "ignored",
      operator && hasText ? message.text.slice(0, MAX_INBOUND_TEXT_CHARS) : null,
      receivedAt,
      operator ? "pending" : "not-applicable",
    );
    let stored = db.prepare(`SELECT * FROM telegram_operator_messages WHERE id = ?`).get(lastInsertRowid);
    let chatRequestId = null;
    const conversational = operator && (classification === "linked" || classification === "unlinked");
    if (conversational && linked?.purpose === "revise-prompt" && linked.compose_id == null) {
      // The operator pressed Revise: the reply is an editing instruction for
      // that exact version, straight into the D-017 queue.
      acceptTelegramRevisionInstruction(stored, linked);
    } else if (conversational && isReservedSendCommand(stored.text)) {
      // Deterministic safety rail (D-017/D-023): send-like text never reaches
      // a model and never sends.
      markOutcome(stored.id, "reserved-send");
    } else if (conversational && isSamChatAvailable()) {
      if (stored.text.length > MAX_CHAT_REQUEST_CHARS) {
        markOutcome(stored.id, "chat-too-long");
      } else if (stored.text.trim()) {
        chatRequestId = createChatRequest(stored, linked);
      }
    }
    stored = db.prepare(`SELECT * FROM telegram_operator_messages WHERE id = ?`).get(lastInsertRowid);
    if (operator && !chatRequestId) ensureAcknowledgement(stored);
    return { duplicate: false, message: stored, chatRequestId };
  });
  return { accepted: true, kind: "message", ...store.immediate() };
}

function markOutcome(operatorMessageId, outcome) {
  db.prepare(
    `UPDATE telegram_operator_messages SET revision_outcome = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(outcome, operatorMessageId);
}

/**
 * One durable chat request per operator text (D-023). Context links come only
 * from the persisted notification the operator replied to; an unlinked message
 * carries none, except that it is about Sam's newest still-open new email or
 * follow-up, if any (D-025/D-026), fixed now rather than when Sam gets to it. Sam answers it later
 * from the agent runner, so this message gets no fixed acknowledgement.
 */
function createChatRequest(operatorMessage, linkedNotification) {
  const composeId = linkedNotification ? linkedNotification.compose_id ?? null : openComposeForDirectChat();
  const inserted = db.prepare(
    `INSERT INTO sam_chat_requests
       (telegram_operator_message_id, linked, notification_id, source_thread_id, source_message_id,
        suggestion_id, revision_id, compose_id, request_text, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
  ).run(
    operatorMessage.id,
    linkedNotification ? 1 : 0,
    linkedNotification?.id ?? null,
    linkedNotification?.source_thread_id ?? null,
    linkedNotification?.source_message_id ?? null,
    linkedNotification?.suggestion_id ?? null,
    linkedNotification?.revision_id ?? null,
    composeId,
    operatorMessage.text,
  );
  db.prepare(
    `UPDATE telegram_operator_messages SET revision_outcome = 'chat', ack_state = 'not-applicable',
     updated_at = datetime('now') WHERE id = ?`,
  ).run(operatorMessage.id);
  return Number(inserted.lastInsertRowid);
}

/** Best-effort "typing..." while Sam works on an answer. Never throws. */
export async function sendTypingIndicator({ client = telegramClient() } = {}) {
  if (!isTelegramConfigured()) return;
  try {
    await client.sendChatAction({ chatId: TELEGRAM_CONFIG.operatorChatId, action: "typing" });
  } catch {
    // Cosmetic only; the answer is delivered through the durable outbox.
  }
}

export async function sendTelegramAcknowledgement(operatorMessageId, options = {}) {
  const now = options.now || Date.now;
  const nowMs = now();
  const staleBefore = new Date(nowMs - TELEGRAM_SENDING_STALE_MS).toISOString();
  const message = db.prepare(
    `UPDATE telegram_operator_messages
     SET ack_state = 'sending', ack_attempts = ack_attempts + 1, ack_last_attempt_at = ?, updated_at = datetime('now')
     WHERE id = ? AND ack_attempts < ?
       AND (ack_state = 'pending' OR (ack_state = 'sending' AND ack_last_attempt_at < ?))
     RETURNING *`,
  ).get(new Date(nowMs).toISOString(), operatorMessageId, TELEGRAM_MAX_ATTEMPTS, staleBefore);
  if (!message) {
    return { outcome: "skipped" };
  }
  const notification = ensureAcknowledgement(message);
  if (notification.status === "sent") {
    db.prepare(
      `UPDATE telegram_operator_messages SET ack_state = 'sent', ack_sent_at = COALESCE(ack_sent_at, ?),
       ack_error = NULL, updated_at = datetime('now') WHERE id = ?`,
    ).run(notification.sent_at || new Date(now()).toISOString(), message.id);
    return { outcome: "duplicate" };
  }
  const result = await deliverTelegramNotification(notification.id, {
    ...options,
    client: options.client || {
      async sendMessage(payload) {
        return (options.baseClient || telegramClient()).sendMessage({
          ...payload,
          replyToMessageId: message.telegram_message_id,
        });
      },
    },
  });
  if (result.outcome === "skipped") {
    db.prepare(
      `UPDATE telegram_operator_messages SET ack_state = 'pending', updated_at = datetime('now')
       WHERE id = ? AND ack_state = 'sending'`,
    ).run(message.id);
  }
  return result;
}

export async function retryPendingTelegram({ limit = 5, client, now = Date.now } = {}) {
  if (!isTelegramConfigured()) return { attempted: 0 };
  const eligible = db.prepare(
    `SELECT s.agent_task_id FROM sam_reply_suggestions s
     WHERE s.telegram_eligible_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM telegram_notifications n WHERE n.kind = 'sam-analysis' AND n.agent_task_id = s.agent_task_id)
     ORDER BY s.telegram_eligible_at ASC, s.id ASC LIMIT ?`,
  ).all(limit);
  for (const row of eligible) ensureTaskNotification(row.agent_task_id);

  const staleBefore = new Date(now() - TELEGRAM_SENDING_STALE_MS).toISOString();
  const notifications = db.prepare(
    `SELECT id, kind, operator_message_id FROM telegram_notifications
     WHERE attempt_count < ? AND (status = 'pending' OR (status = 'sending' AND last_attempt_at < ?))
     ORDER BY created_at ASC, id ASC LIMIT ?`,
  ).all(TELEGRAM_MAX_ATTEMPTS, staleBefore, limit);
  for (const row of notifications) {
    if (row.kind === "operator-ack") await sendTelegramAcknowledgement(row.operator_message_id, { ...(client ? { baseClient: client } : {}), now });
    else await deliverTelegramNotification(row.id, { ...(client ? { client } : {}), now });
  }
  await clearInactiveTelegramMarkup({ limit, ...(client ? { client } : {}) });
  return { attempted: notifications.length };
}

const MARKUP_CLEAR_MAX_ATTEMPTS = 3;
const MARKUP_TABLES = {
  control: `SELECT id, chat_id, telegram_message_id FROM telegram_revision_controls
    WHERE status <> 'active' AND telegram_message_id IS NOT NULL AND markup_cleared_at IS NULL AND markup_clear_attempts < ?
    ORDER BY id ASC LIMIT ?`,
  confirmation: `SELECT id, chat_id, telegram_message_id FROM telegram_send_confirmations
    WHERE (status <> 'pending' OR expires_at <= ?) AND telegram_message_id IS NOT NULL AND markup_cleared_at IS NULL
      AND markup_clear_attempts < ?
    ORDER BY id ASC LIMIT ?`,
};

/**
 * Best-effort removal of buttons that are no longer actionable: approved,
 * cancelled or superseded proposals, and used, abandoned or expired
 * confirmations. Only the keyboard is edited; a proposal's text is never
 * rewritten. Failure is harmless because every callback is re-validated.
 */
export async function clearInactiveTelegramMarkup({ client = telegramClient(), limit = 10, now = Date.now } = {}) {
  const work = [
    ...db.prepare(MARKUP_TABLES.control).all(MARKUP_CLEAR_MAX_ATTEMPTS, limit).map((row) => ({ ...row, table: "telegram_revision_controls" })),
    ...db.prepare(MARKUP_TABLES.confirmation).all(new Date(now()).toISOString(), MARKUP_CLEAR_MAX_ATTEMPTS, limit)
      .map((row) => ({ ...row, table: "telegram_send_confirmations" })),
  ];
  let cleared = 0;
  for (const row of work) {
    try {
      await client.editMessageReplyMarkup({ chatId: row.chat_id, messageId: row.telegram_message_id });
      db.prepare(`UPDATE ${row.table} SET markup_cleared_at = ?, markup_clear_attempts = markup_clear_attempts + 1 WHERE id = ?`)
        .run(new Date(now()).toISOString(), row.id);
      cleared += 1;
    } catch (error) {
      db.prepare(`UPDATE ${row.table} SET markup_clear_attempts = markup_clear_attempts + 1 WHERE id = ?`).run(row.id);
      console.error(`Telegram operator channel: could not remove inactive buttons: ${telegramErrorText(error)}`);
    }
  }
  return { cleared };
}

/**
 * Follow-up for one stored callback, run after the webhook has answered
 * Telegram: stop the button's loading state (once, with the stored short
 * text), deliver the message the callback scheduled, and remove any buttons
 * that just became inactive. Never reaches SMTP; a confirmed send is picked up
 * by the approval processor.
 */
export async function processTelegramCallbackEffects(callbackRowId, { client = telegramClient(), now = Date.now } = {}) {
  const row = db.prepare(`SELECT * FROM telegram_callback_queries WHERE id = ?`).get(callbackRowId);
  if (!row) return { outcome: "skipped" };
  // A callback can only be answered once and only briefly after the press, so
  // this is a single claimed attempt, never retried later.
  const won = db.prepare(
    `UPDATE telegram_callback_queries SET answer_state = 'sent', answered_at = ? WHERE id = ? AND answer_state = 'pending'`,
  ).run(new Date(now()).toISOString(), row.id).changes;
  if (won) {
    try {
      await client.answerCallbackQuery({ callbackQueryId: row.callback_query_id, text: row.answer_text || "" });
    } catch (error) {
      db.prepare(`UPDATE telegram_callback_queries SET answer_state = 'failed', answer_error = ? WHERE id = ?`)
        .run(telegramErrorText(error), row.id);
    }
  }
  const notification = db.prepare(`SELECT id, status FROM telegram_notifications WHERE callback_query_id = ?`).get(row.id);
  if (notification?.status === "pending") await deliverTelegramNotification(notification.id, { client, now });
  await clearInactiveTelegramMarkup({ client, now });
  return { outcome: "processed" };
}

let sweeping = false;
export function startTelegramChannel() {
  if (!isTelegramConfigured()) {
    console.warn("Telegram operator channel disabled: configuration is incomplete or invalid.");
    return;
  }
  console.log("Telegram operator channel enabled");
  const sweep = async () => {
    if (sweeping) return;
    sweeping = true;
    try { await retryPendingTelegram(); }
    catch (error) { console.error(`Telegram operator channel retry failed: ${sanitizeError(error)}`); }
    finally { sweeping = false; }
  };
  setImmediate(sweep);
  setInterval(sweep, RETRY_INTERVAL_MS).unref();
}

function shapeTelegramNote(row) {
  const request = row.revision_outcome === "accepted"
    ? db.prepare(
      `SELECT rq.status, r.version AS resulting_version
       FROM sam_reply_revision_requests rq
       LEFT JOIN sam_reply_revisions r ON r.id = rq.resulting_revision_id
       WHERE rq.telegram_operator_message_id = ?`,
    ).get(row.id)
    : null;
  const revisionStatus = row.revision_outcome === "accepted"
    ? request?.status === "succeeded"
      ? `Revision instruction · Produced v${request.resulting_version}`
      : request?.status === "no_change"
        ? "Revision instruction · No change"
        : request?.status === "failed"
          ? "Revision instruction · Revision failed"
          : "Revision instruction"
    : row.revision_outcome === "stale"
      ? "Stale revision"
      : row.revision_outcome === "busy"
        ? "Revision deferred"
        : row.revision_outcome === "reserved-send"
          ? "Send command stored as note"
          : row.revision_outcome === "too-long" || row.revision_outcome === "chat-too-long"
            ? `Too long for ${AGENT_NAME}`
            : null;
  // Phase 4A: what Sam did with a chat request, and its answer when it wrote one.
  const chat = db.prepare(
    `SELECT status, action, answer_text FROM sam_chat_requests WHERE telegram_operator_message_id = ?`,
  ).get(row.id);
  const chatStatus = !chat
    ? null
    : chat.status === "done"
      ? CHAT_ACTION_LABELS[chat.action] || `${AGENT_NAME} answered`
      : chat.status === "failed"
        ? `${AGENT_NAME} couldn't answer`
        : `${AGENT_NAME} is answering`;
  return {
    id: row.id,
    channel: "Telegram",
    classification: row.classification,
    subject: "Telegram operator note",
    bodyText: normalizeForDisplay(row.text || ""),
    receivedAt: row.received_at,
    relatesToMessageId: row.source_message_id,
    acknowledgement: chatStatus
      || (row.ack_state === "sent" ? `${AGENT_NAME} acknowledged` : row.ack_state === "failed" ? "Acknowledgement failed" : "Acknowledgement pending"),
    revisionStatus,
    samReply: chat?.status === "done" && chat.answer_text ? normalizeForDisplay(chat.answer_text) : null,
    attachments: [],
  };
}

const CHAT_ACTION_LABELS = Object.freeze({
  answer: `${AGENT_NAME} answered`,
  show_email: `${AGENT_NAME} showed the email`,
  revise: `${AGENT_NAME} revised the proposal`,
  draft: `${AGENT_NAME} drafted a reply`,
  compose: `${AGENT_NAME} drafted a new email`,
  compose_revise: `${AGENT_NAME} revised the draft`,
  follow_up: `${AGENT_NAME} drafted a follow-up`,
});

export function listTelegramNotesForThread(threadId) {
  return db.prepare(
    `SELECT * FROM telegram_operator_messages WHERE source_thread_id = ? AND classification = 'linked'
     ORDER BY received_at ASC, id ASC`,
  ).all(threadId).map(shapeTelegramNote);
}

export function listTelegramActivity({ limit = 50 } = {}) {
  return db.prepare(
    `SELECT * FROM telegram_operator_messages
     WHERE classification IN ('linked','unlinked') AND source_thread_id IS NULL
     ORDER BY received_at DESC, id DESC LIMIT ?`,
  ).all(limit).map((row) => ({ ...shapeTelegramNote(row), context: row.classification === "unlinked" ? `Direct message to ${AGENT_NAME}` : "Not attached to a conversation" }));
}
