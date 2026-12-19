// Durable Telegram outbox rows: notification records and their persisted
// parts, including the exact reply markup each part is delivered with. Shared
// by the notification channel, proposal revisions, callback handling and the
// approval processor. Persistence only: no Bot API, SMTP, draft or model code.
import { createHash } from "node:crypto";
import { db } from "../db.js";
import { proposalKeyboard } from "./callback-data.js";
import { TELEGRAM_CONFIG } from "./config.js";

export const TELEGRAM_MAX_PART_CHARS = 3500;

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function takeCodePoints(text, count) {
  return Array.from(text).slice(0, count).join("");
}

function splitOnce(text, maxChars) {
  const points = Array.from(text);
  if (points.length <= maxChars) return [text, ""];
  const window = points.slice(0, maxChars).join("");
  const floor = Math.floor(maxChars * 0.55);
  let cut = -1;
  for (const marker of ["\n\n", "\n", " "]) {
    const found = window.lastIndexOf(marker);
    if (found >= floor) { cut = found + marker.length; break; }
  }
  if (cut < 0) cut = takeCodePoints(window, maxChars).length;
  return [text.slice(0, cut), text.slice(cut)];
}

export function splitTelegramText(text, maxChars = TELEGRAM_MAX_PART_CHARS) {
  const chunks = [];
  let rest = String(text);
  if (Array.from(rest).length <= maxChars) return [rest];
  const contentLimit = maxChars - 24;
  while (Array.from(rest).length > contentLimit) {
    const [part, next] = splitOnce(rest, contentLimit);
    chunks.push(part);
    rest = next;
  }
  chunks.push(rest);
  return chunks.map((chunk, index) => `Part ${index + 1}/${chunks.length}\n\n${chunk}`);
}

/** The proposal control attached to a notification, if it has one. */
export function controlForNotification(notificationId) {
  return db.prepare(`SELECT * FROM telegram_revision_controls WHERE notification_id = ?`).get(notificationId) || null;
}

/**
 * Persists a notification's parts exactly once. A proposal notification with a
 * control gets its Send / Revise / Cancel keyboard on the FINAL part only;
 * other notifications get the explicit `replyMarkup` (a confirmation keyboard
 * or ForceReply), also on the final part. Replies to any part still correlate.
 */
export function ensureNotificationParts(notification, { replyMarkup = null } = {}) {
  if (db.prepare(`SELECT 1 FROM telegram_notification_parts WHERE notification_id = ? LIMIT 1`).get(notification.id)) return;
  const control = controlForNotification(notification.id);
  const markup = control ? proposalKeyboard(control.token) : replyMarkup;
  const insert = db.prepare(
    `INSERT INTO telegram_notification_parts (notification_id, part_index, chat_id, text, text_sha256, reply_markup)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const persist = db.transaction(() => {
    const parts = splitTelegramText(notification.rendered_text);
    parts.forEach((part, index) => {
      const isFinal = index === parts.length - 1;
      insert.run(notification.id, index, notification.chat_id, part, sha256(part), isFinal && markup ? JSON.stringify(markup) : null);
    });
  });
  persist.immediate();
}

const CONFLICT_KEYS = {
  callback: `SELECT * FROM telegram_notifications WHERE callback_query_id = ?`,
  action: `SELECT * FROM telegram_notifications WHERE send_action_id = ? AND purpose = ?`,
  chat: `SELECT * FROM telegram_notifications WHERE chat_request_id = ? AND purpose = ?`,
};

/**
 * Idempotently schedules one Sam system message in Telegram (a Send
 * confirmation, a Revise prompt, a result or rejection, a chat answer). Keyed
 * by the callback that caused it, by (send action, purpose) or by (chat
 * request, purpose), so a redelivered callback or a restarted processor never
 * schedules the same message twice. Uses the deployed `sam-analysis` transport
 * kind with agent_task_id NULL; links are server-side context only.
 */
export function scheduleTelegramNotification({
  purpose,
  text,
  replyMarkup = null,
  callbackQueryId = null,
  sendActionId = null,
  confirmationId = null,
  chatRequestId = null,
  sourceThreadId = null,
  sourceMessageId = null,
  suggestionId = null,
  revisionId = null,
  composeId = null,
  composeRevisionId = null,
  replyToMessageId = null,
  silent = false,
  // false when the caller attaches a proposal control first: parts (and the
  // control's buttons) are then created at delivery time.
  createParts = true,
}) {
  if (!callbackQueryId && !sendActionId && !chatRequestId) throw new Error("a Telegram system notification needs an idempotency key");
  const schedule = db.transaction(() => {
    db.prepare(
      `INSERT INTO telegram_notifications
         (kind, chat_id, source_thread_id, source_message_id, suggestion_id, revision_id,
          compose_id, compose_revision_id,
          purpose, callback_query_id, send_action_id, confirmation_id, chat_request_id,
          reply_to_message_id, silent, status, rendered_text, rendered_sha256)
       SELECT 'sam-analysis', ?, t.id, m.id, s.id, r.id, cp.id, cr.id, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
       FROM (SELECT 1)
       LEFT JOIN threads t ON t.id = ?
       LEFT JOIN messages m ON m.id = ?
       LEFT JOIN sam_reply_suggestions s ON s.id = ?
       LEFT JOIN sam_reply_revisions r ON r.id = ?
       LEFT JOIN sam_compose_proposals cp ON cp.id = ?
       LEFT JOIN sam_compose_revisions cr ON cr.id = ? AND cr.compose_id = cp.id
       WHERE true
       ON CONFLICT DO NOTHING`,
    ).run(
      TELEGRAM_CONFIG.operatorChatId,
      purpose,
      callbackQueryId,
      sendActionId,
      confirmationId,
      chatRequestId,
      replyToMessageId,
      silent ? 1 : 0,
      text,
      sha256(text),
      sourceThreadId,
      sourceMessageId,
      suggestionId,
      revisionId,
      composeId,
      composeRevisionId,
    );
    const notification = callbackQueryId
      ? db.prepare(CONFLICT_KEYS.callback).get(callbackQueryId)
      : sendActionId
        ? db.prepare(CONFLICT_KEYS.action).get(sendActionId, purpose)
        : db.prepare(CONFLICT_KEYS.chat).get(chatRequestId, purpose);
    if (!notification) throw new Error("could not schedule the Telegram notification");
    if (createParts) ensureNotificationParts(notification, { replyMarkup });
    return notification;
  });
  return schedule.immediate();
}
