// Phase 2C closeout migration: the inbound_alerts table, applied by src/db.js
// to a database that already holds data from before this change. It must be
// additive (no existing row or table touched), idempotent across restarts, and
// keep SQLite integrity and foreign keys clean.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-inbound-alerts-migration-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

// Build the full current schema once, then remove the new table and add data,
// so the next start sees a database shaped like production before the closeout.
{
  const { db: seed } = await import("../src/db.js?seed=1");
  seed.exec(`DROP TABLE inbound_alerts`);
  const threadId = seed
    .prepare(`INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at) VALUES (?, ?, ?, ?, ?)`)
    .run("sam@studio.example.test", "customer@example.com", "hello", "Hello", "2026-09-15T10:00:00.000Z").lastInsertRowid;
  const insert = seed.prepare(
    `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id, inbound_delivery_id) VALUES (?, 'inbound', 'customer@example.com', ?, 'Hello', 'hi', '<both@example.com>', ?)`,
  );
  insert.run(threadId, "sam@studio.example.test", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f");
  insert.run(threadId, "info@studio.example.test", "0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f");
  seed.close();
}

const { db } = await import("../src/db.js?migrate=1");
const snapshot = (handle) =>
  Object.fromEntries(["threads", "messages", "attachments", "agent_tasks", "outbound_drafts"].map((t) => [t, handle.prepare(`SELECT * FROM ${t} ORDER BY id`).all()]));
const before = snapshot(db);

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

test("inbound_alerts is created alongside existing data, which is untouched", () => {
  const columns = db.prepare(`PRAGMA table_info(inbound_alerts)`).all().map((c) => c.name);
  assert.deepEqual(columns, [
    "id", "alert_type", "delivery_id", "mailbox", "received_at", "dead_lettered_at", "reason", "dead_key", "envelope_from",
    "notification_state", "notification_attempts", "last_attempt_at", "notified_at", "notification_error", "created_at", "updated_at",
  ]);
  assert.equal(before.messages.length, 2, "cross-mailbox rows with the same Message-ID survive a start");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM inbound_alerts`).get().c, 0);
  assert.deepEqual(db.prepare(`PRAGMA foreign_key_list(inbound_alerts)`).all(), []);
});

test("one row per (alert_type, delivery_id), and only known types and states are accepted", () => {
  const insert = db.prepare(`INSERT INTO inbound_alerts (alert_type, delivery_id, reason, dead_key, notification_state) VALUES (?, ?, 'retries-exhausted', 'dead/x.eml', ?)`);
  insert.run("inbound-dead-letter", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f", "pending");
  assert.throws(() => insert.run("inbound-dead-letter", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f", "pending"), (e) => e.code === "SQLITE_CONSTRAINT_UNIQUE");
  assert.throws(() => insert.run("customer-email", "0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f", "pending"), (e) => e.code === "SQLITE_CONSTRAINT_CHECK");
  assert.throws(() => insert.run("inbound-dead-letter", "0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f", "failed"), (e) => e.code === "SQLITE_CONSTRAINT_CHECK");
});

test("re-running the migration (a service restart) is a no-op", async () => {
  const schemaBefore = db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all();
  const alertsBefore = db.prepare(`SELECT * FROM inbound_alerts ORDER BY id`).all();

  const { db: again } = await import("../src/db.js?restart=1");
  try {
    assert.deepEqual(again.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all(), schemaBefore);
    assert.deepEqual(again.prepare(`SELECT * FROM inbound_alerts ORDER BY id`).all(), alertsBefore);
    assert.deepEqual(snapshot(again), before);
  } finally {
    again.close();
  }
});

test("PRAGMA integrity_check is ok and foreign_key_check reports no violations after migration", () => {
  assert.equal(db.prepare(`PRAGMA integrity_check`).get().integrity_check, "ok");
  assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
});
