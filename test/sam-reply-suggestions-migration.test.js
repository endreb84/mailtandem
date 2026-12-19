import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-phase3a-migration-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

let historicalTaskId;
{
  const { db: seed } = await import("../src/db.js?phase3a-seed=1");
  seed.exec(`DROP TABLE sam_reply_suggestions`);
  const threadId = seed.prepare(
    `INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at)
     VALUES ('info@studio.example.test', 'customer@example.com', 'question', 'Question', '2026-09-15T12:00:00.000Z')`,
  ).run().lastInsertRowid;
  const messageId = seed.prepare(
    `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text)
     VALUES (?, 'inbound', 'customer@example.com', 'info@studio.example.test', 'Question', 'Historical mail')`,
  ).run(threadId).lastInsertRowid;
  historicalTaskId = seed.prepare(
    `INSERT INTO agent_tasks (message_id, thread_id, state, category, message_summary, proposed_reply)
     VALUES (?, ?, 'analyzed', 'customer', 'Historical analysis', 'Historical legacy draft')`,
  ).run(messageId, threadId).lastInsertRowid;
  seed.close();
}

const { db } = await import("../src/db.js?phase3a-migrate=1");
const before = {
  threads: db.prepare(`SELECT * FROM threads ORDER BY id`).all(),
  messages: db.prepare(`SELECT * FROM messages ORDER BY id`).all(),
  tasks: db.prepare(`SELECT * FROM agent_tasks ORDER BY id`).all(),
};

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

test("Phase 3A migration is additive and does not backfill historical analyzed tasks", () => {
  const columns = db.prepare(`PRAGMA table_info(sam_reply_suggestions)`).all().map((column) => column.name);
  assert.deepEqual(columns, [
    "id", "agent_task_id", "message_id", "thread_id", "mailbox_address", "status", "body_text",
    "provider", "model", "prompt_version", "generation_attempts", "error_text",
    "generation_started_at", "generated_at", "created_at", "updated_at", "telegram_eligible_at",
    // Phase 4A (D-023): draft-on-request bookkeeping.
    "original_status", "original_error_text", "requested_by_telegram_message_id", "requested_at",
  ]);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_reply_suggestions`).get().c, 0);
  assert.equal(db.prepare(`SELECT proposed_reply FROM agent_tasks WHERE id = ?`).get(historicalTaskId).proposed_reply, "Historical legacy draft");
});

test("schema enforces one suggestion per task and terminal body/state consistency", () => {
  const task = db.prepare(
    `SELECT t.id task_id, t.message_id, t.thread_id, th.mailbox_address
     FROM agent_tasks t JOIN threads th ON th.id = t.thread_id WHERE t.id = ?`,
  ).get(historicalTaskId);
  const insert = db.prepare(
    `INSERT INTO sam_reply_suggestions
       (agent_task_id, message_id, thread_id, mailbox_address, status, body_text, generation_attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(task.task_id, task.message_id, task.thread_id, task.mailbox_address, "suggested", "Hello", 1);
  assert.throws(
    () => insert.run(task.task_id, task.message_id, task.thread_id, task.mailbox_address, "no_reply", null, 1),
    (error) => error.code === "SQLITE_CONSTRAINT_UNIQUE",
  );
  db.prepare(`DELETE FROM sam_reply_suggestions WHERE agent_task_id = ?`).run(task.task_id);
  assert.throws(
    () => insert.run(task.task_id, task.message_id, task.thread_id, task.mailbox_address, "no_reply", "filler", 1),
    (error) => error.code === "SQLITE_CONSTRAINT_CHECK",
  );
  assert.throws(
    () => insert.run(task.task_id, task.message_id, task.thread_id, task.mailbox_address, "suggested", "", 1),
    (error) => error.code === "SQLITE_CONSTRAINT_CHECK",
  );
});

test("re-running the Phase 3A migration is an idempotent no-op", async () => {
  const schemaBefore = db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all();
  const { db: again } = await import("../src/db.js?phase3a-restart=1");
  try {
    assert.deepEqual(again.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all(), schemaBefore);
    assert.deepEqual(again.prepare(`SELECT * FROM threads ORDER BY id`).all(), before.threads);
    assert.deepEqual(again.prepare(`SELECT * FROM messages ORDER BY id`).all(), before.messages);
    assert.deepEqual(again.prepare(`SELECT * FROM agent_tasks ORDER BY id`).all(), before.tasks);
  } finally {
    again.close();
  }
});

test("Phase 3A migration leaves SQLite integrity and foreign keys clean", () => {
  assert.equal(db.prepare(`PRAGMA integrity_check`).get().integrity_check, "ok");
  assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
});
