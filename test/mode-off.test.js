import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-off-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "off";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");

test("MAIL_AGENT_MODE=off stores the inbound message but queues no agent task", () => {
  const result = insertInboundMessage({
    from: "sender@example.com",
    to: "info@studio.example.test",
    subject: "Hi",
    text: "hello",
    messageId: "msg-off-1@example.com",
    occurredAt: new Date().toISOString(),
  });
  assert.equal(result.duplicate, false);

  const message = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.ok(message, "the mail itself must still be stored");

  const task = db.prepare(`SELECT * FROM agent_tasks WHERE message_id = ?`).get(result.messageId);
  assert.equal(task, undefined, "no agent task should be queued while the agent is off");
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
