// Phase 2C migration: messages.inbound_delivery_id, applied by src/db.js to a
// database shaped like production before this change. It must be additive
// (no row rewritten, no table rebuilt), idempotent across restarts, and keep
// SQLite integrity and foreign keys clean.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-delivery-id-migration-"));
const dbPath = join(dbDir, "test.sqlite3");

// Pre-Phase-2C shape of the tables this migration touches.
const seed = new Database(dbPath);
seed.pragma("journal_mode = WAL");
seed.exec(`
  CREATE TABLE threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    counterpart_email TEXT NOT NULL,
    subject_normalized TEXT NOT NULL,
    subject_display TEXT NOT NULL,
    last_message_at TEXT NOT NULL,
    unread INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    mailbox_address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES threads(id),
    direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
    from_email TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    message_id TEXT,
    in_reply_to TEXT,
    provider_reference TEXT,
    send_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    from_name TEXT,
    envelope_from TEXT
  );
  CREATE UNIQUE INDEX messages_inbound_message_id_idx
    ON messages (message_id)
    WHERE direction = 'inbound' AND message_id IS NOT NULL AND message_id != '';
  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const threadId = seed
  .prepare(`INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at) VALUES (?, ?, ?, ?, ?)`)
  .run("info@studio.example.test", "customer@example.com", "hello", "Hello", "2026-09-01T10:00:00.000Z").lastInsertRowid;
const insertMessage = seed.prepare(
  `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
);
const historicalInboundId = insertMessage.run(threadId, "inbound", "customer@example.com", "info@studio.example.test", "Hello", "hi", "<historical-1@example.com>", "2026-09-01T10:00:00.000Z").lastInsertRowid;
insertMessage.run(threadId, "outbound", "info@studio.example.test", "customer@example.com", "Re: Hello", "hi back", "brevo-provider-1", "2026-09-01T11:00:00.000Z");
seed.prepare(`INSERT INTO attachments (message_id, filename, content_type, size_bytes, content) VALUES (?, ?, ?, ?, ?)`).run(historicalInboundId, "a.txt", "text/plain", 1, Buffer.from("a"));
const messagesBefore = seed.prepare(`SELECT * FROM messages ORDER BY id`).all();
seed.close();

process.env.DB_PATH = dbPath;
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

// Importing db.js runs the migration against the seeded database.
const { db } = await import("../src/db.js");

const insertWithDeliveryId = db.prepare(
  `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, inbound_delivery_id) VALUES (?, ?, 'a@example.com', 'info@studio.example.test', 's', 'b', ?)`,
);

test("inbound_delivery_id is added as a nullable column; historical rows keep NULL and every existing value is untouched", () => {
  const column = db.prepare(`PRAGMA table_info(messages)`).all().find((c) => c.name === "inbound_delivery_id");
  assert.ok(column, "column must exist");
  assert.equal(column.notnull, 0);
  assert.equal(column.dflt_value, null);

  const after = db.prepare(`SELECT * FROM messages ORDER BY id`).all();
  assert.equal(after.length, messagesBefore.length);
  after.forEach((row, i) => {
    // references_header is a later additive column (Phase 3C.1), also NULL here.
    const { inbound_delivery_id: deliveryId, references_header: references, ...rest } = row;
    assert.equal(deliveryId, null);
    assert.equal(references, null);
    assert.deepEqual(rest, messagesBefore[i]);
  });
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM attachments`).get().c, 1);
});

test("the delivery id is unique when present, any number of NULLs coexist, and it cannot be set on an outbound row", () => {
  const index = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'messages_inbound_delivery_id_idx'`).get();
  assert.match(index.sql, /UNIQUE INDEX/);
  assert.match(index.sql, /WHERE inbound_delivery_id IS NOT NULL/);

  insertWithDeliveryId.run(threadId, "inbound", null);
  insertWithDeliveryId.run(threadId, "inbound", null);
  insertWithDeliveryId.run(threadId, "inbound", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f");
  assert.throws(
    () => insertWithDeliveryId.run(threadId, "inbound", "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f"),
    (error) => error.code === "SQLITE_CONSTRAINT_UNIQUE",
  );
  assert.throws(
    () => insertWithDeliveryId.run(threadId, "outbound", "0d9e2c8b-3b1a-4c55-8f3e-9a8b7c6d5e4f"),
    (error) => error.code === "SQLITE_CONSTRAINT_CHECK",
  );
});

test("Message-ID uniqueness is mailbox-scoped: the global index is replaced, and one Message-ID may exist once per mailbox", () => {
  const indexes = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'`).all();
  assert.ok(!indexes.some((i) => i.name === "messages_inbound_message_id_idx"), "the global Message-ID index is gone");
  const scoped = indexes.find((i) => i.name === "messages_inbound_mailbox_message_id_idx");
  assert.ok(scoped, "the mailbox-scoped index exists");
  assert.match(scoped.sql, /UNIQUE INDEX/);
  assert.match(scoped.sql, /ON messages \(to_email, message_id\)/);
  assert.match(scoped.sql, /WHERE direction = 'inbound' AND message_id IS NOT NULL AND message_id != ''/);

  const insert = db.prepare(
    `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id) VALUES (?, ?, 'a@example.com', ?, 's', 'b', ?)`,
  );
  insert.run(threadId, "inbound", "info@studio.example.test", "<to-both@example.com>");
  insert.run(threadId, "inbound", "sam@studio.example.test", "<to-both@example.com>");
  assert.throws(
    () => insert.run(threadId, "inbound", "info@studio.example.test", "<to-both@example.com>"),
    (error) => error.code === "SQLITE_CONSTRAINT_UNIQUE",
  );
  insert.run(threadId, "outbound", "info@studio.example.test", "<to-both@example.com>"); // outbound is outside the index

  // One email to both mailboxes also gives each mailbox its own thread with the
  // same counterpart and subject.
  const insertThread = db.prepare(
    `INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at) VALUES (?, ?, ?, ?, ?)`,
  );
  insertThread.run("info@studio.example.test", "both@example.com", "to both", "To both", "2026-09-15T10:00:00.000Z");
  insertThread.run("sam@studio.example.test", "both@example.com", "to both", "To both", "2026-09-15T10:00:00.000Z");

  // The restart test below now runs with these cross-mailbox pairs present, so
  // it also proves neither global unique index (Message-ID or thread) is
  // re-created on boot -- that would fail and stop the service from starting.
});

test("re-running the migration (a service restart) is a no-op", async () => {
  const columnsBefore = db.prepare(`PRAGMA table_info(messages)`).all();
  const countBefore = db.prepare(`SELECT COUNT(*) c FROM messages`).get().c;

  const { db: again } = await import("../src/db.js?restart=1");
  try {
    assert.deepEqual(again.prepare(`PRAGMA table_info(messages)`).all(), columnsBefore);
    assert.equal(again.prepare(`SELECT COUNT(*) c FROM messages`).get().c, countBefore);
  } finally {
    again.close();
  }
});

test("PRAGMA integrity_check is ok and foreign_key_check reports no violations after migration", () => {
  assert.equal(db.prepare(`PRAGMA integrity_check`).get().integrity_check, "ok");
  assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
