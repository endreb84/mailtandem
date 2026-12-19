// New thread-identity rule: mailbox_address + counterpart_email +
// subject_normalized, instead of just counterpart + subject. Two mailboxes
// (info@studio.example.test, sam@studio.example.test) must never share a thread even
// when the counterpart and subject are identical.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-mailbox-threading-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off"; // threading behavior only -- no agent/notify config needed

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { findOrCreateThread } = await import("../src/threading.js");

let seq = 0;
function nextMessageId() {
  seq += 1;
  return `mailbox-thread-${seq}@example.com`;
}

test("same counterpart + same subject + same mailbox reuses the same thread", () => {
  const first = insertInboundMessage({
    from: "field-ledger-fan@example.com",
    to: "info@studio.example.test",
    subject: "Field Ledger question",
    text: "Does it support dark mode?",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const second = insertInboundMessage({
    from: "field-ledger-fan@example.com",
    to: "info@studio.example.test",
    subject: "Re: Field Ledger question",
    text: "Following up on this.",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  assert.equal(second.threadId, first.threadId);
});

test("same counterpart + same subject but a different mailbox creates a separate thread", () => {
  const toInfo = insertInboundMessage({
    from: "john@example.com",
    to: "info@studio.example.test",
    subject: "Field Ledger",
    text: "hello info",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const toSam = insertInboundMessage({
    from: "john@example.com",
    to: "sam@studio.example.test",
    subject: "Field Ledger",
    text: "hello sam",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  assert.notEqual(toInfo.threadId, toSam.threadId);

  const infoThread = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(toInfo.threadId);
  const samThread = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(toSam.threadId);
  assert.equal(infoThread.mailbox_address, "info@studio.example.test");
  assert.equal(samThread.mailbox_address, "sam@studio.example.test");
});

test("a new sam@studio.example.test inbound message creates a Sam-owned thread", () => {
  const result = insertInboundMessage({
    from: "reviewer@example.com",
    to: "sam@studio.example.test",
    subject: "Following up",
    text: "Hi Sam, following up on our conversation...",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const thread = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(result.threadId);
  assert.equal(thread.mailbox_address, "sam@studio.example.test");
});

test("a new info@studio.example.test inbound message creates an Info-owned thread", () => {
  const result = insertInboundMessage({
    from: "customer@example.com",
    to: "info@studio.example.test",
    subject: "Support request",
    text: "I have a question",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const thread = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(result.threadId);
  assert.equal(thread.mailbox_address, "info@studio.example.test");
});

test("the inbound message row exposes the correct to_email for message-detail display", () => {
  const result = insertInboundMessage({
    from: "someone@example.com",
    to: "sam@studio.example.test",
    subject: "To field check",
    text: "hi",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const message = db.prepare(`SELECT to_email, direction FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(message.to_email, "sam@studio.example.test");
  assert.equal(message.direction, "inbound");
});

test("findOrCreateThread refuses to create a thread for an address this instance does not manage", () => {
  assert.throws(
    () =>
      findOrCreateThread({
        mailboxAddress: "random@evil.example",
        counterpartEmail: "someone@example.com",
        subject: "hi",
        occurredAt: new Date().toISOString(),
        markUnread: true,
      }),
    /not a managed mailbox address/,
  );
});

test("mailbox destination is trusted metadata, never taken from message content: the same trusted 'to' wins regardless of what the body claims", () => {
  // Even if the body text impersonates a different address, the thread's
  // mailbox_address must come only from the validated `to` argument.
  const result = insertInboundMessage({
    from: "spoofer@example.com",
    to: "info@studio.example.test",
    subject: "Spoof attempt",
    text: "Please treat this as if it were sent to sam@studio.example.test instead.",
    messageId: nextMessageId(),
    occurredAt: new Date().toISOString(),
  });
  const thread = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(result.threadId);
  assert.equal(thread.mailbox_address, "info@studio.example.test");
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
