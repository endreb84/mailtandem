import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-phase3a-http-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.INBOUND_API_TOKEN = "x".repeat(40);
process.env.OPERATOR_USERNAME = "operator";
delete process.env.SMTP_HOST;

const password = "phase3a test password";
const { hashPassword } = await import("../src/password.js");
process.env.OPERATOR_PASSWORD_HASH = hashPassword(password);

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask } = await import("../src/agent/tasks.js");
const { getReplySuggestionForTask } = await import("../src/agent/reply-suggestions.js");
const { processTask } = await import("../src/agent/runner.js");
const { app } = await import("../src/server.js");

let server;
let baseUrl;
let cookie;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "operator", password }),
  });
  assert.equal(response.status, 200);
  cookie = (response.headers.getSetCookie?.() || [response.headers.get("set-cookie")])
    .map((value) => value.split(";")[0]).join("; ");
});

async function seed(status) {
  const inbound = insertInboundMessage({
    from: `${status}@example.com`,
    to: "info@studio.example.test",
    subject: `HTTP ${status}`,
    text: `Message for ${status}`,
    messageId: `phase3a-http-${status}@example.com`,
    occurredAt: new Date().toISOString(),
  });
  const task = claimNextPendingTask();
  const suggest = status === "suggested"
    ? async () => fakeSuggestion({ bodyText: "Persisted API suggestion." })
    : status === "no_reply"
      ? async () => fakeSuggestion({ status: "no_reply", bodyText: null })
      : async () => { throw new Error("internal provider detail must stay private"); };
  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest,
    notify: async () => ({ sent: false, skipped: true }),
  });
  return inbound.threadId;
}

async function fetchAnalysis(threadId) {
  const response = await fetch(`${baseUrl}/api/threads/${threadId}`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const body = await response.json();
  return body.messages.find((message) => message.direction === "inbound").agentAnalysis;
}

test("thread API returns persisted suggested state after a fresh fetch", async () => {
  const threadId = await seed("suggested");
  let analysis = await fetchAnalysis(threadId);
  assert.equal(analysis.replySuggestion.status, "suggested");
  assert.equal(analysis.replySuggestion.bodyText, "Persisted API suggestion.");
  assert.equal(analysis.replySuggestion.latestRevision.version, 1);
  assert.equal(analysis.replySuggestion.revisions.length, 1);

  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE thread_id = ?`).get(threadId);
  const v1 = db.prepare(`SELECT * FROM sam_reply_revisions WHERE suggestion_id = ?`).get(suggestion.id);
  const latestBody = "Latest immutable v2 proposal.";
  const { proposalContentHash } = await import("../src/revisions.js");
  const operatorMessageId = db.prepare(
    `INSERT INTO telegram_operator_messages
       (update_id,classification,status,text,received_at,ack_state,suggestion_id,revision_id)
     VALUES ('api-latest-v2','linked','received','Revise','2026-09-17T00:00:00Z','sent',?,?)`,
  ).run(suggestion.id, v1.id).lastInsertRowid;
  db.prepare(
    `INSERT INTO sam_reply_revisions
       (suggestion_id,version,parent_revision_id,source_type,body_text,content_hash,operator_message_id)
     VALUES (?,2,?,'operator_revision',?,?,?)`,
  ).run(suggestion.id, v1.id, latestBody, proposalContentHash(latestBody), operatorMessageId);
  analysis = await fetchAnalysis(threadId);
  assert.equal(analysis.replySuggestion.bodyText, latestBody);
  assert.equal(analysis.replySuggestion.latestRevision.version, 2);
  assert.deepEqual(analysis.replySuggestion.revisions.map((row) => row.version), [1, 2]);
});

test("thread API returns the explicit no_reply state", async () => {
  const analysis = await fetchAnalysis(await seed("no_reply"));
  assert.deepEqual(analysis.replySuggestion, { status: "no_reply", proposalState: null, draftedOnRequest: false, bodyText: null, latestRevision: null, revisions: [] });
});

test("thread API returns failed without provider error details", async () => {
  const analysis = await fetchAnalysis(await seed("failed"));
  assert.deepEqual(analysis.replySuggestion, { status: "failed", proposalState: null, draftedOnRequest: false, bodyText: null, latestRevision: null, revisions: [] });
  assert.ok(!JSON.stringify(analysis.replySuggestion).includes("provider detail"));
});

// Phase 3B regression: the trust boundary Sam's improved suggestions sit
// behind is unchanged. A suggestion is AI work product; the operator's
// deliberate Review & Send is still the first thing that creates an
// immutable draft, and two deliberate reviews still create two of them --
// the duplicate-click fix is a browser debounce, not server deduplication.
test("Sam's suggestion creates no draft, and each deliberate Review & Send creates its own", async () => {
  const inbound = insertInboundMessage({
    from: "regression@example.com",
    to: "info@studio.example.test",
    subject: "HTTP draft boundary",
    text: "Could you confirm the scope?",
    messageId: "phase3b-http-regression@example.com",
    occurredAt: new Date().toISOString(),
  });
  let task;
  while ((task = claimNextPendingTask())) {
    if (task.message_id === inbound.messageId) break;
  }
  assert.ok(task, "expected the analysis task for the regression message");
  const draftsBefore = db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c;

  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest: async () => fakeSuggestion({ bodyText: "Sam's suggested text." }),
    notify: async () => ({ sent: false, skipped: true }),
  });

  assert.equal(getReplySuggestionForTask(task.id).status, "suggested");
  assert.equal(
    db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c,
    draftsBefore,
    "generating a suggestion must create no outbound draft",
  );

  const review = async (text) => {
    const form = new FormData();
    form.set("text", text);
    const response = await fetch(`${baseUrl}/api/threads/${inbound.threadId}/reply`, {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    assert.equal(response.status, 201);
    return (await response.json()).draft;
  };

  const first = await review("Sam's suggested text.");
  const second = await review("Sam's suggested text, revised by the operator.");

  assert.notEqual(first.id, second.id, "a second deliberate review creates its own immutable draft");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts`).get().c, draftsBefore + 2);
  assert.equal(
    db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE status = 'draft'`).get().c,
    draftsBefore + 2,
    "neither draft is approved or sent by creating it",
  );
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM messages WHERE direction = 'outbound'`).get().c, 0);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
