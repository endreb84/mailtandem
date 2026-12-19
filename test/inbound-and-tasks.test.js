import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-observe-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_MAX_ATTEMPTS = "3";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, recoverStuckTasks } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const { fakeSuggestion } = await import("./helpers.js");

function countRows(table) {
  return db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
}

// claimNextPendingTask() is a FIFO queue across the whole table, and several
// tests below insert a message without ever claiming its task (that's the
// point of those tests). Drain the queue before a test that needs to claim
// specifically *its own* task next, so an earlier test's leftover pending
// row can't be picked up instead.
function drainPendingTasks() {
  let task;
  while ((task = claimNextPendingTask())) {
    db.prepare(`UPDATE agent_tasks SET state = 'ignored' WHERE id = ?`).run(task.id);
  }
}

test("a new inbound message queues exactly one pending agent task when observe mode is on", () => {
  const result = insertInboundMessage({
    from: "sender1@example.com",
    to: "info@studio.example.test",
    subject: "Hello",
    text: "Hi there",
    messageId: "msg-100@example.com",
    occurredAt: new Date().toISOString(),
  });
  assert.equal(result.duplicate, false);

  const task = db.prepare(`SELECT * FROM agent_tasks WHERE message_id = ?`).get(result.messageId);
  assert.ok(task, "expected a task to be queued");
  assert.equal(task.state, "pending");
});

test("a retried delivery with the same Message-ID creates neither a duplicate message nor a duplicate task", () => {
  const before = { messages: countRows("messages"), tasks: countRows("agent_tasks") };

  const result = insertInboundMessage({
    from: "sender1@example.com",
    to: "info@studio.example.test",
    subject: "Hello",
    text: "Hi there (retried delivery, different bytes, same Message-ID)",
    messageId: "msg-100@example.com",
    occurredAt: new Date().toISOString(),
  });

  assert.equal(result.duplicate, true);
  assert.equal(countRows("messages"), before.messages, "no new message row");
  assert.equal(countRows("agent_tasks"), before.tasks, "no new agent task row");
});

test("mail with no Message-ID is never deduplicated (pre-existing behavior must keep working)", () => {
  const before = countRows("messages");
  insertInboundMessage({ from: "a@example.com", to: "info@studio.example.test", subject: "s", text: "1", occurredAt: new Date().toISOString() });
  insertInboundMessage({ from: "a@example.com", to: "info@studio.example.test", subject: "s", text: "2", occurredAt: new Date().toISOString() });
  assert.equal(countRows("messages"), before + 2);
});

test("processing a task with a valid analyzer stores the validated analysis and marks it analyzed", async () => {
  drainPendingTasks();
  const result = insertInboundMessage({
    from: "customer@example.com",
    to: "info@studio.example.test",
    subject: "Question",
    text: "Does Field Ledger support dark mode?",
    messageId: "msg-200@example.com",
    occurredAt: new Date().toISOString(),
  });

  const task = claimNextPendingTask();
  assert.ok(task);
  assert.equal(task.message_id, result.messageId);
  assert.equal(task.state, "processing");

  const fakeAnalysis = {
    category: "customer",
    urgency: "normal",
    sender_name: "",
    sender_organization: "",
    sender_description: "Not enough information to describe the sender.",
    intent_summary: "Asking about dark mode support.",
    message_summary: "Dark mode question.",
    relevance_score: 70,
    relevance_reason: "Direct product question.",
    model: "test-model",
    prompt_version: "phase1-v1",
  };
  await processTask(task, { analyze: async () => fakeAnalysis, suggest: async () => fakeSuggestion() });

  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.state, "analyzed");
  assert.equal(stored.category, "customer");
  assert.equal(stored.response_recommended, null);
  assert.equal(stored.proposed_reply, null);
  assert.ok(stored.analyzed_at);
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(task.id);
  assert.equal(suggestion.status, "suggested");
  assert.equal(suggestion.body_text, fakeSuggestion().bodyText);
});

test("a no-reply decision is stored separately from the completed analysis", async () => {
  drainPendingTasks();
  const result = insertInboundMessage({
    from: "spammer@example.com",
    to: "info@studio.example.test",
    subject: "SEO services",
    text: "We can rank you #1 on Google",
    messageId: "msg-250@example.com",
    occurredAt: new Date().toISOString(),
  });
  const task = claimNextPendingTask();
  assert.equal(task.message_id, result.messageId);

  await processTask(task, {
    analyze: async () => ({
      category: "spam",
      urgency: "low",
      sender_name: "",
      sender_organization: "",
      sender_description: "Not enough information to describe the sender.",
      intent_summary: "Generic SEO pitch.",
      message_summary: "Unsolicited SEO sales pitch.",
      relevance_score: 5,
      relevance_reason: "Low-value generic sales pitch, not worth a reply.",
      model: "test-model",
      prompt_version: "phase1-v1",
    }),
    suggest: async () => fakeSuggestion({ status: "no_reply", bodyText: null }),
  });

  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.state, "analyzed");
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(task.id);
  assert.equal(suggestion.status, "no_reply");
  assert.equal(suggestion.body_text, null);
});

test("a model failure marks the task failed/retry-pending without touching the stored mail (mailbox receipt is unaffected)", async () => {
  drainPendingTasks();
  const result = insertInboundMessage({
    from: "customer2@example.com",
    to: "info@studio.example.test",
    subject: "Q2",
    text: "hi",
    messageId: "msg-300@example.com",
    occurredAt: new Date().toISOString(),
  });
  const messageBefore = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.ok(messageBefore, "the mail itself must be stored regardless of what happens to analysis");

  const task = claimNextPendingTask();
  await processTask(task, {
    analyze: async () => {
      throw new Error("simulated OpenAI outage");
    },
  });

  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.ok(stored.state === "pending" || stored.state === "failed");
  assert.equal(stored.attempts, 1);
  assert.ok(stored.error_text);

  const messageAfter = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(result.messageId);
  assert.equal(messageAfter.body_text, messageBefore.body_text);
});

test("a task retries up to the configured cap, then is marked permanently failed", async () => {
  drainPendingTasks();
  const result = insertInboundMessage({
    from: "customer3@example.com",
    to: "info@studio.example.test",
    subject: "Q3",
    text: "hi",
    messageId: "msg-400@example.com",
    occurredAt: new Date().toISOString(),
  });

  for (let i = 0; i < 3; i++) {
    const task = claimNextPendingTask();
    assert.ok(task, `expected a claimable task on attempt ${i + 1}`);
    await processTask(task, {
      analyze: async () => {
        throw new Error("always fails");
      },
    });
  }

  const finalRow = db.prepare(`SELECT * FROM agent_tasks WHERE message_id = ?`).get(result.messageId);
  assert.equal(finalRow.state, "failed");
  assert.equal(finalRow.attempts, 3);
});

test("a task left in 'processing' by a crash is recovered back to pending on the next startup", () => {
  drainPendingTasks();
  const result = insertInboundMessage({
    from: "customer4@example.com",
    to: "info@studio.example.test",
    subject: "Q4",
    text: "hi",
    messageId: "msg-500@example.com",
    occurredAt: new Date().toISOString(),
  });

  const task = claimNextPendingTask(); // now "processing" -- simulate a crash before it finishes
  assert.equal(task.message_id, result.messageId);
  assert.equal(task.state, "processing");

  recoverStuckTasks();

  const recovered = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(recovered.state, "pending");
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
