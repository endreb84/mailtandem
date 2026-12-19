import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-approval-migration-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";
after(() => rmSync(dir, { recursive: true, force: true }));

const schemaRows = (handle) => handle.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).all();
const schemaHash = (handle) => createHash("sha256").update(JSON.stringify(schemaRows(handle))).digest("hex");
const HISTORICAL_TABLES = [
  "threads", "messages", "agent_tasks", "sam_reply_suggestions", "sam_reply_revisions",
  "outbound_drafts", "telegram_notifications", "telegram_notification_parts",
];

test("migrating the pre-approval schema twice preserves historical rows and creates no approvals", async () => {
  const old = new Database(process.env.DB_PATH);
  old.exec(readFileSync(new URL("./fixtures/pre-telegram-approval.sql", import.meta.url), "utf8"));

  const thread = old.prepare(`INSERT INTO threads (mailbox_address,counterpart_email,subject_normalized,subject_display,last_message_at) VALUES ('info@studio.example.test','old@example.test','old','Old','2026-09-17T00:00:00Z')`).run().lastInsertRowid;
  const message = old.prepare(`INSERT INTO messages (thread_id,direction,from_email,to_email,subject,body_text,message_id) VALUES (?,'inbound','old@example.test','info@studio.example.test','Old','Body','<old@example.test>')`).run(thread).lastInsertRowid;
  const task = old.prepare(`INSERT INTO agent_tasks (message_id,thread_id,state) VALUES (?,?,'analyzed')`).run(message, thread).lastInsertRowid;
  const body = "Historic reply — approved long ago.";
  const suggestion = old.prepare(`INSERT INTO sam_reply_suggestions (agent_task_id,message_id,thread_id,mailbox_address,status,body_text,generation_attempts,telegram_eligible_at) VALUES (?,?,?,'info@studio.example.test','suggested',?,1,'2026-09-17T00:01:00Z')`).run(task, message, thread, body).lastInsertRowid;
  const hash = createHash("sha256").update(body, "utf8").digest("hex");
  const revision = old.prepare(`INSERT INTO sam_reply_revisions (suggestion_id,version,source_type,body_text,content_hash) VALUES (?,1,'initial',?,?)`).run(suggestion, body, hash).lastInsertRowid;
  const notification = old.prepare(`INSERT INTO telegram_notifications (kind,chat_id,telegram_message_id,source_thread_id,source_message_id,agent_task_id,suggestion_id,revision_id,status,rendered_text,rendered_sha256,sent_at) VALUES ('sam-analysis','1','10',?,?,?,?,?,'sent','text','h','2026-09-17T00:02:00Z')`).run(thread, message, task, suggestion, revision).lastInsertRowid;
  old.prepare(`INSERT INTO telegram_notification_parts (notification_id,part_index,chat_id,telegram_message_id,text,text_sha256,sent_at) VALUES (?,0,'1','10','text','h','2026-09-17T00:02:00Z')`).run(notification);
  old.prepare(`INSERT INTO outbound_drafts (kind,thread_id,from_email,to_email,subject,body_text,content_hash,status,approved_by,approved_at,approved_content_hash,sent_at) VALUES ('reply',?,'info@studio.example.test','old@example.test','Re: Old','Sent before','c','sent','operator','2026-09-17','c','2026-09-17')`).run(thread);

  const columnsBefore = Object.fromEntries(HISTORICAL_TABLES.map((table) => [table, old.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name)]));
  const rowsBefore = Object.fromEntries(HISTORICAL_TABLES.map((table) => [table, old.prepare(`SELECT ${columnsBefore[table].join(",")} FROM ${table} ORDER BY rowid`).all()]));
  const baselineHash = schemaHash(old);
  old.close();

  const { db: first } = await import("../src/db.js?approval-migration-1");
  const firstHash = schemaHash(first);
  first.close();
  const { db: second } = await import("../src/db.js?approval-migration-2");
  const secondHash = schemaHash(second);
  second.close();

  assert.notEqual(firstHash, baselineHash);
  assert.equal(secondHash, firstHash, "a second run changes nothing");

  const check = new Database(process.env.DB_PATH, { readonly: true });
  try {
    for (const table of HISTORICAL_TABLES) {
      assert.deepEqual(check.prepare(`SELECT ${columnsBefore[table].join(",")} FROM ${table} ORDER BY rowid`).all(), rowsBefore[table], `${table} rows are unchanged`);
    }
    for (const table of ["telegram_revision_controls", "telegram_send_confirmations", "telegram_callback_queries", "telegram_send_actions"]) {
      assert.equal(check.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c, 0, `${table} starts empty (no backfill)`);
    }
    const draft = check.prepare(`SELECT approval_channel, source_revision_id, source_revision_hash FROM outbound_drafts`).get();
    assert.deepEqual({ ...draft }, { approval_channel: null, source_revision_id: null, source_revision_hash: null });
    assert.equal(check.prepare(`SELECT reply_markup FROM telegram_notification_parts`).get().reply_markup, null);
    assert.equal(check.prepare(`SELECT notification_suppressed_at FROM agent_tasks`).get().notification_suppressed_at, null);
    assert.equal(check.prepare(`SELECT body_text FROM sam_reply_revisions`).get().body_text, body, "historic revision text is not normalized");
    assert.equal(check.prepare(`PRAGMA integrity_check`).get().integrity_check, "ok");
    assert.deepEqual(check.prepare(`PRAGMA foreign_key_check`).all(), []);
  } finally {
    check.close();
  }
});
