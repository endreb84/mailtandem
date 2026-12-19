import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTelegramConfig } from "../src/telegram/config.js";
import { createTelegramClient, TelegramApiError } from "../src/telegram/client.js";

const complete = {
  TELEGRAM_BOT_TOKEN: "123456:abc_DEF-token",
  TELEGRAM_WEBHOOK_SECRET: "separate_webhook-secret" + "_fixture_only_0123456789",
  TELEGRAM_OPERATOR_USER_ID: "9007199254740991",
  TELEGRAM_OPERATOR_CHAT_ID: "-1000000000000000",
};

test("Telegram config enables only when all four values are valid and keeps ids as opaque strings", () => {
  assert.deepEqual(parseTelegramConfig(complete), {
    botToken: complete.TELEGRAM_BOT_TOKEN,
    webhookSecret: complete.TELEGRAM_WEBHOOK_SECRET,
    operatorUserId: complete.TELEGRAM_OPERATOR_USER_ID,
    operatorChatId: complete.TELEGRAM_OPERATOR_CHAT_ID,
    enabled: true,
    problem: null,
  });
  assert.equal(parseTelegramConfig({ ...complete, TELEGRAM_OPERATOR_CHAT_ID: "" }).enabled, false);
  assert.equal(parseTelegramConfig({ ...complete, TELEGRAM_WEBHOOK_SECRET: "bad secret" }).enabled, false);
  assert.equal(parseTelegramConfig({ ...complete, TELEGRAM_OPERATOR_USER_ID: "12.3" }).enabled, false);
});

test("sendMessage uses plain text, disables previews, and validates the API response", async () => {
  let request;
  const client = createTelegramClient({ token: complete.TELEGRAM_BOT_TOKEN, fetchImpl: async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 42 } }; } };
  } });
  assert.deepEqual(await client.sendMessage({ chatId: complete.TELEGRAM_OPERATOR_CHAT_ID, text: "<untrusted> & plain", replyToMessageId: "9" }), { messageId: "42" });
  assert.ok(request.url.includes(complete.TELEGRAM_BOT_TOKEN));
  assert.deepEqual(request.body, {
    chat_id: complete.TELEGRAM_OPERATOR_CHAT_ID,
    text: "<untrusted> & plain",
    link_preview_options: { is_disabled: true },
    reply_parameters: { message_id: 9, allow_sending_without_reply: true },
  });
  assert.equal("parse_mode" in request.body, false);
  assert.equal("disable_notification" in request.body, false);

  await client.sendMessage({ chatId: "1", text: "quiet", silent: true });
  assert.equal(request.body.disable_notification, true, "silent delivery disables the notification sound");
});

test("sendChatAction shows typing in the operator chat", async () => {
  let request;
  const client = createTelegramClient({ token: complete.TELEGRAM_BOT_TOKEN, fetchImpl: async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return { ok: true, status: 200, async json() { return { ok: true, result: true }; } };
  } });
  assert.deepEqual(await client.sendChatAction({ chatId: "5" }), { ok: true });
  assert.ok(request.url.endsWith("/sendChatAction"));
  assert.deepEqual(request.body, { chat_id: "5", action: "typing" });
});

test("timeouts, 429, 5xx and Telegram ok:false fail without exposing message text or token", async () => {
  const cases = [
    async () => { throw Object.assign(new Error("socket details"), { name: "AbortError" }); },
    async () => ({ ok: false, status: 429, async json() { return { ok: false, description: "secret upstream detail", parameters: { retry_after: 4 } }; } }),
    async () => ({ ok: false, status: 503, async json() { return { ok: false }; } }),
    async () => ({ ok: true, status: 200, async json() { return { ok: false, description: "rejected" }; } }),
  ];
  for (const fetchImpl of cases) {
    const client = createTelegramClient({ token: complete.TELEGRAM_BOT_TOKEN, fetchImpl, timeoutMs: 1 });
    await assert.rejects(
      client.sendMessage({ chatId: "1", text: "CUSTOMER PRIVATE TEXT" }),
      (error) => error instanceof TelegramApiError
        && !error.message.includes("CUSTOMER PRIVATE TEXT")
        && !error.message.includes(complete.TELEGRAM_BOT_TOKEN),
    );
  }
});
