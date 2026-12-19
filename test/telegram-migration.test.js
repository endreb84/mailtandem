import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-telegram-migration-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const existingTables = ["threads", "messages", "attachments", "sessions", "agent_tasks", "agent_events", "sam_reply_suggestions", "outbound_drafts", "outbound_draft_attachments", "inbound_alerts", "operator_notifications", "operator_messages", "operator_message_attachments"];

{
  const { db: seed } = await import("../src/db.js?telegram-seed");
  seed.exec(`
    DROP TABLE telegram_notification_parts;
    DROP TABLE telegram_operator_messages;
    DROP TABLE telegram_notifications;
    ALTER TABLE sam_reply_suggestions DROP COLUMN telegram_eligible_at;
  `);
  const thread = seed.prepare(`INSERT INTO threads (mailbox_address,counterpart_email,subject_normalized,subject_display,last_message_at) VALUES ('info@studio.example.test','customer@example.test','x','X','2026-09-16T00:00:00Z')`).run().lastInsertRowid;
  const message = seed.prepare(`INSERT INTO messages (thread_id,direction,from_email,to_email,subject,body_text) VALUES (?,'inbound','customer@example.test','info@studio.example.test','X','Body')`).run(thread).lastInsertRowid;
  const task = seed.prepare(`INSERT INTO agent_tasks (message_id,thread_id,state) VALUES (?,?,'analyzed')`).run(message, thread).lastInsertRowid;
  seed.prepare(`INSERT INTO sam_reply_suggestions (agent_task_id,message_id,thread_id,mailbox_address,status,body_text,generation_attempts) VALUES (?,?,?,'info@studio.example.test','suggested','Reply',1)`).run(task, message, thread);
  seed.close();
}

const snapshot = (handle) => Object.fromEntries(existingTables.map((table) => [table, handle.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const schemaHash = (handle) => createHash("sha256").update(JSON.stringify(handle.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name`).all())).digest("hex");
const raw = new Database(process.env.DB_PATH, { readonly: true });
const before = snapshot(raw);
raw.close();

const { db } = await import("../src/db.js?telegram-migrate");
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test("Telegram schema migration is additive and does not backfill historical suggestions or notifications", () => {
  const afterRows = snapshot(db);
  for (const table of existingTables) {
    if (table === "sam_reply_suggestions") {
      const stripped = afterRows[table].map(({ telegram_eligible_at, ...row }) => {
        assert.equal(telegram_eligible_at, null);
        return row;
      });
      assert.deepEqual(stripped, before[table]);
    } else assert.deepEqual(afterRows[table], before[table], table);
  }
  for (const table of ["telegram_notifications", "telegram_notification_parts", "telegram_operator_messages"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c, 0);
  }
});

test("Telegram migration is idempotent and SQLite integrity/FKs remain clean", async () => {
  const hash = schemaHash(db);
  const { db: again } = await import("../src/db.js?telegram-restart");
  assert.equal(schemaHash(again), hash);
  assert.equal(again.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(again.pragma("foreign_key_check"), []);
  again.close();
});

test("schema enforces logical notification/update/part uniqueness", () => {
  const task = db.prepare(`SELECT id FROM agent_tasks`).get().id;
  const suggestion = db.prepare(`SELECT id FROM sam_reply_suggestions`).get().id;
  const thread = db.prepare(`SELECT id FROM threads`).get().id;
  const message = db.prepare(`SELECT id FROM messages`).get().id;
  const notification = db.prepare(`INSERT INTO telegram_notifications (kind,chat_id,source_thread_id,source_message_id,agent_task_id,suggestion_id,rendered_text,rendered_sha256) VALUES ('sam-analysis','1',?,?,?,?, 'x','h')`).run(thread, message, task, suggestion).lastInsertRowid;
  assert.throws(() => db.prepare(`INSERT INTO telegram_notifications (kind,chat_id,agent_task_id) VALUES ('sam-analysis','1',?)`).run(task), /UNIQUE/);
  db.prepare(`INSERT INTO telegram_notification_parts (notification_id,part_index,chat_id,text,text_sha256,telegram_message_id) VALUES (?,0,'1','x','h','10')`).run(notification);
  assert.throws(() => db.prepare(`INSERT INTO telegram_notification_parts (notification_id,part_index,chat_id,text,text_sha256) VALUES (?,0,'1','x','h')`).run(notification), /UNIQUE/);
  db.prepare(`INSERT INTO telegram_operator_messages (update_id,classification,status,received_at,ack_state) VALUES ('1','non-operator','ignored','2026-09-16T00:00:00Z','not-applicable')`).run();
  assert.throws(() => db.prepare(`INSERT INTO telegram_operator_messages (update_id,classification,status,received_at,ack_state) VALUES ('1','non-operator','ignored','2026-09-16T00:00:00Z','not-applicable')`).run(), /UNIQUE/);
});
