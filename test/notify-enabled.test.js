import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-notify-on-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = "operator@example.com";
process.env.MAIL_AGENT_NOTIFY_MAX_ATTEMPTS = "2";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, recoverStuckTasks, nextPendingNotificationTaskId } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const { sendNotificationForTask } = await import("../src/agent/notify.js");
const { buildOperatorBriefing } = await import("../src/agent/briefing.js");
const { NOTIFY_TO } = await import("../src/agent/config.js");

let seq = 0;
function insertOne(overrides = {}) {
  seq += 1;
  return insertInboundMessage({
    from: "customer@example.com",
    to: "info@studio.example.test",
    subject: "Hi",
    text: "hello",
    messageId: `notify-enabled-${seq}@example.com`,
    occurredAt: new Date().toISOString(),
    ...overrides,
  });
}

// Both queues (analysis + notification) are FIFO across the whole table, and
// several tests here insert without draining. Same reasoning as
// drainPendingTasks() in test/inbound-and-tasks.test.js.
function drainAll() {
  let task;
  while ((task = claimNextPendingTask())) {
    db.prepare(`UPDATE agent_tasks SET state = 'ignored' WHERE id = ?`).run(task.id);
  }
  let id;
  while ((id = nextPendingNotificationTaskId())) {
    db.prepare(`UPDATE agent_tasks SET notification_state = 'sent' WHERE id = ?`).run(id);
  }
}

test("a successful analysis triggers exactly one notification send", async () => {
  drainAll();
  const result = insertOne();
  const task = claimNextPendingTask();

  const sendCalls = [];
  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest: async () => fakeSuggestion(),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          sendCalls.push(args);
          return { outcome: "sent", messageId: "smtp-1" };
        },
      }),
  });

  assert.equal(sendCalls.length, 1);
  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "sent");
  assert.ok(stored.notified_at);
  assert.equal(stored.message_id, result.messageId);
});

test("a failed analysis never triggers a notification attempt", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();

  let notifyCalls = 0;
  await processTask(task, {
    analyze: async () => {
      throw new Error("model outage");
    },
    notify: async () => {
      notifyCalls++;
    },
  });

  assert.equal(notifyCalls, 0);
  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.state, "pending"); // retried, per the normal analysis retry policy
  assert.equal(stored.notification_state, "pending"); // never touched
});

test("a task already notified is never resent (covers restart: the retry scan skips 'sent' rows)", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest: async () => fakeSuggestion(),
    notify: (id) => sendNotificationForTask(id, { send: async () => ({ outcome: "sent", messageId: "x" }) }),
  });

  // Simulate what a restart does: recoverStuckTasks() first, then whatever
  // the notification retry scan would pick up next.
  recoverStuckTasks();
  const nextId = nextPendingNotificationTaskId();
  assert.notEqual(nextId, task.id, "an already-sent task must not be offered to the retry scan");

  let calls = 0;
  const outcome = await sendNotificationForTask(task.id, {
    send: async () => {
      calls++;
      return { outcome: "sent", messageId: "y" };
    },
  });
  assert.equal(calls, 0, "sendNotificationForTask must itself refuse to resend an already-sent task");
  assert.equal(outcome.skipped, true);
});

test("a notification SMTP failure leaves the stored analysis untouched", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const analysis = fakeAnalysis({ category: "partnership", relevance_score: 88 });

  await processTask(task, {
    analyze: async () => analysis,
    suggest: async () => fakeSuggestion(),
    notify: (id) => sendNotificationForTask(id, { send: async () => ({ outcome: "failed", error: "smtp timeout" }) }),
  });

  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.state, "analyzed");
  assert.equal(stored.category, "partnership");
  assert.equal(stored.relevance_score, 88);
  assert.equal(stored.notification_state, "pending"); // retry-eligible, attempts below cap
  assert.equal(stored.notification_attempts, 1);
  assert.ok(stored.notification_error);
});

test("retrying a failed notification never calls the analyzer again", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  let analyzeCalls = 0;

  await processTask(task, {
    analyze: async () => {
      analyzeCalls++;
      return fakeAnalysis();
    },
    suggest: async () => fakeSuggestion(),
    notify: (id) => sendNotificationForTask(id, { send: async () => ({ outcome: "failed", error: "smtp timeout" }) }),
  });
  assert.equal(analyzeCalls, 1);

  // The retry path the runner's tick() uses for notifications never has
  // access to an analyze function at all -- structurally, not just by count.
  const pendingId = nextPendingNotificationTaskId();
  assert.equal(pendingId, task.id);
  await sendNotificationForTask(pendingId, { send: async () => ({ outcome: "sent", messageId: "x" }) });

  assert.equal(analyzeCalls, 1);
  const stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "sent");
});

test("a notification stops retrying once MAIL_AGENT_NOTIFY_MAX_ATTEMPTS is reached", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();

  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest: async () => fakeSuggestion(),
    notify: (id) => sendNotificationForTask(id, { send: async () => ({ outcome: "failed", error: "permanent smtp error" }) }),
  });
  let stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "pending");
  assert.equal(stored.notification_attempts, 1);

  await sendNotificationForTask(task.id, { send: async () => ({ outcome: "failed", error: "permanent smtp error" }) });
  stored = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id);
  assert.equal(stored.notification_state, "failed"); // MAIL_AGENT_NOTIFY_MAX_ATTEMPTS=2 in this file
  assert.equal(stored.notification_attempts, 2);

  assert.equal(nextPendingNotificationTaskId(), null, "a permanently failed notification must not be offered again");
});

test("the notification recipient always comes from configuration, never from the message", async () => {
  drainAll();
  insertOne({ from: "attacker@evil.example" });
  const task = claimNextPendingTask();

  const maliciousAnalysis = fakeAnalysis({
    sender_name: "Attacker <victim@correct.example>, Bcc: attacker2@evil.example",
    sender_organization: "to: someone-else@evil.example",
  });

  let capturedTo;
  await processTask(task, {
    analyze: async () => maliciousAnalysis,
    suggest: async () => fakeSuggestion(),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          capturedTo = args.to;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  assert.equal(capturedTo, NOTIFY_TO);
});

test("CRLF/control characters in LLM-derived fields never reach the notification subject", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const injectionAnalysis = fakeAnalysis({
    sender_name: "Evil\r\nBcc: attacker@example.com",
    intent_summary: "Please\r\nSubject: hijacked",
  });

  let captured;
  await processTask(task, {
    analyze: async () => injectionAnalysis,
    suggest: async () => fakeSuggestion(),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          captured = args;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  assert.ok(!captured.subject.includes("\r"));
  assert.ok(!captured.subject.includes("\n"));
  assert.equal(captured.to, NOTIFY_TO);
});

test("a no_reply suggestion still produces a useful notification, without a suggested-reply section", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const analysis = fakeAnalysis({
    category: "spam",
    relevance_score: 5,
    relevance_reason: "Generic unsolicited pitch.",
    notification_opening: "I'd leave this one alone.",
    notification_briefing: "It's a generic SEO pitch and doesn't offer anything relevant to what we're working on.",
  });

  let captured;
  await processTask(task, {
    analyze: async () => analysis,
    suggest: async () => fakeSuggestion({ status: "no_reply", bodyText: null }),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          captured = args;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  assert.ok(captured, "expected a notification to still be sent");
  assert.match(captured.text, /5\/100 · No reply needed/);
  assert.match(captured.text, /I'd leave this one alone\./);
  assert.ok(!captured.text.includes("Here's how I'd reply:"));
  assert.match(captured.text, /I haven't taken any action\./);
});

test("the notification body reads as a briefing, not a mechanical field dump", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const analysis = fakeAnalysis({
    notification_opening: "This one looks worth a reply.",
    notification_briefing: "Jane from Example Corp wants to review Field Ledger. This fits well with our distribution goals.",
  });

  let captured;
  await processTask(task, {
    analyze: async () => analysis,
    suggest: async () => fakeSuggestion(),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          captured = args;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  // The old mechanical, field-dump wording must be gone.
  assert.ok(!captured.text.includes("A new email came in that the AI assistant has analyzed."));
  assert.ok(!captured.text.includes("What they want:"));
  assert.ok(!captured.text.includes("Who they appear to be:"));
  assert.ok(!captured.text.includes("My take:"));
  assert.ok(!captured.text.includes("For now, this email is informational only."));

  // The new warm, natural structure must be present.
  assert.match(captured.text, /^Hi Robin,\n\nThis one looks worth a reply\./);
  assert.ok(captured.text.includes("Jane from Example Corp wants to review Field Ledger."));
  assert.match(captured.text, /80\/100 · Reply suggested/);
  assert.ok(captured.text.includes("Here's how I'd reply:"));
  assert.ok(captured.text.includes("I haven't sent anything. This is just my suggested reply for now."));
  assert.ok(captured.text.includes(`Task #${task.id}`));
});

test("the email briefing renders the shared summary and assessment in order, once each, without Telegram labels", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const analysis = fakeAnalysis({
    intent_summary: "Wants a paid directory listing.",
    message_summary: "Nick is offering Field Ledger a paid directory listing and backlink starting at $20 per year.",
    notification_opening: "I wouldn't spend much time on this one.",
    notification_briefing: "There's no evidence of a meaningful audience, so I'd ignore it.",
  });

  let captured;
  await processTask(task, {
    analyze: async () => analysis,
    suggest: async () => fakeSuggestion({ status: "no_reply", bodyText: null }),
    notify: (id) =>
      sendNotificationForTask(id, {
        newMessageEmailEnabled: true,
        send: async (args) => {
          captured = args;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  const shared = buildOperatorBriefing(db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(task.id));
  assert.equal(shared.summary, analysis.message_summary);
  assert.equal(shared.assessment, analysis.notification_briefing);
  const text = captured.text;
  assert.ok(text.startsWith(`Hi Robin,\n\n${analysis.notification_opening}\n\n${shared.summary}\n\n${shared.assessment}\n\n`));
  assert.equal(text.split(shared.summary).length, 2);
  assert.equal(text.split(shared.assessment).length, 2);
  assert.ok(!text.includes(analysis.intent_summary));
  assert.ok(!text.includes("What they're saying:"));
  assert.ok(!text.includes("My take:"));
  assert.ok(!/[\u2013\u2014]/.test(text));
});

test("an unverified sender's uncertainty carries through into the briefing when the model provides it", async () => {
  drainAll();
  insertOne();
  const task = claimNextPendingTask();
  const analysis = fakeAnalysis({
    notification_briefing: "This looks like it's from a reviewer, though I haven't been able to verify that externally.",
  });

  let captured;
  await processTask(task, {
    analyze: async () => analysis,
    suggest: async () => fakeSuggestion(),
    notify: (id) =>
      sendNotificationForTask(id, {
        send: async (args) => {
          captured = args;
          return { outcome: "sent", messageId: "x" };
        },
      }),
  });

  assert.ok(captured.text.includes("haven't been able to verify that externally"));
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
