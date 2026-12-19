// Phase 3C.2C: with MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED=false, Telegram is the
// routine operator channel. The routine per-message email is suppressed, and
// nothing else is: dead-letter alerts, historic Phase 3C.1 reply correlation and
// acknowledgements, and Telegram's own retry transport keep working, with no
// automatic email fallback. Behavior is configuration based, never keyed on an
// operator address.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OPERATOR = "operator@example.test";
const dir = mkdtempSync(join(tmpdir(), "mailtandem-email-suppression-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = OPERATOR;
process.env.MAIL_AGENT_OPERATOR_EMAIL = OPERATOR;
process.env.MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED = "false";
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "suppression_secret" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = "555";
process.env.TELEGRAM_OPERATOR_CHAT_ID = "556";
delete process.env.SMTP_HOST;

const { db } = await import("../src/db.js");
const { configureMailer } = await import("../src/mailer.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, nextPendingNotificationTaskId } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const { sendNotificationForTask } = await import("../src/agent/notify.js");
const { NEW_MESSAGE_EMAIL_ENABLED, parseNewMessageEmailEnabled } = await import("../src/agent/config.js");
const { processInboundAlert, validateInboundAlert } = await import("../src/inbound-alerts.js");
const { deliverNotification, ensureNotificationRecord, NOTIFICATION_KIND } = await import("../src/operator-notifications.js");
const { sendOperatorAcknowledgement } = await import("../src/operator-channel.js");
const { configureTelegramClient, retryPendingTelegram } = await import("../src/telegram/channel.js");

const transport = {
  sent: [],
  async sendMail(options) { this.sent.push(options); return { messageId: "<provider@smtp.test>" }; },
};
configureMailer({ transport });

const telegram = {
  sent: [], fail: false, next: 100,
  async sendMessage(payload) {
    if (this.fail) throw new Error("Telegram outage");
    this.sent.push(payload);
    return { messageId: String(this.next++) };
  },
  async editMessageReplyMarkup() { return { ok: true }; },
};
configureTelegramClient({ client: telegram });

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

let seq = 0;
function customerMail() {
  seq += 1;
  return insertInboundMessage({
    deliveryId: randomUUID(), from: `customer${seq}@example.test`, to: "info@studio.example.test",
    subject: `Question ${seq}`, text: "Hello?", messageId: `<customer-${seq}@example.test>`,
  });
}

test("the switch parses conservatively: only an explicit false disables routine email", () => {
  assert.equal(NEW_MESSAGE_EMAIL_ENABLED, false);
  assert.deepEqual(parseNewMessageEmailEnabled(undefined), { enabled: true, problem: null });
  assert.deepEqual(parseNewMessageEmailEnabled(" FALSE "), { enabled: false, problem: null });
  assert.deepEqual(parseNewMessageEmailEnabled("true"), { enabled: true, problem: null });
  assert.equal(parseNewMessageEmailEnabled("off").enabled, true);
});

test("customer email -> analysis -> suggestion -> Telegram notification, with zero routine operator email", async () => {
  const inbound = customerMail();
  const task = claimNextPendingTask();
  await processTask(task, { analyze: async () => fakeAnalysis(), suggest: async () => fakeSuggestion({ bodyText: "Thanks, happy to help." }) });
  assert.equal(transport.sent.length, 0, "no routine email");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM operator_notifications WHERE agent_task_id = ?`).get(task.id).c, 0);
  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "pending");
  assert.ok(stored.notification_suppressed_at);
  assert.equal(nextPendingNotificationTaskId(), null, "a suppressed task leaves the email retry queue");
  assert.ok(db.prepare(`SELECT 1 FROM agent_events WHERE agent_task_id = ? AND event_type = 'notification_suppressed'`).get(task.id));

  const notification = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(task.id);
  assert.equal(notification.status, "sent");
  assert.equal(notification.source_thread_id, inbound.threadId);
  assert.ok(telegram.sent.some((message) => message.text.startsWith("Sam: reply suggested")));

  // Re-running the email path (a retry sweep, a restart) never sends it later either.
  await sendNotificationForTask(task.id);
  assert.equal(transport.sent.length, 0);
});

test("a Telegram delivery failure is retried through Telegram, never by falling back to email", async () => {
  customerMail();
  const task = claimNextPendingTask();
  telegram.fail = true;
  await processTask(task, { analyze: async () => fakeAnalysis(), suggest: async () => fakeSuggestion({ status: "no_reply", bodyText: null }) });
  const row = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(task.id);
  assert.equal(row.status, "pending");
  assert.equal(transport.sent.length, 0);
  telegram.fail = false;
  await retryPendingTelegram({ limit: 10, client: telegram });
  assert.equal(db.prepare(`SELECT status FROM telegram_notifications WHERE id = ?`).get(row.id).status, "sent");
  assert.equal(transport.sent.length, 0);
});

test("dead-letter alerts still email the operator", async () => {
  const deliveryId = randomUUID();
  const validated = validateInboundAlert({ type: "inbound-dead-letter", deliveryId, deadKey: `dead/${deliveryId}.eml`, reason: "retries-exhausted" });
  assert.equal(validated.ok, true);
  const result = await processInboundAlert(validated.alert, { notifyConfigured: true });
  assert.equal(result.outcome, "sent");
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].to, OPERATOR);
  assert.match(transport.sent[0].subject, /inbound message needs attention/);
  assert.ok(!/[–—]/.test(transport.sent[0].text));
  transport.sent.length = 0;
});

test("a reply to an older Sam email notification still correlates and is acknowledged by email", async () => {
  const inbound = customerMail();
  const task = claimNextPendingTask();
  await processTask(task, { analyze: async () => fakeAnalysis(), suggest: async () => fakeSuggestion() });
  // A notification that was emailed before routine email was switched off.
  const record = ensureNotificationRecord({
    kind: NOTIFICATION_KIND.SAM_ANALYSIS, notifyTo: OPERATOR, subject: "[Sam] Question: reply suggested",
    sourceThreadId: inbound.threadId, sourceMessageId: inbound.messageId, agentTaskId: task.id,
  });
  await deliverNotification(record, { text: "historic", send: async () => ({ outcome: "sent" }) });
  const reply = insertInboundMessage({
    deliveryId: randomUUID(), from: OPERATOR, to: "sam@studio.example.test", subject: "Re: [Sam] Question: reply suggested",
    text: "Please keep it short.", messageId: "<operator-reply@example.test>", inReplyTo: record.rfc_message_id,
  });
  assert.equal(reply.channel, "operator");
  assert.equal(reply.classification, "operator-linked");
  const stored = db.prepare(`SELECT * FROM operator_messages WHERE id = ?`).get(reply.operatorMessageId);
  assert.equal(stored.source_thread_id, inbound.threadId);
  assert.equal((await sendOperatorAcknowledgement(reply.operatorMessageId)).outcome, "sent");
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].text, "Got it. I recognized your reply and linked it to the relevant conversation. I haven't sent anything externally.\n\nSam");
});

test("no source file special-cases an operator mailbox address", () => {
  const files = [];
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".js")) files.push(full);
    }
  };
  walk(join(ROOT, "src"));
  for (const file of files) {
    assert.ok(!/@gmail\.com/i.test(readFileSync(file, "utf8")), `${file} must not hardcode a personal mailbox`);
  }
});
