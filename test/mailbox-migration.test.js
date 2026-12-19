// Exercises the mailbox_address backfill migration in src/db.js against a
// hand-seeded database shaped exactly like pre-migration production data:
// a `threads` table with no mailbox_address column, the old two-column
// unique index, and a mix of thread shapes (a normal info@ thread, a sam@
// thread, and a compose-only/all-outbound thread) -- verified against the
// live database before writing this (see the mailbox migration report).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-migration-"));
const dbPath = join(dbDir, "test.sqlite3");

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
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX threads_counterpart_subject_idx ON threads (counterpart_email, subject_normalized);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES threads(id),
    direction TEXT NOT NULL,
    from_email TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content BLOB NOT NULL
  );
`);

const insertThread = seed.prepare(
  `INSERT INTO threads (counterpart_email, subject_normalized, subject_display, last_message_at) VALUES (?, ?, ?, ?)`,
);
const insertMessage = seed.prepare(
  `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
);
const insertAttachment = seed.prepare(
  `INSERT INTO attachments (message_id, filename, content_type, size_bytes, content) VALUES (?, ?, ?, ?, ?)`,
);

// Thread A: a normal historical info@ thread.
const infoThreadId = insertThread.run("customer@example.com", "hello", "Hello", "2026-01-01T00:00:00.000Z").lastInsertRowid;
const infoMsgId = insertMessage.run(
  infoThreadId, "inbound", "customer@example.com", "info@studio.example.test", "Hello", "hi there", "seed-info-1@example.com", "2026-01-01T00:00:00.000Z",
).lastInsertRowid;
insertAttachment.run(infoMsgId, "notes.txt", "text/plain", 5, Buffer.from("hello"));

// Thread B: a recently-introduced sam@ thread.
const samThreadId = insertThread.run("robin@example.test", "test email", "Test Email", "2026-09-14T22:10:30.000Z").lastInsertRowid;
const samMsgId = insertMessage.run(
  samThreadId, "inbound", "robin@example.test", "sam@studio.example.test", "Test Email", "Hello Sam", "seed-sam-1@example.com", "2026-09-14T22:10:30.000Z",
).lastInsertRowid;

// Thread C: a compose-only thread (outbound only, no inbound message at all) -- must fall back to its own outbound from_email.
const composeOnlyThreadId = insertThread.run("partner@example.com", "partnership", "Partnership", "2026-02-01T00:00:00.000Z").lastInsertRowid;
const composeMsgId = insertMessage.run(
  composeOnlyThreadId, "outbound", "info@studio.example.test", "partner@example.com", "Partnership", "hi", null, "2026-02-01T00:00:00.000Z",
).lastInsertRowid;

const threadCountBefore = seed.prepare(`SELECT COUNT(*) c FROM threads`).get().c;
const messageCountBefore = seed.prepare(`SELECT COUNT(*) c FROM messages`).get().c;
const attachmentCountBefore = seed.prepare(`SELECT COUNT(*) c FROM attachments`).get().c;
seed.close();

process.env.DB_PATH = dbPath;
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";

// Importing db.js is what actually runs the migration (ensureColumn +
// backfillThreadMailboxAddress + index swap) against the seeded data above.
const { db } = await import("../src/db.js");

test("backfill assigns mailbox_address from the thread's own inbound to_email", () => {
  const info = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(infoThreadId);
  assert.equal(info.mailbox_address, "info@studio.example.test");

  const sam = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(samThreadId);
  assert.equal(sam.mailbox_address, "sam@studio.example.test");
});

test("a compose-only (all-outbound) thread backfills from its own outbound from_email", () => {
  const composeOnly = db.prepare(`SELECT mailbox_address FROM threads WHERE id = ?`).get(composeOnlyThreadId);
  assert.equal(composeOnly.mailbox_address, "info@studio.example.test");
});

test("migration preserves thread ids, message ids, attachment links, and row counts", () => {
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM threads`).get().c, threadCountBefore);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM messages`).get().c, messageCountBefore);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM attachments`).get().c, attachmentCountBefore);

  assert.ok(db.prepare(`SELECT id FROM threads WHERE id = ?`).get(infoThreadId));
  assert.ok(db.prepare(`SELECT id FROM messages WHERE id = ?`).get(infoMsgId));
  const attachment = db.prepare(`SELECT message_id, filename FROM attachments WHERE message_id = ?`).get(infoMsgId);
  assert.equal(attachment.message_id, infoMsgId);
  assert.equal(attachment.filename, "notes.txt");

  const message = db.prepare(`SELECT id, message_id FROM messages WHERE id = ?`).get(samMsgId);
  assert.equal(message.message_id, "seed-sam-1@example.com");
});

test("PRAGMA foreign_key_check reports no violations after migration", () => {
  const violations = db.prepare(`PRAGMA foreign_key_check`).all();
  assert.deepEqual(violations, []);
});

test("the old two-column unique index is replaced by a mailbox-scoped three-column unique index", () => {
  const indexNames = db
    .prepare(`SELECT name FROM sqlite_master WHERE tbl_name = 'threads' AND type = 'index'`)
    .all()
    .map((r) => r.name);
  assert.ok(!indexNames.includes("threads_counterpart_subject_idx"), "old index must be gone");
  assert.ok(indexNames.includes("threads_mailbox_counterpart_subject_idx"), "new index must exist");

  const insertRaw = db.prepare(
    `INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  // Same counterpart/subject under two different mailboxes is now allowed...
  insertRaw.run("sam@studio.example.test", "duplicate@example.com", "same subject", "Same Subject", "2026-03-01T00:00:00.000Z");
  insertRaw.run("info@studio.example.test", "duplicate@example.com", "same subject", "Same Subject", "2026-03-01T00:00:00.000Z");
  // ...but the exact same triple twice must still violate uniqueness.
  assert.throws(() =>
    insertRaw.run("sam@studio.example.test", "duplicate@example.com", "same subject", "Same Subject", "2026-03-01T00:00:00.000Z"),
  );
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
