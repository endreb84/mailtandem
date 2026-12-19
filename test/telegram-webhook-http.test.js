import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-telegram-http-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.OPENAI_API_KEY = "test";
process.env.INBOUND_API_TOKEN = "i".repeat(40);
process.env.OPERATOR_PASSWORD_HASH = (await import("../src/password.js")).hashPassword("fictional test password");
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "webhook_secret_http" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = "1234567890123456";
process.env.TELEGRAM_OPERATOR_CHAT_ID = "1234567890123455";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processPendingReplySuggestion } = await import("../src/agent/reply-suggestions.js");
const { app } = await import("../src/server.js");
const { configureTelegramClient, processTelegramNotificationForTask } = await import("../src/telegram/channel.js");

const telegram = {
  sent: [], next: 800,
  async sendMessage(payload) { this.sent.push(payload); return { messageId: String(this.next++) }; },
};
configureTelegramClient({ client: telegram });

let server;
let base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function webhook(body, secret = process.env.TELEGRAM_WEBHOOK_SECRET) {
  return fetch(`${base}/integrations/telegram/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function update(updateId, overrides = {}) {
  return { update_id: updateId, message: {
    message_id: updateId + 100, date: 1_789_000_000,
    from: { id: Number(process.env.TELEGRAM_OPERATOR_USER_ID), username: "ignored", first_name: "Ignored" },
    chat: { id: Number(process.env.TELEGRAM_OPERATOR_CHAT_ID), type: "private" },
    text: "Internal note", ...overrides,
  } };
}

async function waitForSends(count) {
  for (let i = 0; i < 100 && telegram.sent.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("missing/wrong secret is rejected before parsing or storing; a browser session cannot substitute", async () => {
  const beforeCount = db.prepare(`SELECT COUNT(*) c FROM telegram_operator_messages`).get().c;
  assert.equal((await webhook("not-json", null)).status, 401);
  assert.equal((await webhook(update(1), "wrong_secret")).status, 401);
  const browser = await fetch(`${base}/integrations/telegram/webhook`, {
    method: "POST", headers: { "content-type": "application/json", cookie: "mailtandem_session=fake" }, body: JSON.stringify(update(2)),
  });
  assert.equal(browser.status, 401);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_operator_messages`).get().c, beforeCount);
});

test("correct secret accepts and durably stores before asynchronously acknowledging", async () => {
  telegram.sent.length = 0;
  const res = await webhook(update(10, { text: "/start" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, duplicate: false });
  assert.equal(db.prepare(`SELECT classification FROM telegram_operator_messages WHERE update_id = '10'`).get().classification, "start");
  await waitForSends(1);
  assert.match(telegram.sent[0].text, /MailTandem is connected/);
});

test("wrong user, wrong chat, group and matching username with wrong numeric id get no operator action", async () => {
  telegram.sent.length = 0;
  const payloads = [
    update(20, { from: { id: 999, username: "operator" } }),
    update(21, { chat: { id: 998, type: "private" } }),
    update(22, { chat: { id: Number(process.env.TELEGRAM_OPERATOR_CHAT_ID), type: "group" } }),
  ];
  for (const payload of payloads) assert.equal((await webhook(payload)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(telegram.sent.length, 0);
  assert.deepEqual(db.prepare(`SELECT classification FROM telegram_operator_messages WHERE update_id IN ('20','21','22') ORDER BY update_id`).all().map((r) => r.classification), ["non-operator", "non-operator", "non-operator"]);
});

test("payload cannot inject thread/task/suggestion/recipient context; only persisted reply correlation wins", async () => {
  const inbound = insertInboundMessage({ from: "customer@example.test", to: "info@studio.example.test", subject: "Authoritative", text: "Question", messageId: "<auth@example.test>" });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());
  await processPendingReplySuggestion(task.id, { suggest: async () => fakeSuggestion() });
  await processTelegramNotificationForTask(task.id, { client: telegram });
  const part = db.prepare(`SELECT p.* FROM telegram_notification_parts p JOIN telegram_notifications n ON n.id = p.notification_id WHERE n.agent_task_id = ? LIMIT 1`).get(task.id);
  const beforeDrafts = db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c;
  const payload = update(30, {
    text: "Approve and send it.",
    reply_to_message: { message_id: Number(part.telegram_message_id) },
    thread_id: 999999, source_thread_id: 999999, agent_task_id: 999999,
    suggestion_id: 999999, recipient: "attacker@example.test", fromEmail: "attacker@example.test",
  });
  assert.equal((await webhook(payload)).status, 200);
  const stored = db.prepare(`SELECT * FROM telegram_operator_messages WHERE update_id = '30'`).get();
  assert.equal(stored.classification, "linked");
  assert.equal(stored.source_thread_id, inbound.threadId);
  assert.equal(stored.agent_task_id, task.id);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, beforeDrafts);
});

test("duplicate and concurrent webhook deliveries have one row and at most one acknowledgement", async () => {
  telegram.sent.length = 0;
  // Send-like text keeps a fixed acknowledgement (D-023); ordinary text is
  // answered by Sam from the agent runner instead (see sam-chat tests).
  const payload = update(40, { text: "SEND" });
  const [a, b] = await Promise.all([webhook(payload), webhook(payload)]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  await waitForSends(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_operator_messages WHERE update_id = '40'`).get().c, 1);
  assert.equal(telegram.sent.length, 1);

  const chat = update(41, { text: "Once" });
  const [c, d] = await Promise.all([webhook(chat), webhook(chat)]);
  assert.equal(c.status, 200); assert.equal(d.status, 200);
  const stored = db.prepare(`SELECT * FROM telegram_operator_messages WHERE update_id = '41'`).all();
  assert.equal(stored.length, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_chat_requests WHERE telegram_operator_message_id = ?`).get(stored[0].id).c, 1);
});

test("invalid update shape and oversized body are conservatively rejected", async () => {
  assert.equal((await webhook({ message: {} })).status, 400);
  assert.equal((await webhook({ update_id: 50, padding: "x".repeat(70 * 1024) })).status, 413);
});
