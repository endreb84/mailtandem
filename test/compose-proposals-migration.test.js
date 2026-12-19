// D-026: a database created by D-025 has sam_compose_proposals with a column
// CHECK that only allows Sam's mailbox. Startup rebuilds that one table once
// (SQLite's documented procedure) so a follow-up from info@ fits. This builds a
// real D-025-shaped database with linked rows, then imports the application's
// db.js on it exactly as a restart would.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "mailtandem-compose-migration-"));
const file = join(dir, "test.sqlite3");
const dbModule = pathToFileURL(join(import.meta.dirname, "..", "src", "db.js")).href;
const env = { ...process.env, DB_PATH: file, MANAGED_ADDRESSES: "info@studio.example.test,sam@studio.example.test" };
const openApp = () => execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(dbModule)});`], { env });

const D025_TABLE = `
CREATE TABLE sam_compose_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_request_id INTEGER UNIQUE REFERENCES sam_chat_requests(id) ON DELETE SET NULL,
  mailbox_address TEXT NOT NULL CHECK (mailbox_address = 'sam@studio.example.test'),
  recipient_email TEXT NOT NULL CHECK (length(recipient_email) BETWEEN 3 AND 320),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`;
const HASH = "a".repeat(64);

// 1. The full current schema, then sam_compose_proposals put back into its
//    D-025 shape with a proposal, two versions and a control pointing at it.
openApp();
{
  const raw = new Database(file);
  raw.pragma("foreign_keys = OFF");
  raw.exec(`DROP TABLE sam_compose_proposals; ${D025_TABLE}`);
  raw.pragma("foreign_keys = ON");
  raw.exec(`
    INSERT INTO sam_compose_proposals (id, mailbox_address, recipient_email, created_at)
      VALUES (1, 'sam@studio.example.test', 'alex@agency.test', '2026-09-25 05:09:19');
    INSERT INTO sam_compose_proposals (id, mailbox_address, recipient_email) VALUES (3, 'sam@studio.example.test', 'gone@agency.test');
    DELETE FROM sam_compose_proposals WHERE id = 3;
    INSERT INTO sam_compose_revisions (compose_id, version, parent_revision_id, source_type, subject, body_text, content_hash)
      VALUES (1, 1, NULL, 'initial', 'Hello', 'Hi,\n\nv1', '${HASH}');
    INSERT INTO sam_compose_revisions (compose_id, version, parent_revision_id, source_type, subject, body_text, content_hash)
      VALUES (1, 2, 1, 'operator_revision', 'Hello', 'Hi,\n\nv2', '${HASH}');
    INSERT INTO telegram_revision_controls
      (token, chat_id, compose_id, compose_revision_id, revision_version, revision_hash, mailbox_address, recipient_email, subject)
      VALUES ('${"t".repeat(32)}', '1', 1, 2, 2, '${HASH}', 'sam@studio.example.test', 'alex@agency.test', 'Hello');
  `);
  assert.throws(
    () => raw.prepare(`INSERT INTO sam_compose_proposals (mailbox_address, recipient_email) VALUES ('info@studio.example.test', 'x@y.test')`).run(),
    /CHECK constraint failed/,
    "the D-025 shape refuses any other mailbox",
  );
  raw.close();
}

// 2. Startup, exactly as a service restart after the D-026 deploy.
process.env.DB_PATH = file;
process.env.MANAGED_ADDRESSES = env.MANAGED_ADDRESSES;
const { db } = await import("../src/db.js");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the rebuild keeps every existing proposal, version and link, as kind 'new'", () => {
  const columns = db.prepare(`PRAGMA table_info(sam_compose_proposals)`).all().map((c) => c.name);
  assert.deepEqual(columns, [
    "id", "chat_request_id", "mailbox_address", "recipient_email", "created_at",
    "kind", "thread_id", "anchor_message_id", "in_reply_to",
  ]);
  assert.deepEqual(db.prepare(`SELECT * FROM sam_compose_proposals`).all(), [{
    id: 1,
    chat_request_id: null,
    mailbox_address: "sam@studio.example.test",
    recipient_email: "alex@agency.test",
    created_at: "2026-09-25 05:09:19",
    kind: "new",
    thread_id: null,
    anchor_message_id: null,
    in_reply_to: null,
  }]);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_compose_revisions WHERE compose_id = 1`).get().c, 2);
  assert.equal(db.prepare(`SELECT compose_id FROM telegram_revision_controls`).get().compose_id, 1);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "foreign keys are back on after the rebuild");
  assert.ok(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sam_compose_proposals_thread_idx'`).get());
  assert.ok(!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sam_compose_proposals_d026'`).get());
});

test("after the rebuild ids are not reused, a follow-up fits, and the old rules still hold", () => {
  const thread = db.prepare(
    `INSERT INTO threads (counterpart_email, subject_normalized, subject_display, last_message_at, mailbox_address)
     VALUES ('support@catalog-harbor.test', 'publisher message', 'Publisher Message', '2026-09-12T05:51:48Z', 'info@studio.example.test')`,
  ).run().lastInsertRowid;
  const message = db.prepare(
    `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text)
     VALUES (?, 'outbound', 'info@studio.example.test', 'support@catalog-harbor.test', 'Re: Publisher Message', 'Done.')`,
  ).run(thread).lastInsertRowid;
  const followUp = db.prepare(
    `INSERT INTO sam_compose_proposals (kind, mailbox_address, recipient_email, thread_id, anchor_message_id)
     VALUES ('follow_up', 'info@studio.example.test', 'support@catalog-harbor.test', ?, ?)`,
  ).run(thread, message).lastInsertRowid;
  assert.equal(followUp, 4, "the sequence continues after the deleted proposal 3");

  const insertNew = (mailbox, extra = "") => db.prepare(
    `INSERT INTO sam_compose_proposals (mailbox_address, recipient_email${extra ? ", thread_id, anchor_message_id" : ""})
     VALUES (?, 'x@y.test'${extra})`,
  ).run(mailbox);
  assert.ok(insertNew("info@studio.example.test").lastInsertRowid > followUp, "storage accepts installation-specific addresses");
  assert.throws(() => insertNew("sam@studio.example.test", `, ${thread}, ${message}`), /CHECK constraint failed/, "a new email has no conversation");
  assert.throws(
    () => db.prepare(`INSERT INTO sam_compose_proposals (kind, mailbox_address, recipient_email) VALUES ('follow_up', 'info@studio.example.test', 'x@y.test')`).run(),
    /CHECK constraint failed/,
    "a follow-up always has a conversation",
  );
  assert.throws(() => db.prepare(`UPDATE sam_compose_revisions SET body_text = 'x' WHERE compose_id = 1`).run(), /immutable/);

  // Deleting a proposal still cascades through the renamed table.
  db.prepare(`DELETE FROM sam_compose_proposals WHERE id = 1`).run();
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_compose_revisions WHERE compose_id = 1`).get().c, 0);
  assert.equal(db.prepare(`SELECT compose_id FROM telegram_revision_controls`).get().compose_id, null);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("a second start leaves the rebuilt table alone", () => {
  const before = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'sam_compose_proposals'`).get().sql;
  const rows = db.prepare(`SELECT * FROM sam_compose_proposals ORDER BY id`).all();
  openApp();
  assert.equal(db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'sam_compose_proposals'`).get().sql, before);
  assert.deepEqual(db.prepare(`SELECT * FROM sam_compose_proposals ORDER BY id`).all(), rows);
});
