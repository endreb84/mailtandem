import { sanitizeError } from "../sanitize-error.js";

export class TelegramApiError extends Error {
  constructor(message, { status = null, retryAfter = null } = {}) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function createTelegramClient({ token, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  if (!token) throw new Error("Telegram bot token is required");
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation is required");

  async function call(method, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new TelegramApiError(error?.name === "AbortError" ? "Telegram request timed out" : "Telegram request failed");
    } finally {
      clearTimeout(timer);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new TelegramApiError("Telegram returned invalid JSON", { status: response.status });
    }
    if (!response.ok || payload?.ok !== true) {
      const retryAfter = Number.isSafeInteger(payload?.parameters?.retry_after)
        ? payload.parameters.retry_after
        : null;
      throw new TelegramApiError(`Telegram API rejected ${method} (HTTP ${response.status})`, {
        status: response.status,
        retryAfter,
      });
    }
    return payload.result;
  }

  return {
    async sendMessage({ chatId, text, replyToMessageId = null, replyMarkup = null, silent = false }) {
      const result = await call("sendMessage", {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        // A reply target that no longer exists must not lose the message.
        ...(replyToMessageId ? { reply_parameters: { message_id: Number(replyToMessageId), allow_sending_without_reply: true } } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        ...(silent ? { disable_notification: true } : {}),
      });
      const messageId = result?.message_id;
      if (!Number.isSafeInteger(messageId)) {
        throw new TelegramApiError("Telegram response did not contain a safe message id");
      }
      return { messageId: String(messageId) };
    },

    /** Shows "typing..." in the chat for a few seconds while Sam works on an answer. */
    async sendChatAction({ chatId, action = "typing" }) {
      await call("sendChatAction", { chat_id: chatId, action });
      return { ok: true };
    },

    /** Stops the button's loading state; `text` is an optional short toast. */
    async answerCallbackQuery({ callbackQueryId, text = "" }) {
      await call("answerCallbackQuery", {
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
      });
      return { ok: true };
    },

    /** Replaces (or, with an empty keyboard, removes) a sent message's inline buttons. */
    async editMessageReplyMarkup({ chatId, messageId, replyMarkup = { inline_keyboard: [] } }) {
      await call("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: Number(messageId),
        reply_markup: replyMarkup,
      });
      return { ok: true };
    },
  };
}

export function telegramErrorText(error) {
  return sanitizeError(error instanceof TelegramApiError ? error.message : "Telegram request failed");
}
