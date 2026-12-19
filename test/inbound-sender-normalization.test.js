// Covers the app-side half of the sender/normalization fix: storing the
// MIME From address/display name separately from the SMTP envelope sender,
// threading behavior on the (now-correct) counterpart address, and the
// display-time cleanup layer for message bodies that predate normalization.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-sender-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.INBOUND_BLOCKED_SENDER_DOMAINS = "blocked.example.test";
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { normalizeForDisplay, decodeEntities, normalizeWhitespace } = await import("../src/text-normalize.js");

test("the SES/VERP envelope address is preserved separately while the visible sender uses the parsed MIME From address+name", () => {
  const result = insertInboundMessage({
    from: "kevin@example.com", // what the Worker resolved as the MIME From address
    fromName: "Kevin Smith",
    envelopeFrom: "010f01a09b17fae7-72e476ef@relay-east.example.test",
    to: "info@studio.example.test",
    subject: "Hello",
    text: "Hi there",
    messageId: "msg-envelope-1@example.com",
    occurredAt: new Date().toISOString(),
  });

  const row = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(row.from_email, "kevin@example.com");
  assert.equal(row.from_name, "Kevin Smith");
  assert.equal(row.envelope_from, "010f01a09b17fae7-72e476ef@relay-east.example.test");

  const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(result.threadId);
  assert.equal(thread.counterpart_email, "kevin@example.com", "threading/reply-to uses the real sender, not the envelope address");
});

test("a message with no usable MIME From (worker fell back to the envelope address) stores no display name, and envelope_from equals from_email", () => {
  const result = insertInboundMessage({
    from: "010201a0a00c4372-ab0085cb@relay-west.example.test",
    envelopeFrom: "010201a0a00c4372-ab0085cb@relay-west.example.test",
    to: "info@studio.example.test",
    subject: "No usable From header",
    text: "hi",
    messageId: "msg-envelope-2@example.com",
    occurredAt: new Date().toISOString(),
  });
  const row = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(row.from_name, null);
  assert.equal(row.from_email, row.envelope_from);
});

test("fromName/envelopeFrom are optional -- a payload without them (pre-upgrade Worker shape) still inserts cleanly", () => {
  const result = insertInboundMessage({
    from: "plain@example.com",
    to: "info@studio.example.test",
    subject: "No extra fields",
    text: "hi",
    messageId: "msg-envelope-3@example.com",
    occurredAt: new Date().toISOString(),
  });
  const row = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(row.from_name, null);
  assert.equal(row.envelope_from, null);
});

test("two different threads for the same counterpart+subject stay distinct if the sender address genuinely differs (e.g. old envelope-keyed thread vs. new MIME-keyed thread) -- no forced reconciliation", () => {
  const legacy = insertInboundMessage({
    from: "010f01a0deadbeef@relay-east.example.test", // simulates a pre-fix stored thread keyed on the envelope address
    to: "info@studio.example.test",
    subject: "Weekly Digest",
    text: "old-style thread",
    messageId: "msg-legacy@example.com",
    occurredAt: new Date().toISOString(),
  });
  const fixed = insertInboundMessage({
    from: "digest@example.com", // same real sender, now correctly resolved
    fromName: "Example Digest",
    envelopeFrom: "010f01a0deadbeef2@relay-east.example.test",
    to: "info@studio.example.test",
    subject: "Weekly Digest",
    text: "new-style thread",
    messageId: "msg-fixed@example.com",
    occurredAt: new Date().toISOString(),
  });
  assert.notEqual(legacy.threadId, fixed.threadId);
});

test("normalizeForDisplay cleans up a historical message's stored body without altering the stored row (display-only)", () => {
  const messyBody = "Hi there! &amp; welcome.\r\n        \r\n        \r\n        \r\n\r\n\r\n\r\nThanks.";
  const result = insertInboundMessage({
    from: "old-sender@example.com",
    to: "info@studio.example.test",
    subject: "Old message",
    text: messyBody,
    messageId: "msg-old-1@example.com",
    occurredAt: new Date().toISOString(),
  });

  const stored = db.prepare(`SELECT body_text FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(stored.body_text, messyBody, "the stored row itself is untouched");

  const displayed = normalizeForDisplay(stored.body_text);
  assert.equal(displayed, "Hi there! & welcome.\n\nThanks.");
});

test("normalizeForDisplay is idempotent on already-clean text (safe to apply uniformly to old and new mail alike)", () => {
  const clean = "Hi there!\n\nThanks.";
  assert.equal(normalizeForDisplay(clean), clean);
});

test("decodeEntities/normalizeWhitespace building blocks are exported and behave as expected in isolation", () => {
  assert.equal(decodeEntities("Tom &amp; Jerry"), "Tom & Jerry");
  assert.equal(normalizeWhitespace("a\n\n\n\nb"), "a\n\nb");
});

test("blocked.example.test is dropped across both mailboxes without storage or agent side effects, including redelivery", () => {
  const tables = ["threads", "messages", "attachments", "agent_tasks", "agent_events", "operator_messages", "outbound_drafts", "telegram_notifications"];
  const snapshot = () => tables.map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const before = snapshot();
  for (const to of ["info@studio.example.test", "sam@studio.example.test"]) {
    for (const sender of [
      { from: "fictionaldirectory@blocked.example.test", envelopeFrom: "bounce@relay-east.example.test" },
      { from: "  Another@BLOCKED.EXAMPLE.TEST  " },
      { from: "sender@example.com", envelopeFrom: " Bounce@Blocked.Example.Test " },
    ]) {
      const payload = { ...sender, to, subject: "Blocked", text: "Pitch", attachments: [{ filename: "pitch.txt", content: Buffer.from("pitch") }] };
      assert.deepEqual(insertInboundMessage(payload), { blocked: true });
      assert.deepEqual(insertInboundMessage(payload), { blocked: true });
      assert.deepEqual(snapshot(), before);
    }
  }
});

test("shared SES envelope senders and similar domain names remain deliverable", () => {
  for (const from of ["sender@example.com", "sender@notblocked.example.test", "sender@blocked.example.test.example.com", "blocked.example.test@example.com"]) {
    const result = insertInboundMessage({ from, envelopeFrom: "bounce@relay-east.example.test", to: "info@studio.example.test", subject: "Allowed", text: "Hello" });
    assert.ok(result.messageId);
    assert.equal(db.prepare("SELECT from_email FROM messages WHERE id = ?").get(result.messageId).from_email, from);
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_tasks WHERE message_id = ?").get(result.messageId).n, 1);
  }
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
