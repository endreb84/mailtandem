import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-phase3a-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const {
  buildReplyMessages,
  generateReplySuggestion,
  getReplySuggestionForTask,
  processPendingReplySuggestion,
  validateReplyDecision,
} = await import("../src/agent/reply-suggestions.js");

let seq = 0;
function insertOne(overrides = {}) {
  seq += 1;
  return insertInboundMessage({
    from: `sender-${seq}@example.com`,
    to: "info@studio.example.test",
    subject: `Phase 3A ${seq}`,
    text: "Could you tell me more?",
    messageId: `phase3a-${seq}@example.com`,
    occurredAt: `2026-09-15T12:${String(seq).padStart(2, "0")}:00.000Z`,
    ...overrides,
  });
}

function drainPendingAnalysis() {
  let task;
  while ((task = claimNextPendingTask())) {
    db.prepare(`UPDATE agent_tasks SET state = 'ignored' WHERE id = ?`).run(task.id);
  }
}

async function analyzeNext(suggest) {
  const task = claimNextPendingTask();
  assert.ok(task);
  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest,
    notify: async () => ({ sent: false, skipped: true }),
  });
  return task;
}

test("successful analysis produces one dedicated persisted suggested reply and no outbound draft", async () => {
  drainPendingAnalysis();
  const inbound = insertOne({ to: "info@studio.example.test" });
  const outboundBefore = db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c;
  const task = await analyzeNext(async () => fakeSuggestion({ bodyText: "Thanks for reaching out. What would you like to know?" }));

  const analysis = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  const suggestion = getReplySuggestionForTask(task.id);
  assert.equal(analysis.state, "analyzed");
  assert.equal(analysis.proposed_reply, null, "new reply text must not be stored on the analysis row");
  assert.equal(suggestion.status, "suggested");
  assert.equal(suggestion.body_text, "Thanks for reaching out. What would you like to know?");
  assert.equal(suggestion.message_id, inbound.messageId);
  assert.equal(suggestion.thread_id, inbound.threadId);
  assert.equal(suggestion.mailbox_address, "info@studio.example.test");
  assert.equal(suggestion.provider, "openai");
  assert.equal(suggestion.model, "test-model");
  assert.equal(suggestion.prompt_version, "phase3b-reply-v1");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, outboundBefore);
});

test("no_reply is an explicit persisted outcome with no filler body", async () => {
  drainPendingAnalysis();
  insertOne({ text: "Automated receipt: payment received." });
  const task = await analyzeNext(async () => fakeSuggestion({ status: "no_reply", bodyText: null }));
  const suggestion = getReplySuggestionForTask(task.id);
  assert.equal(suggestion.status, "no_reply");
  assert.equal(suggestion.body_text, null);
});

test("malformed structured model output becomes failed while analysis and inbound mail remain valid", async () => {
  drainPendingAnalysis();
  const inbound = insertOne();
  const task = await analyzeNext((context) => generateReplySuggestion(context, {
    chat: async () => ({ replyNeeded: "yes", replyText: "This must not be guessed." }),
  }));
  const suggestion = getReplySuggestionForTask(task.id);
  assert.equal(suggestion.status, "failed");
  assert.equal(suggestion.body_text, null);
  assert.match(suggestion.error_text, /replyNeeded must be a boolean/);
  assert.equal(db.prepare(`SELECT state FROM agent_tasks WHERE id = ?`).get(task.id).state, "analyzed");
  assert.ok(db.prepare(`SELECT id FROM messages WHERE id = ?`).get(inbound.messageId));
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, 0);
});

test("provider failure is terminal for the suggestion, does not rerun, and changes no inbound/analysis/outbound state", async () => {
  drainPendingAnalysis();
  const inbound = insertOne();
  let calls = 0;
  const task = await analyzeNext(async () => {
    calls += 1;
    throw new Error("provider unavailable; secret=not-logged");
  });
  const before = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(inbound.messageId);

  const retry = await processPendingReplySuggestion(task.id, {
    suggest: async () => {
      calls += 1;
      return fakeSuggestion();
    },
  });

  assert.equal(retry.processed, false);
  assert.equal(calls, 1);
  assert.equal(getReplySuggestionForTask(task.id).status, "failed");
  assert.equal(db.prepare(`SELECT state FROM agent_tasks WHERE id = ?`).get(task.id).state, "analyzed");
  assert.deepEqual(db.prepare(`SELECT * FROM messages WHERE id = ?`).get(inbound.messageId), before);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, 0);
});

test("repeated and concurrent processing uses the task uniqueness boundary and one atomic model claim", async () => {
  drainPendingAnalysis();
  insertOne();
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis());

  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const suggest = async () => {
    calls += 1;
    await gate;
    return fakeSuggestion();
  };
  const first = processPendingReplySuggestion(task.id, { suggest });
  const second = processPendingReplySuggestion(task.id, { suggest });
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(calls, 1);
  assert.deepEqual([a.processed, b.processed].sort(), [false, true]);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(task.id).c, 1);
  assert.equal(getReplySuggestionForTask(task.id).status, "suggested");
});

test("reply context includes recent earlier messages from only the authoritative thread", async () => {
  drainPendingAnalysis();
  const first = insertOne({
    from: "customer@example.com",
    subject: "Shared subject",
    text: "Earlier same-thread inbound detail.",
    occurredAt: "2026-09-15T13:00:00.000Z",
  });
  drainPendingAnalysis();
  db.prepare(
    `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, created_at)
     VALUES (?, 'outbound', 'info@studio.example.test', 'customer@example.com', 'Re: Shared subject', ?, ?)`,
  ).run(first.threadId, "Earlier same-thread outbound answer.", "2026-09-15T13:01:00.000Z");
  insertOne({
    from: "stranger@example.com",
    subject: "Unrelated",
    text: "UNRELATED THREAD SECRET",
    occurredAt: "2026-09-15T13:02:00.000Z",
  });
  drainPendingAnalysis();
  insertOne({
    from: "customer@example.com",
    subject: "Shared subject",
    text: "Latest question in the same thread.",
    occurredAt: "2026-09-15T13:03:00.000Z",
  });

  let captured;
  await analyzeNext(async (context) => {
    captured = context;
    return fakeSuggestion();
  });
  const historyBodies = captured.priorMessages.map((message) => message.body_text);
  assert.ok(historyBodies.includes("Earlier same-thread inbound detail."));
  assert.ok(historyBodies.includes("Earlier same-thread outbound answer."));
  assert.ok(!historyBodies.includes("UNRELATED THREAD SECRET"));
  assert.equal(captured.message.body_text, "Latest question in the same thread.");
});

test("Info and Sam tasks stay separate and receive distinct authoritative voice instructions", async () => {
  drainPendingAnalysis();
  insertOne({ to: "info@studio.example.test", subject: "Info identity" });
  insertOne({ to: "sam@studio.example.test", subject: "Sam identity" });

  const contexts = [];
  await analyzeNext(async (context) => { contexts.push(context); return fakeSuggestion(); });
  await analyzeNext(async (context) => { contexts.push(context); return fakeSuggestion(); });

  const byMailbox = Object.fromEntries(contexts.map((context) => [context.thread.mailbox_address, context]));
  const infoPrompt = buildReplyMessages(byMailbox["info@studio.example.test"])[0].content;
  const samPrompt = buildReplyMessages(byMailbox["sam@studio.example.test"])[0].content;
  assert.match(infoPrompt, /write for Cedar Kite Studio from the managed mailbox/i);
  assert.match(samPrompt, /write as Sam in first person/i);
  assert.notEqual(byMailbox["info@studio.example.test"].thread.id, byMailbox["sam@studio.example.test"].thread.id);
});

test("strict reply contract accepts only the two exact schemas", () => {
  assert.deepEqual(validateReplyDecision({ replyNeeded: true, replyText: "  Hello.  " }), {
    status: "suggested",
    bodyText: "Hello.",
  });
  assert.deepEqual(validateReplyDecision({ replyNeeded: false, replyText: null }), {
    status: "no_reply",
    bodyText: null,
  });
  assert.throws(() => validateReplyDecision({ replyNeeded: false, replyText: "No thanks" }));
  assert.throws(() => validateReplyDecision({ replyNeeded: true, replyText: "" }));
  assert.throws(() => validateReplyDecision({ replyNeeded: true, replyText: "Hello", extra: true }));
  assert.throws(() => validateReplyDecision([true, "Hello"]));
});

test("persisted suggestion survives a fresh read and contains no outbound approval hash", async () => {
  drainPendingAnalysis();
  insertOne();
  const task = await analyzeNext(async () => fakeSuggestion());
  const reloaded = getReplySuggestionForTask(task.id);
  assert.equal(reloaded.status, "suggested");
  assert.equal(reloaded.body_text, fakeSuggestion().bodyText);
  assert.equal("content_hash" in reloaded, false);
  assert.equal("approved_at" in reloaded, false);
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
