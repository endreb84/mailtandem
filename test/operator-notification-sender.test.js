// Phase 3C.1 (D-015) sender regression: every internal notification -- Sam
// analysis notification, dead-letter alert, operator-channel acknowledgement --
// is rendered From "Sam | Cedar Kite Studio" <sam@studio.example.test> with Reply-To
// Sam and the Message-ID persisted for it, while human-approved customer mail
// keeps its selected mailbox identity. Rendered to real MIME by nodemailer's
// stream transport (nothing leaves the process), so the assertions are on the
// headers a mail client would actually see.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createTransport } from "nodemailer";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const SAM_FROM = '"Sam | Cedar Kite Studio" <sam@studio.example.test>';
// Rendered on the wire; nodemailer only quotes a display name that needs it.
const INFO_FROM = "Cedar Kite Studio <info@studio.example.test>";
const NOTIFY = "notify@example.test";
const OPERATOR = "operator@example.test";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-notification-sender-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = NOTIFY;
process.env.MAIL_AGENT_OPERATOR_EMAIL = OPERATOR;
// The pre-3C.1 notification sender settings. They must no longer matter.
process.env.SMTP_FROM_ADDRESS = "info@studio.example.test";
process.env.MAIL_FROM_NAME = "Legacy Notification Name";
delete process.env.SMTP_HOST;

const { db } = await import("../src/db.js");
const { configureMailer } = await import("../src/mailer.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const { validateInboundAlert, processInboundAlert } = await import("../src/inbound-alerts.js");
const { sendOperatorAcknowledgement } = await import("../src/operator-channel.js");
const { createReplyDraft, approveAndSend } = await import("../src/outbound.js");

const renderer = createTransport({ streamTransport: true, buffer: true, newline: "unix" });
const rendered = [];
configureMailer({
  transport: {
    async sendMail(options) {
      const info = await renderer.sendMail(options);
      rendered.push({ envelope: info.envelope, headers: parseHeaders(info.message.toString()) });
      return info;
    },
  },
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

/** Top-level MIME headers, unfolded, keyed by lowercase name. */
function parseHeaders(raw) {
  const block = raw.slice(0, raw.indexOf("\n\n")).replace(/\n[ \t]+/g, " ");
  return Object.fromEntries(block.split("\n").map((line) => {
    const i = line.indexOf(":");
    return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()];
  }));
}

function assertSamNotification(mail, record) {
  assert.equal(mail.headers.from, SAM_FROM);
  assert.equal(mail.headers["reply-to"], "sam@studio.example.test");
  assert.equal(mail.headers.to, NOTIFY);
  assert.equal(mail.envelope.from, "sam@studio.example.test", "the SMTP envelope sender is Sam too");
  assert.deepEqual(mail.envelope.to, [NOTIFY]);
  assert.equal(mail.headers["message-id"], record.rfc_message_id, "the Message-ID on the wire is the persisted one");
  assert.equal(mail.headers["auto-submitted"] !== undefined, true);
  assert.equal(mail.headers.cc, undefined);
  assert.equal(mail.headers.bcc, undefined);
}

let seq = 0;
function seedCustomerThread(mailbox) {
  seq += 1;
  return insertInboundMessage({
    deliveryId: randomUUID(),
    from: `customer${seq}@example.test`,
    to: mailbox,
    subject: `Sender test ${seq}`,
    text: "Hello, can you help?",
    messageId: `<sender-test-${seq}@example.test>`,
    occurredAt: new Date().toISOString(),
  });
}

test("the Sam analysis notification is from Sam, replyable to Sam, with its persisted Message-ID", async () => {
  rendered.length = 0;
  seedCustomerThread("info@studio.example.test");
  const task = claimNextPendingTask();
  await processTask(task, { analyze: async () => fakeAnalysis(), suggest: async () => fakeSuggestion() });

  assert.equal(rendered.length, 1);
  const record = db.prepare(`SELECT * FROM operator_notifications WHERE agent_task_id = ?`).get(task.id);
  assertSamNotification(rendered[0], record);
  assert.equal(rendered[0].headers["auto-submitted"], "auto-generated");
  assert.equal(rendered[0].headers["in-reply-to"], undefined);
});

test("the dead-letter operator alert is from Sam, replyable to Sam, with its persisted Message-ID", async () => {
  rendered.length = 0;
  const deliveryId = randomUUID();
  const { alert } = validateInboundAlert({ type: "inbound-dead-letter", deliveryId, deadKey: `dead/${deliveryId}.eml`, reason: "retries-exhausted" });
  assert.equal((await processInboundAlert(alert)).outcome, "sent");

  const record = db.prepare(
    `SELECT n.* FROM operator_notifications n JOIN inbound_alerts a ON a.id = n.inbound_alert_id WHERE a.delivery_id = ?`,
  ).get(deliveryId);
  assertSamNotification(rendered[0], record);
});

test("the operator-channel acknowledgement is from Sam, replyable to Sam, threaded onto the operator's message", async () => {
  rendered.length = 0;
  const result = insertInboundMessage({
    deliveryId: randomUUID(),
    from: OPERATOR,
    to: "sam@studio.example.test",
    subject: "A note for Sam",
    text: "Just a note.",
    messageId: "<note-1@mail.example.test>",
    occurredAt: new Date().toISOString(),
  });
  assert.equal((await sendOperatorAcknowledgement(result.operatorMessageId)).outcome, "sent");

  const record = db.prepare(`SELECT * FROM operator_notifications WHERE operator_message_id = ?`).get(result.operatorMessageId);
  assertSamNotification(rendered[0], record);
  assert.equal(rendered[0].headers["auto-submitted"], "auto-replied");
  assert.equal(rendered[0].headers["in-reply-to"], "<note-1@mail.example.test>");
  assert.equal(rendered[0].headers.references, "<note-1@mail.example.test>");
  assert.equal(rendered[0].headers.subject, "Re: A note for Sam");
});

test("human-approved Info customer mail still uses the Info identity, with none of the notification headers", async () => {
  rendered.length = 0;
  const { threadId } = seedCustomerThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Happy to help.", createdBy: "operator" });
  assert.equal((await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash })).outcome, "sent");

  const [mail] = rendered;
  assert.equal(mail.headers.from, INFO_FROM);
  assert.equal(mail.envelope.from, "info@studio.example.test");
  assert.equal(mail.headers["reply-to"], undefined);
  assert.equal(mail.headers["auto-submitted"], undefined);
  assert.ok(!/sam-notify-/.test(mail.headers["message-id"]), "customer mail is not an operator notification");
  assert.equal(count("operator_notifications", "source_thread_id = ? AND kind <> 'sam-analysis'", threadId), 0);
});

test("human-approved Sam customer mail still uses the Sam identity, with none of the notification headers", async () => {
  rendered.length = 0;
  const { threadId } = seedCustomerThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Happy to help.", createdBy: "operator" });
  assert.equal((await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash })).outcome, "sent");

  const [mail] = rendered;
  assert.equal(mail.headers.from, SAM_FROM);
  assert.equal(mail.headers.to, db.prepare(`SELECT counterpart_email FROM threads WHERE id = ?`).get(threadId).counterpart_email);
  assert.equal(mail.headers["reply-to"], undefined);
  assert.equal(mail.headers["auto-submitted"], undefined);
  assert.ok(!/sam-notify-/.test(mail.headers["message-id"]));
});

function count(table, where, ...params) {
  return db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE ${where}`).get(...params).c;
}
