// Phase 3C.1 migration: operator_notifications, operator_messages,
// operator_message_attachments and messages.references_header, applied by
// src/db.js to a database shaped like production before this change. It must
// be additive (no existing row touched), idempotent across restarts, and keep
// SQLite integrity and foreign keys clean.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-operator-migration-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const EXISTING_TABLES = ["threads", "messages", "attachments", "agent_tasks", "agent_events", "sam_reply_suggestions", "outbound_drafts", "outbound_draft_attachments", "inbound_alerts"];

// Build the full current schema, then remove everything Phase 3C.1 added and
// fill in representative pre-3C.1 data.
{
  const { db: seed } = await import("../src/db.js?seed=1");
  seed.exec(`
    DROP TABLE telegram_notification_parts;
    DROP TABLE telegram_operator_messages;
    DROP TABLE telegram_notifications;
    DROP TABLE operator_message_attachments;
    DROP TABLE operator_messages;
    DROP TABLE operator_notifications;
    ALTER TABLE sam_reply_suggestions DROP COLUMN telegram_eligible_at;
    ALTER TABLE messages DROP COLUMN references_header;
  `);
  const threadId = seed
    .prepare(`INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at) VALUES (?, ?, ?, ?, ?)`)
    .run("info@studio.example.test", "customer@example.test", "hello", "Hello", "2026-09-15T10:00:00.000Z").lastInsertRowid;
  const messageId = seed
    .prepare(`INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id, in_reply_to, inbound_delivery_id) VALUES (?, 'inbound', 'customer@example.test', 'info@studio.example.test', 'Hello', 'hi', ' <folded@example.test>', '<earlier@example.test>', '6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f')`)
    .run(threadId).lastInsertRowid;
  seed.prepare(`INSERT INTO attachments (message_id, filename, content_type, size_bytes, content) VALUES (?, 'a.txt', 'text/plain', 1, ?)`).run(messageId, Buffer.from("a"));
  const taskId = seed
    .prepare(`INSERT INTO agent_tasks (message_id, thread_id, state, notification_state, notified_at) VALUES (?, ?, 'analyzed', 'sent', '2026-09-15 10:01:00')`)
    .run(messageId, threadId).lastInsertRowid;
  seed.prepare(`INSERT INTO agent_events (agent_task_id, event_type) VALUES (?, 'notification_sent')`).run(taskId);
  seed.prepare(`INSERT INTO sam_reply_suggestions (agent_task_id, message_id, thread_id, mailbox_address, status, body_text, generation_attempts) VALUES (?, ?, ?, 'info@studio.example.test', 'suggested', 'Hi!', 1)`).run(taskId, messageId, threadId);
  seed.prepare(`INSERT INTO inbound_alerts (alert_type, delivery_id, reason, dead_key, notification_state) VALUES ('inbound-dead-letter', '0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f', 'retries-exhausted', 'dead/0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f.eml', 'sent')`).run();
  seed.close();
}

const snapshot = (handle) => Object.fromEntries(EXISTING_TABLES.map((t) => [t, handle.prepare(`SELECT * FROM ${t} ORDER BY id`).all()]));
const schemaHash = (handle) =>
  createHash("sha256")
    .update(JSON.stringify(handle.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all()))
    .digest("hex");

// Read the pre-migration state with a raw connection: opening through
// src/db.js would already migrate.
const raw = new Database(process.env.DB_PATH, { readonly: true });
const before = snapshot(raw);
const tablesBefore = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name);
const messageColumnsBefore = raw.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
raw.close();
assert.ok(!tablesBefore.includes("operator_notifications") && !tablesBefore.includes("operator_messages"));
assert.ok(!messageColumnsBefore.includes("references_header"));

const { db } = await import("../src/db.js?migrate=1");

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

test("the new tables and column are created, and every existing row is untouched", () => {
  const after = snapshot(db);
  for (const table of EXISTING_TABLES) {
    const rows = after[table].map((row) => {
      if (table === "sam_reply_suggestions") {
        const { telegram_eligible_at: eligibility, ...rest } = row;
        assert.equal(eligibility, null, "historical suggestions are not made Telegram-eligible");
        return rest;
      }
      if (table !== "messages") return row;
      const { references_header: references, ...rest } = row;
      assert.equal(references, null, "no historical row is backfilled");
      return rest;
    });
    assert.deepEqual(rows, before[table], table);
  }
  for (const table of ["operator_notifications", "operator_messages", "operator_message_attachments", "telegram_notifications", "telegram_notification_parts", "telegram_operator_messages"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c, 0, `${table} starts empty: nothing is retroactively created`);
  }
  const column = db.prepare(`PRAGMA table_info(messages)`).all().find((c) => c.name === "references_header");
  assert.equal(column.notnull, 0);
  assert.equal(column.dflt_value, null);
});

test("restarting again changes nothing: the migration is idempotent", async () => {
  const hash = schemaHash(db);
  const rows = snapshot(db);
  const { db: again } = await import("../src/db.js?restart=1");
  assert.equal(schemaHash(again), hash);
  assert.deepEqual(snapshot(again), rows);
  again.close();
});

test("integrity and foreign keys are clean, including after exercising the new relationships", () => {
  const threadId = db.prepare(`SELECT id FROM threads`).get().id;
  const messageId = db.prepare(`SELECT id FROM messages`).get().id;
  const taskId = db.prepare(`SELECT id FROM agent_tasks`).get().id;
  const alertId = db.prepare(`SELECT id FROM inbound_alerts`).get().id;
  const notification = db.prepare(
    `INSERT INTO operator_notifications (kind, rfc_message_id, notify_to, subject, source_thread_id, source_message_id, agent_task_id, sent_at)
     VALUES ('sam-analysis', '<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>', 'notify@example.test', 's', ?, ?, ?, '2026-09-16T10:00:00.000Z')`,
  ).run(threadId, messageId, taskId).lastInsertRowid;
  db.prepare(
    `INSERT INTO operator_notifications (kind, rfc_message_id, notify_to, subject, inbound_alert_id)
     VALUES ('inbound-dead-letter', '<sam-notify-11111111-2222-4333-8444-666666666666@studio.example.test>', 'notify@example.test', 's', ?)`,
  ).run(alertId);
  const operatorMessage = db.prepare(
    `INSERT INTO operator_messages (classification, status, notification_id, correlation_header, source_thread_id, source_message_id, agent_task_id,
       mailbox_address, from_email, subject, body_text, identity_evidence, ack_state, received_at)
     VALUES ('operator-linked', 'received', ?, 'in-reply-to', ?, ?, ?, 'sam@studio.example.test', 'operator@example.test', 's', 'b', '{}', 'pending', '2026-09-16T10:05:00.000Z')`,
  ).run(notification, threadId, messageId, taskId).lastInsertRowid;
  db.prepare(`INSERT INTO operator_message_attachments (operator_message_id, filename, content_type, size_bytes, content) VALUES (?, 'x', 'text/plain', 1, ?)`).run(operatorMessage, Buffer.from("x"));

  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("the schema itself refuses malformed correlation rows", () => {
  const insertNotification = db.prepare(
    `INSERT INTO operator_notifications (kind, rfc_message_id, notify_to, subject, agent_task_id, inbound_alert_id, operator_message_id) VALUES (?, ?, 'n@example.test', 's', ?, ?, ?)`,
  );
  const constraint = (error) => /^SQLITE_CONSTRAINT/.test(error.code);
  assert.throws(() => insertNotification.run("sam-analysis", "<customer@example.test>", 1, null, null), constraint, "only our Message-ID format");
  assert.throws(() => insertNotification.run("reminder", "<sam-notify-a@studio.example.test>", 1, null, null), constraint, "unknown kind");
  assert.throws(() => insertNotification.run("inbound-dead-letter", "<sam-notify-b@studio.example.test>", null, null, null), constraint, "dead-letter needs its alert");
  assert.throws(() => insertNotification.run("operator-ack", "<sam-notify-c@studio.example.test>", null, null, null), constraint, "ack needs its message");
  assert.throws(
    () => insertNotification.run("sam-analysis", "<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>", 1, null, null),
    constraint,
    "one Message-ID, one notification",
  );
  assert.throws(
    () => insertNotification.run("sam-analysis", "<sam-notify-d@studio.example.test>", db.prepare(`SELECT id FROM agent_tasks`).get().id, null, null),
    constraint,
    "one notification per agent task",
  );

  const insertOperatorMessage = db.prepare(
    `INSERT INTO operator_messages (classification, status, notification_id, correlation_header, mailbox_address, from_email, subject, body_text, identity_evidence, ack_state, received_at, inbound_delivery_id)
     VALUES (?, ?, ?, ?, 'sam@studio.example.test', 'operator@example.test', 's', 'b', '{}', ?, '2026-09-16T10:00:00.000Z', ?)`,
  );
  const notificationId = db.prepare(`SELECT id FROM operator_notifications LIMIT 1`).get().id;
  assert.throws(() => insertOperatorMessage.run("operator-linked", "received", null, null, "pending", null), constraint, "linked needs a notification");
  assert.throws(() => insertOperatorMessage.run("operator-unlinked", "received", notificationId, "in-reply-to", "pending", null), constraint, "unlinked has none");
  assert.throws(() => insertOperatorMessage.run("notification-echo", "received", notificationId, "message-id", "pending", null), constraint, "an echo is ignored and never acknowledged");
  insertOperatorMessage.run("operator-unlinked", "received", null, null, "pending", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f");
  assert.throws(
    () => insertOperatorMessage.run("operator-unlinked", "received", null, null, "pending", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f"),
    constraint,
    "one operator message per Worker delivery",
  );
});
