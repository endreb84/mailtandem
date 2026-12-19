import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis } from "./helpers.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-notify-noaddr-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true"; // explicitly on
// MAIL_AGENT_NOTIFY_TO intentionally left unset

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { sendNotificationForTask } = await import("../src/agent/notify.js");

test("MAIL_AGENT_NOTIFY_TO missing: nothing is sent even with notifications enabled", async () => {
  const result = insertInboundMessage({
    from: "customer@example.com",
    to: "info@studio.example.test",
    subject: "Hi",
    text: "hello",
    messageId: "notify-noaddr-1@example.com",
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
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
