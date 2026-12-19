import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis } from "./helpers.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-notify-off-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "false"; // explicitly off
process.env.MAIL_AGENT_NOTIFY_TO = "operator@example.com"; // valid address -- must not matter while disabled

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { sendNotificationForTask } = await import("../src/agent/notify.js");

test("MAIL_AGENT_NOTIFY_ENABLED=false: nothing is sent for an analyzed task, even with a valid address configured", async () => {
  const result = insertInboundMessage({
    from: "customer@example.com",
    to: "info@studio.example.test",
    subject: "Hi",
    text: "hello",
    messageId: "notify-off-1@example.com",
    occurredAt: new Date().toISOString(),
  });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());

  let sendCalls = 0;
  const outcome = await sendNotificationForTask(task.id, {
    send: async () => {
      sendCalls++;
      return { outcome: "sent", messageId: "x" };
    },
  });

  assert.equal(sendCalls, 0);
  assert.equal(outcome.skipped, true);
  const stored = db.prepare(`SELECT notification_state FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "pending");
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
