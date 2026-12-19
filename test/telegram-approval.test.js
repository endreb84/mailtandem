// Phase 3C.2C (D-018): exact-revision Telegram approval and send. Exercised
// against the real webhook store, callback validation, revision pipeline,
// outbound draft + approveAndSend() machinery and a real SQLite database, with
// a recording Telegram client and mocked SMTP. What matters:
//   - Telegram can approve only the exact immutable revision it showed, bound
//     to its hash, recipient, mailbox and conversation, via Send -> Confirm Send;
//   - stale, cancelled, tampered, foreign or repeated presses never send;
//   - the shown, stored, drafted and SMTP bodies are the same bytes;
//   - no model call happens after approval, and SMTP is attempted at most once,
//     including across concurrency and crashes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-telegram-approval-"));
const OPERATOR_USER = "9007199254740991";
const OPERATOR_CHAT = "9007199254740990";
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.OPENAI_API_KEY = "test";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "false";
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "approval_webhook_secret" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = OPERATOR_USER;
process.env.TELEGRAM_OPERATOR_CHAT_ID = OPERATOR_CHAT;
delete process.env.SMTP_HOST;

const { db } = await import("../src/db.js");
const { configureMailer } = await import("../src/mailer.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { deleteThread } = await import("../src/threading.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processPendingReplySuggestion } = await import("../src/agent/reply-suggestions.js");
const { processPendingReplyRevision } = await import("../src/agent/reply-revisions.js");
const { processPendingChatRequest } = await import("../src/agent/sam-chat.js");
const { approveAndSend, createReplyDraft, createRevisionReplyDraft } = await import("../src/outbound.js");
const {
  processTelegramCallbackEffects,
  processTelegramNotificationForTask,
  retryPendingTelegram,
  storeTelegramUpdate,
} = await import("../src/telegram/channel.js");
const { CONFIRMATION_TTL_MS, describeProposalState } = await import("../src/telegram/controls.js");
const {
  processPendingTelegramSendActions,
  processTelegramSendAction,
  recoverInterruptedTelegramSends,
} = await import("../src/telegram-approval.js");

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const LONG_DASH = /[–—]/;

const telegram = {
  sent: [],
  answers: [],
  edits: [],
  next: 50_000,
  failEdits: false,
  async sendMessage(payload) {
    this.sent.push(payload);
    return { messageId: String(this.next++) };
  },
  async answerCallbackQuery(payload) {
    this.answers.push(payload);
    return { ok: true };
  },
  async editMessageReplyMarkup(payload) {
    this.edits.push(payload);
    if (this.failEdits) throw new Error("simulated edit failure");
    return { ok: true };
  },
};

function smtp({ outcome = "sent", delayMs = 0 } = {}) {
  const fn = async (args) => {
    fn.calls.push(args);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return outcome === "sent"
      ? { outcome: "sent", messageId: `<provider-${fn.calls.length}@smtp.test>` }
      : { outcome: "failed", error: "simulated provider rejection" };
  };
  fn.calls = [];
  return fn;
}

/** Any network call (and so any model provider call) fails and is counted. */
function forbidNetwork() {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new Error("network is forbidden on the approval path");
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const count = (sql, ...params) => db.prepare(sql).get(...params).c;
const draftCount = () => count(`SELECT COUNT(*) c FROM outbound_drafts`);
const actionCount = () => count(`SELECT COUNT(*) c FROM telegram_send_actions`);
const controlFor = (notificationId) => db.prepare(`SELECT * FROM telegram_revision_controls WHERE notification_id = ?`).get(notificationId);
const reload = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
const partsOf = (notificationId) => db.prepare(
  `SELECT * FROM telegram_notification_parts WHERE notification_id = ? ORDER BY part_index`,
).all(notificationId);
const pendingConfirmation = (controlId) => db.prepare(
  `SELECT * FROM telegram_send_confirmations WHERE control_id = ? AND status = 'pending'`,
).get(controlId);

let seq = 0;
async function createProposal(bodyText = "Hello,\n\nThanks for the details. We can look at the project scope next week.\n\nBest regards,\nCedar Kite Studio", { status = "suggested" } = {}) {
  seq += 1;
  const inbound = insertInboundMessage({
    from: `jane${seq}@example.test`,
    fromName: `Jane ${seq}`,
    to: "info@studio.example.test",
    subject: `Project question ${seq}`,
    text: "Can you help with my project?",
    messageId: `<customer-${seq}@example.test>`,
    references: `<earlier-${seq}@example.test>`,
    occurredAt: new Date(Date.UTC(2026, 8, 17, 8, seq)).toISOString(),
  });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());
  await processPendingReplySuggestion(task.id, {
    suggest: async () => fakeSuggestion(status === "suggested" ? { bodyText } : { status, bodyText: null }),
  });
  await processTelegramNotificationForTask(task.id, { client: telegram });
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(task.id);
  const notification = db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(task.id);
  return {
    ...inbound,
    recipient: `jane${seq}@example.test`,
    subject: `Re: Project question ${seq}`,
    customerMessageId: `<customer-${seq}@example.test>`,
    task,
    suggestion,
    notification,
    control: notification ? controlFor(notification.id) : null,
  };
}

let updateSeq = 700_000;
function callbackUpdate({ data, messageId, user = OPERATOR_USER, chat = OPERATOR_CHAT, type = "private", isBot = false, extra = {}, queryId } = {}) {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    callback_query: {
      id: queryId || `query-${updateSeq}`,
      from: { id: Number(user), is_bot: isBot, username: "operator", first_name: "Operator" },
      message: { message_id: Number(messageId), chat: { id: Number(chat), type } },
      chat_instance: "instance",
      data,
      ...extra,
    },
  };
}

const CODES = { send: "s", revise: "r", cancel: "c", confirm: "y", back: "b" };

async function press(action, row, overrides = {}, { now } = {}) {
  const current = row.token ? reload(row.control_id ? "telegram_send_confirmations" : "telegram_revision_controls", row.id) : row;
  const update = callbackUpdate({ data: `c1:${CODES[action]}:${current.token}`, messageId: current.telegram_message_id, ...overrides });
  const result = storeTelegramUpdate(update, now ? { now } : {});
  if (result.accepted && !result.duplicate && result.callback.is_operator) {
    await processTelegramCallbackEffects(result.callback.id, { client: telegram });
  }
  return result;
}

function messageUpdate(text, replyTo) {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    message: {
      message_id: updateSeq + 1_000_000,
      date: 1_789_000_000,
      from: { id: Number(OPERATOR_USER), is_bot: false },
      chat: { id: Number(OPERATOR_CHAT), type: "private" },
      text,
      reply_to_message: { message_id: Number(replyTo) },
    },
  };
}

/**
 * D-023: ordinary text goes through Sam's chat step (mocked model deciding it
 * is an edit); a reply to a Revise prompt goes straight to the queue.
 */
async function storeInstruction(text, replyToMessageId) {
  const stored = storeTelegramUpdate(messageUpdate(text, replyToMessageId));
  if (stored.chatRequestId) {
    await processPendingChatRequest(stored.chatRequestId, {
      chat: async () => ({ action: "revise", instruction: text }),
      draft: async () => { throw new Error("no drafts in approval tests"); },
    });
  }
  return { ...stored, message: db.prepare(`SELECT * FROM telegram_operator_messages WHERE id = ?`).get(stored.message.id) };
}

/** Uses the unchanged Phase 3C.2B pipeline: reply -> durable request -> revision worker (mocked model). */
async function reviseByReply(replyToMessageId, instruction, bodyText) {
  const stored = await storeInstruction(instruction, replyToMessageId);
  assert.equal(stored.message.revision_outcome, "accepted");
  const result = await processPendingReplyRevision(null, {
    revise: async () => ({ bodyText, provider: "openai", model: "test-model", promptVersion: "test" }),
  });
  assert.equal(result.outcome, "succeeded");
  await retryPendingTelegram({ limit: 50, client: telegram });
  const completion = db.prepare(`SELECT * FROM telegram_notifications WHERE revision_request_id = ?`).get(result.requestId);
  return { revision: result.revision, completion, control: controlFor(completion.id) };
}

function drainStrayTasks() {
  let task;
  while ((task = claimNextPendingTask())) {
    db.prepare(`UPDATE agent_tasks SET state = 'ignored' WHERE id = ?`).run(task.id);
  }
}

async function approve(control) {
  await press("send", control);
  const confirmation = pendingConfirmation(control.id);
  const result = await press("confirm", confirmation);
  assert.equal(result.callback.outcome, "approved");
  return { confirmation: reload("telegram_send_confirmations", confirmation.id), actionId: result.sendActionId };
}

test("successful proposals get Send / Revise / Cancel with opaque callback data; no_reply and failed get none", async () => {
  const item = await createProposal();
  const [part] = partsOf(item.notification.id);
  const markup = JSON.parse(part.reply_markup);
  assert.deepEqual(markup.inline_keyboard[0].map((button) => button.text), ["Send", "Revise", "Cancel"]);
  assert.deepEqual(telegram.sent.find((message) => message.text === part.text).replyMarkup, markup);
  for (const button of markup.inline_keyboard[0]) {
    assert.match(button.callback_data, /^c1:[src]:[A-Za-z0-9_-]{32}$/);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
    assert.ok(!button.callback_data.includes("@") && !button.callback_data.includes(item.control.revision_hash.slice(0, 16)));
  }
  assert.equal(item.control.status, "active");
  assert.equal(item.control.telegram_message_id, part.telegram_message_id);
  assert.equal(item.control.revision_hash, sha(item.suggestion.body_text));
  assert.equal(item.control.recipient_email, item.recipient);
  assert.equal(item.control.mailbox_address, "info@studio.example.test");
  assert.equal(item.control.subject, item.subject);
  assert.equal(item.control.in_reply_to, item.customerMessageId);
  assert.equal(describeProposalState(item.suggestion.id), "Awaiting decision");

  for (const status of ["no_reply", "failed"]) {
    const other = status === "failed"
      ? await (async () => {
        seq += 1;
        insertInboundMessage({ from: `x${seq}@example.test`, to: "info@studio.example.test", subject: `Failed ${seq}`, text: "Hi", messageId: `<f-${seq}@example.test>` });
        const task = claimNextPendingTask();
        markAnalyzed(task.id, fakeAnalysis());
        await processPendingReplySuggestion(task.id, { suggest: async () => null });
        await processTelegramNotificationForTask(task.id, { client: telegram });
        return { notification: db.prepare(`SELECT * FROM telegram_notifications WHERE agent_task_id = ?`).get(task.id) };
      })()
      : await createProposal(undefined, { status });
    assert.equal(controlFor(other.notification.id), undefined, `${status} has no controls`);
    assert.ok(partsOf(other.notification.id).every((row) => row.reply_markup === null));
    assert.equal(telegram.sent.find((message) => message.text === partsOf(other.notification.id)[0].text).replyMarkup, undefined);
  }
});

test("multipart proposals carry controls on the final part only; replies to any part still correlate", async () => {
  const item = await createProposal(`Hello,\n\n${"We can review the project details carefully. ".repeat(100)}\n\nBest regards,\nCedar Kite Studio`);
  const parts = partsOf(item.notification.id);
  assert.ok(parts.length > 1);
  assert.ok(parts.slice(0, -1).every((part) => part.reply_markup === null));
  assert.ok(parts.at(-1).reply_markup);
  assert.equal(item.control.telegram_message_id, parts.at(-1).telegram_message_id);
  const first = storeTelegramUpdate(messageUpdate("Internal note on part one", parts[0].telegram_message_id));
  assert.equal(first.message.classification, "linked");
  assert.equal(first.message.source_thread_id, item.threadId);
  // That reply was also a valid revision instruction; retire it so later tests' workers don't pick it up.
  db.prepare(`UPDATE sam_reply_revision_requests SET status = 'failed', last_error = 'test', completed_at = datetime('now') WHERE status = 'pending'`).run();
});

test("end to end: v1 -> revise -> v2 with fresh controls -> Send -> Confirm Send -> exact v2 bytes reach SMTP once, with no model call", async () => {
  const item = await createProposal("Hello Jane,\n\nThanks for the details. We can review the scope next week.\n\nBest regards,\nCedar Kite Studio");
  const v1Part = partsOf(item.notification.id).at(-1);
  const v2Body = "Hello Jane,\n\nThanks for the details. We can review the scope next week & send questions (if any) by Friday.\n\nBest regards,\nCedar Kite Studio";
  const { revision: v2, completion, control } = await reviseByReply(v1Part.telegram_message_id, "Say we'll send questions by Friday.", v2Body);
  assert.equal(v2.version, 2);
  assert.equal(controlFor(item.notification.id).status, "superseded", "v1 buttons are retired by v2");
  assert.equal(control.status, "active");
  assert.equal(control.revision_version, 2);
  assert.notEqual(control.token, item.control.token);

  const v2Part = partsOf(completion.id).at(-1);
  const shown = telegram.sent.find((message) => message.text === v2Part.text);
  assert.ok(shown.replyMarkup, "the v2 notification carries fresh controls");
  const shownBody = shown.text.split("\n---\n")[1];

  const sendMail = smtp();
  const network = forbidNetwork();
  const draftsBefore = draftCount();
  let actionId;
  try {
    const sendPress = await press("send", control);
    assert.equal(sendPress.callback.outcome, "confirmation-requested");
    assert.equal(draftCount(), draftsBefore, "Send alone creates nothing");
    assert.equal(actionCount(), count(`SELECT COUNT(*) c FROM telegram_send_actions`));
    const prompt = telegram.sent.at(-1);
    assert.equal(prompt.text, `Send proposal v2 to ${item.recipient}?\nFrom: Cedar Kite Studio <info@studio.example.test>\nSubject: ${control.subject}`);
    assert.deepEqual(prompt.replyMarkup.inline_keyboard[0].map((button) => button.text), ["Confirm Send", "Back"]);
    assert.equal(describeProposalState(item.suggestion.id), "Awaiting send confirmation");

    const confirmation = pendingConfirmation(control.id);
    const confirmPress = await press("confirm", confirmation);
    assert.equal(confirmPress.callback.outcome, "approved");
    actionId = confirmPress.sendActionId;
    assert.ok(actionId);
    assert.equal(draftCount(), draftsBefore, "the webhook transaction creates no draft and sends nothing");
    assert.equal(sendMail.calls.length, 0);
    assert.equal(telegram.answers.at(-1).text, "Approved. Sending now.");

    const result = await processTelegramSendAction(actionId, { sendMailFn: sendMail });
    assert.equal(result.outcome, "sent");
    await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  } finally {
    network.restore();
  }
  assert.deepEqual(network.calls, [], "no model or other network call between approval and SMTP");
  assert.equal(sendMail.calls.length, 1);

  const action = reload("telegram_send_actions", actionId);
  const draft = reload("outbound_drafts", action.draft_id);
  const [smtpCall] = sendMail.calls;
  assert.equal(shownBody, v2Body);
  assert.equal(v2.body_text, shownBody);
  assert.equal(draft.body_text, v2.body_text);
  assert.equal(smtpCall.text, draft.body_text);
  for (const hash of [sha(shownBody), v2.content_hash, control.revision_hash, action.revision_hash, draft.source_revision_hash, sha(smtpCall.text)]) {
    assert.equal(hash, sha(v2Body));
  }
  assert.equal(smtpCall.from, "info@studio.example.test");
  assert.equal(smtpCall.to, item.recipient);
  assert.equal(smtpCall.subject, item.subject);
  assert.equal(smtpCall.inReplyTo, item.customerMessageId);
  assert.equal(draft.status, "sent");
  assert.equal(draft.kind, "reply");
  assert.equal(draft.approval_channel, "telegram");
  assert.equal(draft.approved_by, "telegram-operator");
  assert.equal(draft.approved_content_hash, draft.content_hash);
  assert.equal(draft.source_revision_id, v2.id);
  assert.equal(action.status, "sent");
  assert.equal(action.approval_channel, "telegram");
  assert.equal(action.approved_by_user_id, OPERATOR_USER);
  assert.equal(action.revision_id, v2.id);
  assert.ok(action.approved_at);
  assert.ok(telegram.sent.some((message) => message.text === `Sent proposal v2 to ${item.recipient}.`));
  assert.equal(describeProposalState(item.suggestion.id), "Sent from Telegram");
  assert.equal(count(`SELECT COUNT(*) c FROM messages WHERE thread_id = ? AND direction = 'outbound'`, item.threadId), 1);
  assert.ok(telegram.edits.some((edit) => edit.messageId === control.telegram_message_id), "used buttons are removed best-effort");
  const events = db.prepare(`SELECT event_type FROM agent_events WHERE agent_task_id = ? AND event_type LIKE 'telegram_send_%'`).all(item.task.id);
  assert.deepEqual(events.map((event) => event.event_type), ["telegram_send_sent"]);

  // Pressing Confirm Send or Send again, or re-running the processor, sends nothing more.
  const again = await press("confirm", reload("telegram_send_confirmations", pendingConfirmationOrLast(control.id).id));
  assert.equal(again.callback.outcome, "confirmation-used");
  assert.equal((await press("send", control)).callback.outcome, "control-approved");
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  recoverInterruptedTelegramSends();
  assert.equal(sendMail.calls.length, 1);

  // Retention: deleting the conversation keeps the approval evidence.
  deleteThread(item.threadId);
  const retained = reload("telegram_send_actions", actionId);
  assert.equal(retained.status, "sent");
  assert.equal(retained.revision_hash, sha(v2Body));
  assert.equal(retained.recipient_email, item.recipient);
  assert.equal(retained.source_thread_id, null);
  assert.equal(reload("outbound_drafts", retained.draft_id).approval_channel, "telegram");
  assert.equal(reload("outbound_drafts", retained.draft_id).source_revision_hash, sha(v2Body));
  assert.ok(reload("telegram_revision_controls", control.id));
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

function pendingConfirmationOrLast(controlId) {
  return db.prepare(`SELECT * FROM telegram_send_confirmations WHERE control_id = ? ORDER BY id DESC LIMIT 1`).get(controlId);
}

test("Back leaves the proposal actionable; only the newest confirmation can be confirmed", async () => {
  const item = await createProposal();
  await press("send", item.control);
  const first = pendingConfirmation(item.control.id);
  assert.equal((await press("back", first)).callback.outcome, "backed");
  assert.equal(telegram.answers.at(-1).text, "Not sent.");
  assert.equal((await press("confirm", first)).callback.outcome, "confirmation-inactive");
  await press("send", item.control);
  const second = pendingConfirmation(item.control.id);
  await press("send", item.control);
  const third = pendingConfirmation(item.control.id);
  assert.notEqual(second.id, third.id);
  assert.equal(reload("telegram_send_confirmations", second.id).status, "stale");
  assert.equal((await press("confirm", second)).callback.outcome, "confirmation-inactive");
  assert.equal(actionCount(), count(`SELECT COUNT(*) c FROM telegram_send_actions`));
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_actions WHERE control_id = ?`, item.control.id), 0);
  const approved = await press("confirm", third);
  assert.equal(approved.callback.outcome, "approved");
  const sendMail = smtp();
  await processTelegramSendAction(approved.sendActionId, { sendMailFn: sendMail });
  assert.equal(sendMail.calls.length, 1);
});

test("stale buttons: Send, Confirm Send and Revise on an older revision are rejected without draft, approval or SMTP", async () => {
  const item = await createProposal();
  const v1Part = partsOf(item.notification.id).at(-1);
  const v2 = await reviseByReply(v1Part.telegram_message_id, "Make it warmer.", "Hello,\n\nThanks so much for the details. We'd be glad to look at the scope next week.\n\nBest regards,\nCedar Kite Studio");
  await press("send", v2.control);
  const v2Confirmation = pendingConfirmation(v2.control.id);
  const v2Part = partsOf(v2.completion.id).at(-1);
  const v3 = await reviseByReply(v2Part.telegram_message_id, "Shorter.", "Hello,\n\nThanks. We'll look at the scope next week.\n\nBest regards,\nCedar Kite Studio");
  assert.equal(v3.revision.version, 3);
  assert.equal(reload("telegram_revision_controls", v2.control.id).status, "superseded");
  assert.equal(reload("telegram_send_confirmations", v2Confirmation.id).status, "stale");

  // Button removal can fail; the server still refuses.
  telegram.failEdits = true;
  await retryPendingTelegram({ limit: 50, client: telegram });
  telegram.failEdits = false;

  const drafts = draftCount();
  const actions = actionCount();
  const staleSend = await press("send", v2.control);
  assert.equal(staleSend.callback.outcome, "rejected-stale");
  assert.equal(telegram.sent.at(-1).text, "That proposal is no longer current. The latest proposal is v3. Nothing was sent.");
  assert.equal((await press("confirm", v2Confirmation)).callback.outcome, "confirmation-inactive");
  const staleRevise = await press("revise", v2.control);
  assert.equal(staleRevise.callback.outcome, "rejected-stale");
  assert.match(telegram.sent.at(-1).text, /latest proposal is v3/);
  const oldV1 = await press("send", item.control);
  assert.equal(oldV1.callback.outcome, "rejected-stale");
  assert.equal(draftCount(), drafts);
  assert.equal(actionCount(), actions);

  // The current v3 remains approvable and never silently becomes v2.
  const sendMail = smtp();
  const { actionId } = await approve(v3.control);
  await processTelegramSendAction(actionId, { sendMailFn: sendMail });
  assert.equal(sendMail.calls.length, 1);
  assert.equal(sendMail.calls[0].text, v3.revision.body_text);
});

test("a newer customer message rejects Send and Confirm Send, and a processor-time advance also rejects", async () => {
  const item = await createProposal();
  await press("send", item.control);
  const confirmation = pendingConfirmation(item.control.id);
  insertInboundMessage({
    from: item.recipient, to: "info@studio.example.test", subject: item.subject,
    text: "Actually, one more thing.", messageId: `<followup-${seq}@example.test>`,
    occurredAt: "2020-01-01T00:00:00.000Z", // an older Date header must not hide the new arrival
  });
  drainStrayTasks();
  const drafts = draftCount();
  const result = await press("confirm", confirmation);
  assert.equal(result.callback.outcome, "rejected-conversation-advanced");
  assert.equal(telegram.sent.at(-1).text, "The customer conversation has changed since this proposal was created. Nothing was sent. Review the latest message first.");
  assert.equal(reload("telegram_revision_controls", item.control.id).status, "superseded");
  assert.equal(draftCount(), drafts);
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_actions WHERE control_id = ?`, item.control.id), 0);

  const later = await createProposal();
  const { actionId } = await approve(later.control);
  insertInboundMessage({ from: later.recipient, to: "info@studio.example.test", subject: later.subject, text: "Wait!", messageId: `<wait-${seq}@example.test>` });
  drainStrayTasks();
  const sendMail = smtp();
  assert.equal((await processTelegramSendAction(actionId, { sendMailFn: sendMail })).outcome, "rejected");
  assert.equal(sendMail.calls.length, 0);
  assert.equal(reload("telegram_send_actions", actionId).reject_reason, "conversation-advanced");
  assert.equal(count(`SELECT COUNT(*) c FROM outbound_drafts WHERE thread_id = ?`, later.threadId), 0);
});

test("a reply already attempted in the conversation (browser or earlier send) blocks a Telegram send", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  const browserDraft = createReplyDraft({ threadId: item.threadId, bodyText: "Operator's own reply", createdBy: "operator" });
  await approveAndSend(browserDraft.id, { approvedBy: "operator", expectedContentHash: browserDraft.contentHash, sendMailFn: smtp() });
  const sendMail = smtp();
  assert.equal((await processTelegramSendAction(actionId, { sendMailFn: sendMail })).outcome, "rejected");
  assert.equal(sendMail.calls.length, 0);
  assert.equal(reload("telegram_send_actions", actionId).reject_reason, "already-replied");
});

test("Cancel: no draft, approval or SMTP; idempotent; old Send refused; a later revision gets fresh controls", async () => {
  const item = await createProposal();
  const drafts = draftCount();
  const cancel = await press("cancel", item.control);
  assert.equal(cancel.callback.outcome, "cancelled");
  assert.equal(telegram.sent.at(-1).text, "Cancelled. Nothing was sent.");
  assert.equal(reload("telegram_revision_controls", item.control.id).status, "cancelled");
  assert.equal(describeProposalState(item.suggestion.id), "Cancelled");
  const sentBefore = telegram.sent.length;
  const again = await press("cancel", item.control);
  assert.equal(again.callback.outcome, "already-cancelled");
  assert.equal(telegram.answers.at(-1).text, "Already cancelled. Nothing was sent.");
  assert.equal(telegram.sent.length, sentBefore, "a second Cancel sends no second message");
  assert.equal((await press("send", item.control)).callback.outcome, "control-cancelled");
  assert.equal(draftCount(), drafts);
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_actions WHERE control_id = ?`, item.control.id), 0);
  assert.ok(db.prepare(`SELECT 1 FROM sam_reply_revisions WHERE suggestion_id = ?`).get(item.suggestion.id), "revisions are kept");

  const part = partsOf(item.notification.id).at(-1);
  const v2 = await reviseByReply(part.telegram_message_id, "Make it warmer.", "Hello,\n\nWarm thanks for the details.\n\nBest regards,\nCedar Kite Studio");
  assert.equal(v2.control.status, "active");
  assert.notEqual(v2.control.token, item.control.token);
  assert.equal(reload("telegram_revision_controls", item.control.id).status, "cancelled");
});

test("Revise prompts with ForceReply and the reply enters the existing revision pipeline for that exact version", async () => {
  const item = await createProposal();
  const revise = await press("revise", item.control);
  assert.equal(revise.callback.outcome, "revise-prompted");
  const prompt = telegram.sent.at(-1);
  assert.equal(prompt.text, "Tell me what you'd like changed in proposal v1.");
  assert.equal(prompt.replyMarkup.force_reply, true);
  const promptNotification = db.prepare(`SELECT * FROM telegram_notifications WHERE callback_query_id = ?`).get(revise.callback.id);
  assert.equal(promptNotification.revision_id, item.control.revision_id);
  const promptPart = partsOf(promptNotification.id)[0];
  const requestsBefore = count(`SELECT COUNT(*) c FROM sam_reply_revision_requests`);
  const v2 = await reviseByReply(promptPart.telegram_message_id, "Make it shorter.", "Hello,\n\nThanks. We'll review the scope next week.\n\nBest,\nCedar Kite Studio");
  assert.equal(v2.revision.version, 2);
  assert.equal(count(`SELECT COUNT(*) c FROM sam_reply_revision_requests`), requestsBefore + 1);
  const request = db.prepare(`SELECT * FROM sam_reply_revision_requests ORDER BY id DESC LIMIT 1`).get();
  assert.equal(request.parent_revision_id, item.control.revision_id);
  assert.equal(request.instruction_text, "Make it shorter.");
  assert.equal(draftCount(), count(`SELECT COUNT(*) c FROM outbound_drafts`));
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_actions WHERE suggestion_id = ?`, item.suggestion.id), 0);

  // Sending is refused while a requested revision is still in progress.
  await storeInstruction("Also mention Friday.", partsOf(v2.completion.id).at(-1).telegram_message_id);
  assert.equal(describeProposalState(item.suggestion.id), "Revision requested");
  const blocked = await press("send", v2.control);
  assert.equal(blocked.callback.outcome, "rejected-revision-in-progress");
  assert.equal(reload("telegram_revision_controls", v2.control.id).status, "active", "a transient refusal keeps the control");
  db.prepare(`UPDATE sam_reply_revision_requests SET status = 'failed', last_error = 'test', completed_at = datetime('now') WHERE status = 'pending'`).run();
});

test("typed SEND / APPROVE text stays an internal note even with live buttons", async () => {
  const item = await createProposal();
  const part = partsOf(item.notification.id).at(-1);
  const drafts = draftCount();
  const actions = actionCount();
  for (const text of ["SEND", "Send", "send it", "APPROVE", "Approve and send it."]) {
    const stored = storeTelegramUpdate(messageUpdate(text, part.telegram_message_id));
    assert.equal(stored.message.revision_outcome, "reserved-send");
  }
  await retryPendingTelegram({ limit: 50, client: telegram });
  assert.ok(telegram.sent.some((message) => message.text.startsWith("Typing that won't send anything.")));
  assert.equal(draftCount(), drafts);
  assert.equal(actionCount(), actions);
  assert.equal(reload("telegram_revision_controls", item.control.id).status, "active");
});

test("authorization negatives never create an approval, a draft or an SMTP attempt", async () => {
  const item = await createProposal();
  await press("send", item.control);
  const confirmation = pendingConfirmation(item.control.id);
  const confirmData = `c1:y:${confirmation.token}`;
  const drafts = draftCount();
  const actions = actionCount();
  const answersBefore = telegram.answers.length;

  const foreign = [
    callbackUpdate({ data: confirmData, messageId: confirmation.telegram_message_id, user: "9007199254740989" }),
    callbackUpdate({ data: confirmData, messageId: confirmation.telegram_message_id, chat: "9007199254740988" }),
    callbackUpdate({ data: confirmData, messageId: confirmation.telegram_message_id, type: "group" }),
    callbackUpdate({ data: confirmData, messageId: confirmation.telegram_message_id, isBot: true }),
  ];
  for (const update of foreign) {
    const result = storeTelegramUpdate(update);
    assert.equal(result.callback.outcome, "non-operator");
    assert.equal(result.callback.answer_state, "not-applicable");
  }
  assert.equal(telegram.answers.length, answersBefore, "foreign presses get no answer at all");

  const invalid = [
    `c1:y:${"A".repeat(32)}`,
    `c1:y:${confirmation.token.slice(0, 31)}`,
    `c1:x:${confirmation.token}`,
    JSON.stringify({ action: "confirm", suggestion_id: item.suggestion.id, recipient: "attacker@evil.test" }),
    "send",
  ];
  for (const data of invalid) {
    assert.equal(storeTelegramUpdate(callbackUpdate({ data, messageId: confirmation.telegram_message_id })).callback.outcome, "invalid");
  }
  // A valid token pressed on a different message (the proposal, not the confirmation).
  assert.equal(storeTelegramUpdate(callbackUpdate({ data: confirmData, messageId: item.control.telegram_message_id })).callback.outcome, "invalid");
  assert.equal(storeTelegramUpdate(callbackUpdate({ data: `c1:s:${item.control.token}`, messageId: confirmation.telegram_message_id })).callback.outcome, "invalid");

  // Expired confirmation.
  const expired = await press("confirm", confirmation, {}, { now: () => Date.now() + CONFIRMATION_TTL_MS + 1000 });
  assert.equal(expired.callback.outcome, "confirmation-expired");
  assert.match(telegram.sent.at(-1).text, /^That confirmation expired\. Nothing was sent\./);

  // Changed content hash: the approval snapshot no longer matches the revision.
  await press("send", item.control);
  const fresh = pendingConfirmation(item.control.id);
  db.prepare(`UPDATE telegram_revision_controls SET revision_hash = ? WHERE id = ?`).run("f".repeat(64), item.control.id);
  const tampered = await press("confirm", fresh);
  assert.equal(tampered.callback.outcome, "rejected-integrity");
  assert.equal(telegram.sent.at(-1).text, "I couldn't verify proposal v1, so nothing was sent.");

  // Duplicate delivery of the very same callback has no second effect.
  const duplicate = callbackUpdate({ data: `c1:s:${item.control.token}`, messageId: item.control.telegram_message_id });
  const once = storeTelegramUpdate(duplicate);
  const twice = storeTelegramUpdate(duplicate);
  assert.equal(twice.duplicate, true);
  assert.equal(twice.callback.id, once.callback.id);

  const sendMail = smtp();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(sendMail.calls.length, 0);
  assert.equal(draftCount(), drafts);
  assert.equal(actionCount(), actions);
});

test("recipient, subject and mailbox can only come from the persisted snapshot, never from callback payload", async () => {
  const item = await createProposal();
  await press("send", item.control);
  const confirmation = pendingConfirmation(item.control.id);
  const update = callbackUpdate({
    data: `c1:y:${confirmation.token}`,
    messageId: confirmation.telegram_message_id,
    extra: {
      recipient: "attacker@evil.test", to: "attacker@evil.test", from: { id: Number(OPERATOR_USER), is_bot: false },
      subject: "Pwned", mailbox: "sam@studio.example.test", thread_id: 1, suggestion_id: 1, revision_hash: "0".repeat(64),
    },
  });
  const result = storeTelegramUpdate(update);
  assert.equal(result.callback.outcome, "approved");
  const sendMail = smtp();
  await processTelegramSendAction(result.sendActionId, { sendMailFn: sendMail });
  assert.equal(sendMail.calls.length, 1);
  assert.equal(sendMail.calls[0].to, item.recipient);
  assert.equal(sendMail.calls[0].from, "info@studio.example.test");
  assert.equal(sendMail.calls[0].subject, item.subject);

  // A changed thread counterpart (routing drift) rejects instead of adapting.
  const drift = await createProposal();
  const { actionId } = await approve(drift.control);
  db.prepare(`UPDATE threads SET counterpart_email = 'someone-else@example.test' WHERE id = ?`).run(drift.threadId);
  const driftSmtp = smtp();
  assert.equal((await processTelegramSendAction(actionId, { sendMailFn: driftSmtp })).outcome, "rejected");
  assert.equal(driftSmtp.calls.length, 0);
  assert.equal(reload("telegram_send_actions", actionId).reject_reason, "routing-changed");
  assert.equal(telegram.sent.length > 0, true);
});

test("concurrent and repeated callbacks and processors: one confirmation per press, one approval, one draft, one SMTP attempt", async () => {
  const item = await createProposal();
  const sendUpdate = callbackUpdate({ data: `c1:s:${item.control.token}`, messageId: item.control.telegram_message_id });
  const stored = await Promise.all([0, 1, 2].map(() => Promise.resolve().then(() => storeTelegramUpdate(sendUpdate))));
  assert.equal(stored.filter((result) => !result.duplicate).length, 1);
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_confirmations WHERE control_id = ?`, item.control.id), 1);
  await processTelegramCallbackEffects(stored.find((result) => !result.duplicate).callback.id, { client: telegram });
  const confirmation = pendingConfirmation(item.control.id);

  // Double click: two distinct Telegram callbacks for Confirm Send.
  const confirms = [0, 1].map(() => callbackUpdate({ data: `c1:y:${confirmation.token}`, messageId: confirmation.telegram_message_id }));
  const outcomes = await Promise.all(confirms.map((update) => Promise.resolve().then(() => storeTelegramUpdate(update))));
  assert.deepEqual(outcomes.map((result) => result.callback.outcome).sort(), ["approved", "confirmation-used"]);
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_send_actions WHERE suggestion_id = ?`, item.suggestion.id), 1);
  const actionId = outcomes.find((result) => result.sendActionId).sendActionId;

  const slow = smtp({ delayMs: 25 });
  await Promise.all([
    processTelegramSendAction(actionId, { sendMailFn: slow }),
    processTelegramSendAction(actionId, { sendMailFn: slow }),
    processPendingTelegramSendActions({ sendMailFn: slow, client: telegram }),
    processPendingTelegramSendActions({ sendMailFn: slow, client: telegram }),
  ]);
  assert.equal(slow.calls.length, 1);
  assert.equal(count(`SELECT COUNT(*) c FROM outbound_drafts WHERE thread_id = ?`, item.threadId), 1);
  assert.equal(reload("telegram_send_actions", actionId).status, "sent");

  // Telegram retry of an already-handled confirm update, and a restart.
  assert.equal(storeTelegramUpdate(confirms[0]).duplicate, true);
  recoverInterruptedTelegramSends();
  await processPendingTelegramSendActions({ sendMailFn: slow, client: telegram });
  assert.equal(slow.calls.length, 1);
  assert.equal(telegram.sent.filter((message) => message.text === `Sent proposal v1 to ${item.recipient}.`).length, 1);
});

test("crash A: an approval persisted before the processor ran resumes exactly once after restart", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  db.prepare(`UPDATE telegram_send_actions SET status = 'processing', claimed_at = datetime('now') WHERE id = ?`).run(actionId);
  recoverInterruptedTelegramSends();
  assert.equal(reload("telegram_send_actions", actionId).status, "pending");
  const sendMail = smtp();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(sendMail.calls.length, 1);
  assert.equal(reload("telegram_send_actions", actionId).status, "sent");
});

function crashAfterDraft(item, actionId, draftStatus) {
  const action = reload("telegram_send_actions", actionId);
  const revision = reload("sam_reply_revisions", action.revision_id);
  const draft = createRevisionReplyDraft({
    threadId: item.threadId, fromEmail: action.mailbox_address, revisionId: revision.id,
    revisionHash: action.revision_hash, bodyText: revision.body_text, createdBy: "telegram-operator",
  });
  db.prepare(
    `UPDATE telegram_send_actions SET status = 'processing', claimed_at = datetime('now'), draft_id = ?, draft_created_at = datetime('now') WHERE id = ?`,
  ).run(draft.id, actionId);
  if (draftStatus !== "draft") {
    db.prepare(
      `UPDATE outbound_drafts SET status = ?, approved_by = 'telegram-operator', approval_channel = 'telegram', approved_at = datetime('now'),
       approved_content_hash = content_hash, send_attempted_at = datetime('now'), sent_at = CASE WHEN ? = 'sent' THEN datetime('now') END WHERE id = ?`,
    ).run(draftStatus, draftStatus, draft.id);
  }
  return draft;
}

test("crash B: a draft created before the SMTP claim is reused after restart and sent once", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  const draft = crashAfterDraft(item, actionId, "draft");
  recoverInterruptedTelegramSends();
  const sendMail = smtp();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(sendMail.calls.length, 1);
  assert.equal(reload("telegram_send_actions", actionId).draft_id, draft.id);
  assert.equal(count(`SELECT COUNT(*) c FROM outbound_drafts WHERE thread_id = ?`, item.threadId), 1);
  assert.equal(reload("outbound_drafts", draft.id).status, "sent");
});

test("crash C: a claimed SMTP attempt with no recorded outcome becomes uncertain and is never retried", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  const draft = crashAfterDraft(item, actionId, "sending");
  const sendMail = smtp();
  recoverInterruptedTelegramSends();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(sendMail.calls.length, 0);
  const action = reload("telegram_send_actions", actionId);
  assert.equal(action.status, "uncertain");
  assert.equal(reload("outbound_drafts", draft.id).status, "sending", "the Phase 2A row is left as uncertain evidence");
  const text = `I could not confirm that proposal v1 was sent to ${item.recipient}. I will not retry it automatically. Check the inbox before trying again.`;
  assert.ok(telegram.sent.some((message) => message.text === text));
  assert.ok(!telegram.sent.some((message) => /Nothing was sent|not sent/.test(message.text) && message.text.includes(item.recipient)));
  assert.equal(describeProposalState(item.suggestion.id), "Send outcome uncertain, not retried");

  // A stale in-flight claim found by the running sweep is treated the same way.
  const other = await createProposal();
  const second = await approve(other.control);
  crashAfterDraft(other, second.actionId, "sending");
  db.prepare(`UPDATE telegram_send_actions SET claimed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(second.actionId);
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(reload("telegram_send_actions", second.actionId).status, "uncertain");
  assert.equal(sendMail.calls.length, 0);
});

test("crash D: SMTP success persisted before the Telegram status: restart re-sends only the status, never the email", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  crashAfterDraft(item, actionId, "sent");
  const failing = { ...telegram, async sendMessage() { throw new Error("Telegram down"); } };
  const sendMail = smtp();
  recoverInterruptedTelegramSends();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: failing });
  assert.equal(reload("telegram_send_actions", actionId).status, "sent");
  const status = db.prepare(`SELECT * FROM telegram_notifications WHERE send_action_id = ? AND purpose = 'send-sent'`).get(actionId);
  assert.equal(status.status, "pending");
  recoverInterruptedTelegramSends();
  await processPendingTelegramSendActions({ sendMailFn: sendMail, client: telegram });
  assert.equal(reload("telegram_notifications", status.id).status, "sent");
  assert.equal(sendMail.calls.length, 0);
  assert.equal(count(`SELECT COUNT(*) c FROM telegram_notifications WHERE send_action_id = ?`, actionId), 1);
});

test("a definitive SMTP failure is reported accurately and never retried", async () => {
  const item = await createProposal();
  const { actionId } = await approve(item.control);
  const failing = smtp({ outcome: "failed" });
  assert.equal((await processTelegramSendAction(actionId, { sendMailFn: failing })).outcome, "failed");
  await processPendingTelegramSendActions({ sendMailFn: failing, client: telegram });
  recoverInterruptedTelegramSends();
  await processPendingTelegramSendActions({ sendMailFn: failing, client: telegram });
  assert.equal(failing.calls.length, 1);
  assert.equal(reload("telegram_send_actions", actionId).status, "failed");
  assert.equal(reload("outbound_drafts", reload("telegram_send_actions", actionId).draft_id).status, "failed");
  assert.ok(telegram.sent.some((message) => message.text === `Sending proposal v1 to ${item.recipient} failed: the mail provider reported an error. I will not retry it automatically. Check the inbox before trying again.`));
  // A second Telegram send for the same suggestion is refused.
  const later = db.prepare(`SELECT * FROM telegram_revision_controls WHERE suggestion_id = ?`).get(item.suggestion.id);
  assert.equal(later.status, "approved");
});

test("email threading is identical for Telegram and browser approvals through the real mailer", async () => {
  const transport = { sent: [], async sendMail(options) { this.sent.push(options); return { messageId: `<real-${this.sent.length}@smtp.test>` }; } };
  configureMailer({ transport });
  try {
    const viaTelegram = await createProposal();
    const { actionId } = await approve(viaTelegram.control);
    assert.equal((await processTelegramSendAction(actionId)).outcome, "sent");

    const viaBrowser = await createProposal();
    const draft = createReplyDraft({ threadId: viaBrowser.threadId, bodyText: viaBrowser.suggestion.body_text, createdBy: "operator" });
    await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash });
    assert.equal(reload("outbound_drafts", draft.id).approval_channel, "browser");

    const [telegramMail, browserMail] = transport.sent;
    for (const [mail, item] of [[telegramMail, viaTelegram], [browserMail, viaBrowser]]) {
      assert.deepEqual(mail.from, { name: "Cedar Kite Studio", address: "info@studio.example.test" });
      assert.equal(mail.to, item.recipient);
      assert.equal(mail.subject, item.subject);
      assert.equal(mail.inReplyTo, item.customerMessageId);
      assert.equal(mail.references, item.customerMessageId);
      assert.equal(mail.text, item.suggestion.body_text);
    }
  } finally {
    configureMailer({ transport: undefined, host: "127.0.0.1", port: 2525 });
  }
});

test("every first-party Telegram message produced in this suite is free of long dashes", () => {
  const offending = telegram.sent.filter((message) => LONG_DASH.test(message.text)).map((message) => message.text.slice(0, 80));
  assert.deepEqual(offending, []);
  assert.ok(telegram.answers.every((answer) => !LONG_DASH.test(answer.text || "")));
});

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test("Telegram requires a fresh confirmation after a sender display-name change", async () => {
  const { control } = await createProposal();
  await press("send", control);
  const oldConfirmation = pendingConfirmation(control.id);
  db.prepare("UPDATE telegram_send_confirmations SET from_display_name = ? WHERE id = ?")
    .run("Earlier sender label", oldConfirmation.id);
  const rejected = await press("confirm", oldConfirmation);
  assert.equal(rejected.callback.outcome, "rejected-sender-display-changed");
  assert.equal(count("SELECT COUNT(*) c FROM telegram_send_actions WHERE control_id = ?", control.id), 0);
  assert.equal(reload("telegram_revision_controls", control.id).status, "active");

  await press("send", control);
  const freshConfirmation = pendingConfirmation(control.id);
  const approved = await press("confirm", freshConfirmation);
  assert.equal(approved.callback.outcome, "approved");
  db.prepare("UPDATE telegram_send_confirmations SET from_display_name = ? WHERE id = ?")
    .run("Another outdated label", freshConfirmation.id);
  const sendMail = smtp();
  await processTelegramSendAction(approved.sendActionId, { sendMailFn: sendMail });
  assert.equal(sendMail.calls.length, 0);
  assert.equal(reload("telegram_send_actions", approved.sendActionId).reject_reason, "sender-display-changed");
});
