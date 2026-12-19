// Phase 3C.2C (D-018) through the real HTTP webhook: secret header first,
// callback persisted and answered, and customer SMTP never inside the request.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-telegram-approval-http-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.OPENAI_API_KEY = "test";
process.env.INBOUND_API_TOKEN = "i".repeat(40);
process.env.OPERATOR_PASSWORD_HASH = (await import("../src/password.js")).hashPassword("fictional test password");
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "approval_http_secret" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = "1234567890123456";
process.env.TELEGRAM_OPERATOR_CHAT_ID = "1234567890123455";
delete process.env.SMTP_HOST;

const { db } = await import("../src/db.js");
const { configureMailer } = await import("../src/mailer.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processPendingReplySuggestion } = await import("../src/agent/reply-suggestions.js");
const { app } = await import("../src/server.js");
const { configureTelegramClient, processTelegramNotificationForTask } = await import("../src/telegram/channel.js");

const telegram = {
  sent: [], answers: [], next: 900,
  async sendMessage(payload) { this.sent.push(payload); return { messageId: String(this.next++) }; },
  async answerCallbackQuery(payload) { this.answers.push(payload); return { ok: true }; },
  async editMessageReplyMarkup() { return { ok: true }; },
};
configureTelegramClient({ client: telegram });

// SMTP that does not finish until the test releases it.
let releaseSmtp;
const smtpGate = new Promise((resolve) => { releaseSmtp = resolve; });
const transport = {
  sent: [],
  async sendMail(options) { this.sent.push(options); await smtpGate; return { messageId: "<held@smtp.test>" }; },
};
configureMailer({ transport });

let server;
let base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  releaseSmtp();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, attempts = 200) {
  for (let i = 0; i < attempts && !predicate(); i += 1) await wait(5);
  return predicate();
}

function webhook(body, secret = process.env.TELEGRAM_WEBHOOK_SECRET) {
  return fetch(`${base}/integrations/telegram/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }) },
    body: JSON.stringify(body),
  });
}

let updateId = 10;
function callback(data, messageId, from = { id: Number(process.env.TELEGRAM_OPERATOR_USER_ID), is_bot: false }) {
  updateId += 1;
  return {
    update_id: updateId,
    callback_query: {
      id: `http-query-${updateId}`,
      from,
      message: { message_id: Number(messageId), chat: { id: Number(process.env.TELEGRAM_OPERATOR_CHAT_ID), type: "private" } },
      data,
    },
  };
}

async function proposal() {
  const inbound = insertInboundMessage({ from: "jane@example.test", to: "info@studio.example.test", subject: "HTTP approval", text: "Question?", messageId: "<http-approval@example.test>" });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());
  await processPendingReplySuggestion(task.id, { suggest: async () => fakeSuggestion({ bodyText: "Thanks, happy to help." }) });
  await processTelegramNotificationForTask(task.id, { client: telegram });
  const control = db.prepare(`SELECT c.* FROM telegram_revision_controls c JOIN telegram_notifications n ON n.id = c.notification_id WHERE n.agent_task_id = ?`).get(task.id);
  return { ...inbound, control };
}

test("wrong or missing secret stores nothing, and a callback with the right secret is answered and deduplicated", async () => {
  const item = await proposal();
  const payload = callback(`c1:s:${item.control.token}`, item.control.telegram_message_id);
  assert.equal((await webhook(payload, null)).status, 401);
  assert.equal((await webhook(payload, "wrong_secret")).status, 401);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_callback_queries`).get().c, 0);

  const res = await webhook(payload);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, duplicate: false });
  assert.ok(await until(() => telegram.answers.length === 1));
  assert.ok(await until(() => telegram.sent.at(-1)?.text === "Send proposal v1 to jane@example.test?\nFrom: Cedar Kite Studio <info@studio.example.test>\nSubject: Re: HTTP approval"));
  const again = await webhook(payload);
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
  await wait(30);
  assert.equal(telegram.answers.length, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_send_confirmations`).get().c, 1);
});

test("a non-operator press gets 200 and no effect; Confirm Send responds before SMTP finishes and SMTP runs once in the background", async () => {
  const control = db.prepare(`SELECT * FROM telegram_revision_controls ORDER BY id DESC LIMIT 1`).get();
  const confirmation = db.prepare(`SELECT * FROM telegram_send_confirmations WHERE control_id = ? AND status = 'pending'`).get(control.id);
  assert.ok(await until(() => Boolean(db.prepare(`SELECT telegram_message_id FROM telegram_send_confirmations WHERE id = ?`).get(confirmation.id).telegram_message_id)));
  const messageId = db.prepare(`SELECT telegram_message_id FROM telegram_send_confirmations WHERE id = ?`).get(confirmation.id).telegram_message_id;

  const intruder = await webhook(callback(`c1:y:${confirmation.token}`, messageId, { id: 42, is_bot: false }));
  assert.equal(intruder.status, 200);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_send_actions`).get().c, 0);

  const res = await webhook(callback(`c1:y:${confirmation.token}`, messageId));
  assert.equal(res.status, 200, "the webhook answers while SMTP is still held");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_send_actions`).get().c, 1);
  assert.ok(await until(() => transport.sent.length === 1), "the background processor reached SMTP");
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts ORDER BY id DESC LIMIT 1`).get().status, "sending");
  releaseSmtp();
  assert.ok(await until(() => db.prepare(`SELECT status FROM telegram_send_actions ORDER BY id DESC LIMIT 1`).get().status === "sent"));
  assert.ok(await until(() => telegram.sent.some((message) => message.text === "Sent proposal v1 to jane@example.test.")));
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].to, "jane@example.test");
});
