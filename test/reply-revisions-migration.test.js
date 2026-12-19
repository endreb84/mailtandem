import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-revision-migration-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const preservedTables = [
  "threads", "messages", "attachments", "sessions", "agent_tasks", "agent_events",
  "sam_reply_suggestions", "outbound_drafts", "outbound_draft_attachments",
  "operator_notifications", "operator_messages", "operator_message_attachments",
  "telegram_notifications", "telegram_notification_parts", "telegram_operator_messages",
];

{
  const { db: seed } = await import("../src/db.js?revision-seed");
  seed.exec(`
    DROP INDEX IF EXISTS telegram_notifications_revision_idx;
    DROP INDEX IF EXISTS telegram_notifications_revision_request_idx;
    ALTER TABLE telegram_notifications DROP COLUMN revision_request_id;
    ALTER TABLE telegram_notifications DROP COLUMN revision_id;
    ALTER TABLE telegram_operator_messages DROP COLUMN revision_outcome;
    ALTER TABLE telegram_operator_messages DROP COLUMN revision_id;
    DROP TRIGGER IF EXISTS sam_reply_revisions_immutable;
    DROP TABLE sam_reply_revision_requests;
    DROP TABLE sam_reply_revisions;
  `);
  const thread = seed.prepare(
    `INSERT INTO threads (mailbox_address,counterpart_email,subject_normalized,subject_display,last_message_at)
     VALUES ('info@studio.example.test','historical@example.test','old','Old','2026-09-17T00:00:00Z')`,
  ).run().lastInsertRowid;
  const message = seed.prepare(
    `INSERT INTO messages (thread_id,direction,from_email,to_email,subject,body_text)
     VALUES (?,'inbound','historical@example.test','info@studio.example.test','Old','Historical body')`,
  ).run(thread).lastInsertRowid;
  const task = seed.prepare(
    `INSERT INTO agent_tasks (message_id,thread_id,state) VALUES (?,?,'analyzed')`,
  ).run(message, thread).lastInsertRowid;
  seed.prepare(
    `INSERT INTO sam_reply_suggestions
       (agent_task_id,message_id,thread_id,mailbox_address,status,body_text,generation_attempts,telegram_eligible_at)
     VALUES (?,?,?,'info@studio.example.test','suggested','Historical proposal',1,'2026-09-17T00:01:00Z')`,
  ).run(task, message, thread);
  seed.close();
}

const snapshot = (handle) => Object.fromEntries(
  preservedTables.map((table) => [table, handle.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
);
const schemaHash = (handle) => createHash("sha256")
  .update(JSON.stringify(handle.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name`).all()))
  .digest("hex");

const beforeDb = new Database(process.env.DB_PATH, { readonly: true });
const before = snapshot(beforeDb);
beforeDb.close();

const { db } = await import("../src/db.js?revision-migrate");

test("Phase 3C.2B migration is additive and does not backfill or notify historical suggestions", () => {
  const afterRows = snapshot(db);
  for (const table of preservedTables) {
    if (table === "telegram_notifications") {
      assert.deepEqual(afterRows[table].map(({ revision_id, revision_request_id, ...row }) => row), before[table]);
    } else if (table === "telegram_operator_messages") {
      assert.deepEqual(afterRows[table].map(({ revision_id, revision_outcome, ...row }) => row), before[table]);
    } else {
      assert.deepEqual(afterRows[table], before[table], table);
    }
  }
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_reply_revisions`).get().c, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_reply_revision_requests`).get().c, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM telegram_notifications`).get().c, 0);
});

test("Phase 3C.2B migration is idempotent with clean integrity and foreign keys", async () => {
  const hash = schemaHash(db);
  const { db: again } = await import("../src/db.js?revision-restart");
  assert.equal(schemaHash(again), hash);
  assert.equal(again.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(again.pragma("foreign_key_check"), []);
  again.close();
});

test("revision constraints enforce one version, one request per Telegram message, and one active request", () => {
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions`).get();
  const v1 = db.prepare(
    `INSERT INTO sam_reply_revisions
       (suggestion_id,version,source_type,body_text,content_hash)
     VALUES (?,1,'initial','Historical proposal',?)`,
  ).run(suggestion.id, createHash("sha256").update("Historical proposal").digest("hex")).lastInsertRowid;
  assert.throws(() => db.prepare(
    `INSERT INTO sam_reply_revisions (suggestion_id,version,source_type,body_text,content_hash)
     VALUES (?,1,'initial','Other',?)`,
  ).run(suggestion.id, "0".repeat(64)), /UNIQUE/);
  const operator1 = db.prepare(
    `INSERT INTO telegram_operator_messages
       (update_id,classification,status,text,received_at,ack_state,suggestion_id,revision_id)
     VALUES ('m1','linked','received','one','2026-09-17T00:02:00Z','pending',?,?)`,
  ).run(suggestion.id, v1).lastInsertRowid;
  const operator2 = db.prepare(
    `INSERT INTO telegram_operator_messages
       (update_id,classification,status,text,received_at,ack_state,suggestion_id,revision_id)
     VALUES ('m2','linked','received','two','2026-09-17T00:03:00Z','pending',?,?)`,
  ).run(suggestion.id, v1).lastInsertRowid;
  db.prepare(
    `INSERT INTO sam_reply_revision_requests
       (telegram_operator_message_id,suggestion_id,parent_revision_id,instruction_text)
     VALUES (?,?,?,'one')`,
  ).run(operator1, suggestion.id, v1);
  assert.throws(() => db.prepare(
    `INSERT INTO sam_reply_revision_requests
       (telegram_operator_message_id,suggestion_id,parent_revision_id,instruction_text)
     VALUES (?,?,?,'two')`,
  ).run(operator2, suggestion.id, v1), /UNIQUE/);
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
