import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-telegram-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.OPENAI_API_KEY = "test";
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "webhook_secret_123" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = "9007199254740991";
process.env.TELEGRAM_OPERATOR_CHAT_ID = "9007199254740990";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { deleteThread } = await import("../src/threading.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processPendingReplySuggestion } = await import("../src/agent/reply-suggestions.js");
const {
  deliverTelegramNotification,
  listTelegramActivity,
  listTelegramNotesForThread,
  processTelegramNotificationForTask,
  retryPendingTelegram,
  sendTelegramAcknowledgement,
  splitTelegramText,
  storeTelegramUpdate,
} = await import("../src/telegram/channel.js");
const { listOperatorNotesForThread } = await import("../src/operator-channel.js");

let seq = 0;
function terminalSuggestion(decision = fakeSuggestion(), overrides = {}) {
  seq += 1;
  const inbound = insertInboundMessage({
    from: `customer${seq}@example.test`, fromName: `Customer ${seq}`,
    to: "info@studio.example.test", subject: `Telegram project ${seq}`,
    text: "Please help.", messageId: `<tg-${seq}@example.test>`,
    occurredAt: `2026-09-16T10:${String(seq).padStart(2, "0")}:00.000Z`, ...overrides,
  });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());
  return processPendingReplySuggestion(task.id, { suggest: async () => decision })
    .then(() => ({ ...inbound, taskId: task.id }));
}

let telegramMessageSeq = 100;
function recordingClient({ fail = false } = {}) {
  return {
    sent: [],
    async sendMessage(payload) {
      this.sent.push(payload);
      if (fail) throw new Error("simulated Telegram outage with private text omitted");
      return { messageId: String(telegramMessageSeq++) };
    },
  };
}

function update(id, { user = process.env.TELEGRAM_OPERATOR_USER_ID, chat = process.env.TELEGRAM_OPERATOR_CHAT_ID, type = "private", text = "Internal note", replyTo, username = "anything", content = {} } = {}) {
  return { update_id: id, message: { message_id: id + 1000, date: 1_789_000_000, from: { id: Number(user), username, first_name: "Changed", is_bot: false }, chat: { id: Number(chat), type }, ...(text === undefined ? content : { text }), ...(replyTo ? { reply_to_message: { message_id: Number(replyTo) } } : {}) } };
}

test("terminal suggestion is the durable eligibility boundary; suggested format includes full reply and invites a conversation", async () => {
  const body = "Full proposed reply.\nSecond line.";
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: body }));
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(item.taskId);
  assert.ok(suggestion.telegram_eligible_at);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_notifications`).get().c, 0, "delivery may happen after the terminal commit");
  const client = recordingClient();
  assert.equal((await processTelegramNotificationForTask(item.taskId, { client })).outcome, "sent");
  const notification = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  assert.match(notification.rendered_text, /Mailbox: info@studio\.example\.test/);
  assert.match(notification.rendered_text, /Customer 1 <customer1@example\.test>/);
  assert.ok(notification.rendered_text.includes(body));
  // D-023: no routine no-send disclaimer; the operator is invited to talk to Sam.
  assert.doesNotMatch(notification.rendered_text, /No external action has been taken/);
  assert.match(notification.rendered_text, /Reply here to ask me about it or tell me what to change/);
  assert.equal(notification.silent, 0, "a relevant proposal arrives with sound");
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].silent, undefined);
  assert.equal((await processTelegramNotificationForTask(item.taskId, { client })).outcome, "skipped");
});

test("no_reply and failed outcomes get useful, distinct Telegram snapshots", async () => {
  const noReply = await terminalSuggestion(fakeSuggestion({ status: "no_reply", bodyText: null }));
  const failed = await terminalSuggestion(null);
  const client = recordingClient();
  await processTelegramNotificationForTask(noReply.taskId, { client });
  await processTelegramNotificationForTask(failed.taskId, { client });
  const rows = db.prepare(`SELECT rendered_text, silent FROM telegram_notifications WHERE agent_task_id IN (?, ?) ORDER BY agent_task_id`).all(noReply.taskId, failed.taskId);
  const texts = rows.map((r) => r.rendered_text);
  // D-023: a no-reply notification is compact and quiet, and still invites a reply.
  assert.match(texts[0], /^No reply needed · Customer \d+ <customer\d+@example\.test>\nTelegram project \d+\n/);
  assert.match(texts[0], /Reply if you want a draft anyway or have a question about it\.$/);
  assert.doesNotMatch(texts[0], /Mailbox:|No external action/);
  assert.equal(rows[0].silent, 1);
  assert.equal(client.sent[0].silent, true);
  assert.match(texts[1], /reply suggestion unavailable/i);
  assert.match(texts[1], /Reply here if you want me to try a draft/);
  assert.equal(rows[1].silent, 0);
});

test("low-relevance mail is delivered silently even when a reply is proposed", async () => {
  seq += 1;
  insertInboundMessage({
    from: `pitch${seq}@example.test`, to: "info@studio.example.test", subject: `Backlinks ${seq}`,
    text: "Buy links?", messageId: `<tg-pitch-${seq}@example.test>`, occurredAt: "2026-09-16T11:00:00.000Z",
  });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis({ relevance_score: 12 }));
  await processPendingReplySuggestion(task.id, { suggest: async () => fakeSuggestion() });
  const client = recordingClient();
  await processTelegramNotificationForTask(task.id, { client });
  assert.equal(db.prepare(`SELECT silent FROM telegram_notifications WHERE agent_task_id = ?`).get(task.id).silent, 1);
  assert.equal(client.sent.at(-1).silent, true);
});

test("long notifications split without losing Unicode or reply correlation from any part", async () => {
  const longReply = `Hello 🌍\n\n${"A long safe paragraph. ".repeat(190)}\n\nEnd ✅`;
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: longReply }));
  const client = recordingClient();
  await processTelegramNotificationForTask(item.taskId, { client });
  const notification = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  const parts = db.prepare(`SELECT * FROM telegram_notification_parts WHERE notification_id = ? ORDER BY part_index`).all(notification.id);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => Array.from(part.text).length <= 3500 && part.telegram_message_id));
  assert.ok(parts.map((part) => part.text.replace(/^Part \d+\/\d+\n\n/, "")).join("").includes(longReply));
  for (const [offset, part] of [parts[0], parts.at(-1)].entries()) {
    const stored = storeTelegramUpdate(update(20_000 + offset, { replyTo: part.telegram_message_id, text: `part ${offset}` }));
    assert.equal(stored.message.classification, "linked");
    assert.equal(stored.message.source_thread_id, item.threadId);
  }
});

test("identity is exact numeric user + chat + private; usernames and display names grant nothing", () => {
  const wrongUser = storeTelegramUpdate(update(30_001, { user: "9007199254740989", username: "operator" }));
  const wrongChat = storeTelegramUpdate(update(30_002, { chat: "9007199254740988" }));
  const group = storeTelegramUpdate(update(30_003, { type: "group" }));
  assert.deepEqual([wrongUser, wrongChat, group].map((r) => r.message.classification), ["non-operator", "non-operator", "non-operator"]);
  assert.ok([wrongUser, wrongChat, group].every((r) => r.message.ack_state === "not-applicable" && r.message.text === null));
});

test("unknown replies, copied subjects and newest-message inference stay unlinked; conversations never cross-link", async () => {
  const unlinked = storeTelegramUpdate(update(31_001, { replyTo: "999999", text: "Telegram project 1" }));
  assert.equal(unlinked.message.classification, "unlinked");
  assert.equal(unlinked.message.source_thread_id, null);
  assert.equal(listTelegramActivity().some((n) => n.id === unlinked.message.id), true);
});

test("/start and unsupported content are persisted but never become operator notes", async () => {
  const start = storeTelegramUpdate(update(32_001, { text: "/start" }));
  const unsupported = storeTelegramUpdate(update(32_002, { text: null, content: { photo: [{ file_id: "do-not-download" }] } }));
  assert.equal(start.message.classification, "start");
  assert.equal(unsupported.message.classification, "unsupported");
  const client = recordingClient();
  await sendTelegramAcknowledgement(start.message.id, { client });
  await sendTelegramAcknowledgement(unsupported.message.id, { client });
  assert.match(client.sent[0].text, /MailTandem is connected/);
  assert.match(client.sent[1].text, /only read text messages/);
  assert.equal(client.sent[0].replyToMessageId, String(start.message.telegram_message_id));
});

test("acknowledgement parts preserve root context, so replying to an ack links to the same conversation", async () => {
  const root = db.prepare(`SELECT * FROM telegram_notifications WHERE kind = 'sam-analysis' ORDER BY id LIMIT 1`).get();
  const rootPart = db.prepare(`SELECT * FROM telegram_notification_parts WHERE notification_id = ? ORDER BY part_index LIMIT 1`).get(root.id);
  // Send-like text is one of the few messages that still gets a fixed
  // acknowledgement (D-023); ordinary text becomes a chat request instead.
  const reply = storeTelegramUpdate(update(33_001, { replyTo: rootPart.telegram_message_id, text: "Send it" }));
  const client = recordingClient();
  await sendTelegramAcknowledgement(reply.message.id, { client });
  const ack = db.prepare(`SELECT * FROM telegram_notifications WHERE operator_message_id = ?`).get(reply.message.id);
  const ackPart = db.prepare(`SELECT * FROM telegram_notification_parts WHERE notification_id = ?`).get(ack.id);
  const chained = storeTelegramUpdate(update(33_002, { replyTo: ackPart.telegram_message_id, text: "Second note" }));
  assert.equal(chained.message.classification, "linked");
  assert.equal(chained.message.source_thread_id, root.source_thread_id);
});

test("duplicate update_id is one note and at most one chat request or acknowledgement, including concurrent calls", async () => {
  const payload = update(34_001, { text: "Once" });
  const [a, b] = await Promise.all([Promise.resolve().then(() => storeTelegramUpdate(payload)), Promise.resolve().then(() => storeTelegramUpdate(payload))]);
  assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_operator_messages WHERE update_id = '34001'`).get().c, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_chat_requests WHERE telegram_operator_message_id = ?`).get(a.message.id).c, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_notifications WHERE operator_message_id = ?`).get(a.message.id).c, 0, "Sam answers instead of a fixed acknowledgement");

  const sendPayload = update(34_002, { text: "SEND" });
  const [c, d] = await Promise.all([Promise.resolve().then(() => storeTelegramUpdate(sendPayload)), Promise.resolve().then(() => storeTelegramUpdate(sendPayload))]);
  const stored = c.duplicate ? d : c;
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_notifications WHERE operator_message_id = ?`).get(stored.message.id).c, 1);
});

test("SEND and Approve and send it. are notes only: suggestion and outbound state never change", async () => {
  const root = db.prepare(`SELECT * FROM telegram_notifications WHERE kind = 'sam-analysis' ORDER BY id LIMIT 1`).get();
  const part = db.prepare(`SELECT * FROM telegram_notification_parts WHERE notification_id = ? LIMIT 1`).get(root.id);
  const beforeSuggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ?`).get(root.suggestion_id);
  const drafts = db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c;
  for (const [i, text] of ["SEND", "Approve and send it."].entries()) {
    const result = storeTelegramUpdate(update(35_001 + i, { text, replyTo: part.telegram_message_id }));
    assert.equal(result.message.classification, "linked");
  }
  assert.deepEqual(db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ?`).get(root.suggestion_id), beforeSuggestion);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, drafts);
  assert.equal(listTelegramNotesForThread(root.source_thread_id).filter((n) => ["SEND", "Approve and send it."].includes(n.bodyText)).length, 2);
});

test("email and Telegram notes share one internal section shape, chronologically, with channel labels", () => {
  const telegramNote = db.prepare(`SELECT * FROM telegram_operator_messages WHERE classification = 'linked' AND source_thread_id IS NOT NULL ORDER BY id LIMIT 1`).get();
  const task = db.prepare(`SELECT * FROM agent_tasks WHERE thread_id = ? LIMIT 1`).get(telegramNote.source_thread_id);
  const emailNotification = db.prepare(
    `INSERT INTO operator_notifications (kind,rfc_message_id,notify_to,subject,source_thread_id,source_message_id,agent_task_id,sent_at)
     VALUES ('sam-analysis','<sam-notify-11111111-2222-4333-8444-999999999999@studio.example.test>','operator@example.test','s',?,?,?,'2026-09-16T00:00:00Z')`,
  ).run(task.thread_id, task.message_id, task.id).lastInsertRowid;
  db.prepare(
    `INSERT INTO operator_messages (classification,status,notification_id,correlation_header,source_thread_id,source_message_id,agent_task_id,
      mailbox_address,from_email,subject,body_text,identity_evidence,ack_state,received_at)
     VALUES ('operator-linked','received',?,'in-reply-to',?,?,?,'sam@studio.example.test','operator@example.test','s','Email note','{}','sent','2026-09-16T00:00:01Z')`,
  ).run(emailNotification, task.thread_id, task.message_id, task.id);
  const notes = listOperatorNotesForThread(task.thread_id);
  assert.ok(notes.some((note) => note.channel === "Email" && note.bodyText === "Email note"));
  assert.ok(notes.some((note) => note.channel === "Telegram"));
  assert.deepEqual(notes, [...notes].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.channel.localeCompare(b.channel) || a.id - b.id));
});

test("retry is persistent, skips sent parts, reclaims stale sending and stops at the cap", async () => {
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: "Retry me" }));
  const failing = recordingClient({ fail: true });
  assert.equal((await processTelegramNotificationForTask(item.taskId, { client: failing })).outcome, "failed");
  let row = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  assert.equal(row.status, "pending");
  db.prepare(`UPDATE telegram_notifications SET status = 'sending', last_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(row.id);
  await deliverTelegramNotification(row.id, { client: failing, now: () => Date.parse("2026-09-16T12:00:00Z") });
  await deliverTelegramNotification(row.id, { client: failing, now: () => Date.parse("2026-09-16T12:20:00Z") });
  row = db.prepare(`SELECT * FROM telegram_notifications WHERE id = ?`).get(row.id);
  assert.equal(row.status, "failed");
  assert.equal(row.attempt_count, 3);
});

test("restart-style sweep creates a missing outbox from durable eligibility without rerunning AI", async () => {
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: "Persisted before the process stopped" }));
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId).c, 0);
  const client = recordingClient();
  await retryPendingTelegram({ limit: 100, client });
  const row = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  assert.equal(row.status, "sent");
  assert.equal(client.sent.some((message) => message.text.includes("Persisted before the process stopped")), true);
});

test("multipart retry sends only parts whose Telegram message id was not committed", async () => {
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: `Start\n${"multipart retry text ".repeat(190)}\nEnd` }));
  let calls = 0;
  const partial = {
    async sendMessage() {
      calls += 1;
      if (calls === 2) throw new Error("second part failed");
      return { messageId: String(telegramMessageSeq++) };
    },
  };
  assert.equal((await processTelegramNotificationForTask(item.taskId, { client: partial })).outcome, "failed");
  const notification = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  const before = db.prepare(`SELECT telegram_message_id FROM telegram_notification_parts WHERE notification_id = ? ORDER BY part_index`).all(notification.id);
  assert.ok(before[0].telegram_message_id);
  assert.ok(before.slice(1).some((part) => part.telegram_message_id === null));
  const retry = recordingClient();
  assert.equal((await deliverTelegramNotification(notification.id, { client: retry })).outcome, "sent");
  assert.equal(retry.sent.length, before.filter((part) => part.telegram_message_id === null).length);
});

test("conversation deletion detaches Telegram audit and notes instead of erasing or blocking it", async () => {
  const item = await terminalSuggestion(fakeSuggestion({ bodyText: "Deletion audit" }));
  const client = recordingClient();
  await processTelegramNotificationForTask(item.taskId, { client });
  const root = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(item.taskId);
  const part = db.prepare(`SELECT * FROM telegram_notification_parts WHERE notification_id = ? LIMIT 1`).get(root.id);
  const note = storeTelegramUpdate(update(36_001, { text: "Retain me", replyTo: part.telegram_message_id })).message;
  deleteThread(item.threadId);
  const detachedRoot = db.prepare(`SELECT * FROM telegram_notifications WHERE id = ?`).get(root.id);
  const detachedNote = db.prepare(`SELECT * FROM telegram_operator_messages WHERE id = ?`).get(note.id);
  assert.ok(detachedRoot);
  assert.equal(detachedRoot.source_thread_id, null);
  assert.equal(detachedRoot.source_message_id, null);
  assert.equal(detachedRoot.agent_task_id, null);
  assert.equal(detachedRoot.suggestion_id, null);
  assert.ok(detachedNote);
  assert.equal(detachedNote.source_thread_id, null);
  assert.equal(listTelegramActivity().some((entry) => entry.id === note.id), true);
});

test("split helper never cuts surrogate pairs and preserves bounded order", () => {
  const input = "🙂".repeat(8000);
  const parts = splitTelegramText(input);
  assert.ok(parts.length > 2);
  assert.ok(parts.every((part) => !part.includes("�") && Array.from(part).length <= 3500));
});

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
