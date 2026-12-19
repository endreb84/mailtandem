// Phase 2B: the operator-facing pending-draft workflow (see src/outbound.js's
// listOutboundActivity/discardDraft/getDraftAttachment and D-010).
//
// The invariant under test throughout: a never-attempted draft is disposable,
// but the moment a draft has been claimed for sending it becomes audit
// evidence and stops being deletable -- including when a discard races an
// in-flight approval. Discard must never be able to erase the record of a
// message that may already have left the system.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-activity-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const {
  createReplyDraft,
  createComposeDraft,
  approveAndSend,
  getDraftForReview,
  listOutboundActivity,
  discardDraft,
  getDraftAttachment,
  DraftError,
} = await import("../src/outbound.js");

let seq = 0;
function seedThread(to) {
  seq += 1;
  return insertInboundMessage({
    from: `counterpart${seq}@example.com`,
    to,
    subject: `Activity test ${seq}`,
    text: "Hello, can you help?",
    messageId: `activity-test-${seq}@example.com`,
    occurredAt: new Date().toISOString(),
  }).threadId;
}

const sent = async () => ({ outcome: "sent", messageId: `provider-${++seq}` });
const failed = async () => ({ outcome: "failed", error: "smtp rejected the message" });

function composeDraft(overrides = {}) {
  return createComposeDraft({
    fromEmail: "info@studio.example.test",
    toEmail: "partner@example.com",
    subject: "Compose subject",
    bodyText: "Compose body.",
    createdBy: "operator",
    ...overrides,
  });
}

/** Drives a draft to a terminal/attempted status so discard rules can be checked against it. */
async function draftInStatus(status) {
  const draft = composeDraft({ subject: `Draft for ${status}` });
  if (status === "draft") return draft;
  if (status === "sent") {
    await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: sent });
    return draft;
  }
  if (status === "failed") {
    await assert.rejects(
      () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: failed }),
      DraftError,
    );
    return draft;
  }
  throw new Error(`unsupported status ${status}`);
}

// --- 1. pending/activity listing --------------------------------------------

test("listOutboundActivity returns waiting drafts with the detail an operator needs to triage them", () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({
    threadId,
    bodyText: "Waiting on approval.",
    createdBy: "operator",
    attachments: [{ filename: "quote.pdf", contentType: "application/pdf", sizeBytes: 5, content: Buffer.from("hello") }],
  });

  const row = listOutboundActivity().pending.find((r) => r.id === draft.id);
  assert.ok(row, "a draft awaiting approval must appear under pending");
  assert.equal(row.status, "draft");
  assert.equal(row.statusLabel, "Draft: awaiting approval");
  assert.equal(row.kind, "reply");
  assert.equal(row.fromEmail, "sam@studio.example.test", "the owning mailbox identity must be visible");
  assert.equal(row.toEmail, draft.toEmail);
  assert.equal(row.subject, draft.subject);
  assert.equal(row.attachmentCount, 1);
  assert.equal(row.bodyPreview, "Waiting on approval.");
  assert.ok(row.createdAt, "creation time drives the age display");
  assert.equal(row.stale, false);
});

test("a pending row carries only a truncated body preview, not the full stored message", () => {
  const draft = composeDraft({ subject: "Long body", bodyText: "x".repeat(5000) });
  const row = listOutboundActivity().pending.find((r) => r.id === draft.id);

  assert.ok(row.bodyPreview.length < 400, "the listing must not ship the whole body for every row");
  assert.ok(row.bodyPreview.endsWith("…"), "a truncated preview should be marked as truncated");
  // The authoritative full content comes from the review representation instead.
  assert.equal(getDraftForReview(draft.id).bodyText.length, 5000);
});

test("timestamps are returned as explicit UTC so a browser cannot read them as local time", () => {
  const draft = composeDraft({ subject: "Timestamp shape" });
  const row = listOutboundActivity().pending.find((r) => r.id === draft.id);
  assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test("attempted sends are listed as needing attention, never as pending", async () => {
  const failedDraft = await draftInStatus("failed");
  const activity = listOutboundActivity();

  const row = activity.needsAttention.find((r) => r.id === failedDraft.id);
  assert.ok(row, "a failed attempt must surface for the operator");
  assert.equal(row.status, "failed");
  assert.equal(row.statusLabel, "Failed: not automatically retried");
  assert.match(row.sendError, /smtp rejected/);
  assert.ok(!activity.pending.some((r) => r.id === failedDraft.id), "an attempted send is not awaiting approval");
});

test("a sent draft appears only in recent history, not in pending or needs-attention", async () => {
  const sentDraft = await draftInStatus("sent");
  const activity = listOutboundActivity();

  assert.ok(activity.recentlySent.some((r) => r.id === sentDraft.id));
  assert.ok(!activity.pending.some((r) => r.id === sentDraft.id));
  assert.ok(!activity.needsAttention.some((r) => r.id === sentDraft.id));
});

test("an old 'sending' row is flagged stale for display without its status being changed", () => {
  const draft = composeDraft({ subject: "Stuck mid-send" });
  db.prepare(`UPDATE outbound_drafts SET status = 'sending', send_attempted_at = datetime('now','-45 minutes') WHERE id = ?`)
    .run(draft.id);

  const row = listOutboundActivity().needsAttention.find((r) => r.id === draft.id);
  assert.equal(row.status, "sending", "staleness must never transition the row to another status");
  assert.equal(row.statusLabel, "Sending: delivery outcome uncertain");
  assert.equal(row.stale, true);
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "sending");
});

test("a freshly claimed 'sending' row is not flagged stale", () => {
  const draft = composeDraft({ subject: "Just claimed" });
  db.prepare(`UPDATE outbound_drafts SET status = 'sending', send_attempted_at = datetime('now') WHERE id = ?`).run(draft.id);
  assert.equal(listOutboundActivity().needsAttention.find((r) => r.id === draft.id).stale, false);
});

// --- 2. reopening a draft returns authoritative persisted content ------------

test("reopening a draft returns the persisted content and the current hash approval requires", () => {
  const threadId = seedThread("info@studio.example.test");
  const created = createReplyDraft({
    threadId,
    bodyText: "Exactly what was stored.",
    createdBy: "operator",
    attachments: [{ filename: "stored.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") }],
  });

  const reopened = getDraftForReview(created.id);
  const stored = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(created.id);

  assert.equal(reopened.fromEmail, stored.from_email);
  assert.equal(reopened.toEmail, stored.to_email);
  assert.equal(reopened.subject, stored.subject);
  assert.equal(reopened.bodyText, stored.body_text);
  assert.equal(reopened.contentHash, stored.content_hash, "the hash must be the stored one, not a recomputed guess");
  assert.equal(reopened.status, "draft");
  assert.equal(reopened.statusLabel, "Draft: awaiting approval");
  assert.equal(reopened.attachments.length, 1);
  assert.equal(reopened.attachments[0].filename, "stored.txt");
  assert.equal(reopened.threadContext.counterpartEmail, stored.to_email);
});

test("a reopened draft can still be approved with the hash it reports, and that is the content sent", async () => {
  const threadId = seedThread("sam@studio.example.test");
  const created = createReplyDraft({ threadId, bodyText: "Approve me after a refresh.", createdBy: "operator" });

  // Simulate the browser having been refreshed: approve using only what a
  // fresh GET of the draft returns, with nothing kept from draft creation.
  const reopened = getDraftForReview(created.id);
  const calls = [];
  const result = await approveAndSend(reopened.id, {
    approvedBy: "operator",
    expectedContentHash: reopened.contentHash,
    sendMailFn: async (args) => { calls.push(args); return { outcome: "sent", messageId: "reopened-send" }; },
  });

  assert.equal(result.outcome, "sent");
  assert.equal(calls[0].text, "Approve me after a refresh.");
  assert.equal(calls[0].from, "sam@studio.example.test");
});

test("reopening a draft that does not exist returns null rather than inventing content", () => {
  assert.equal(getDraftForReview(999999), null);
});

// --- 3. discard: only a never-attempted draft is disposable ------------------

test("a draft awaiting approval can be discarded, and its stored attachments go with it", () => {
  const draft = composeDraft({
    subject: "Abandoned",
    attachments: [
      { filename: "one.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") },
      { filename: "two.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("world") },
    ],
  });
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id).c, 2);

  const result = discardDraft(draft.id);

  assert.equal(result.draftId, draft.id);
  assert.equal(result.attachmentsRemoved, 2);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c, 0);
  assert.equal(
    db.prepare(`SELECT COUNT(*) c FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id).c,
    0,
    "draft attachment bytes must not be left orphaned behind a discarded draft",
  );
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("a discarded draft disappears from the pending list", () => {
  const draft = composeDraft({ subject: "Gone from the queue" });
  assert.ok(listOutboundActivity().pending.some((r) => r.id === draft.id));
  discardDraft(draft.id);
  assert.ok(!listOutboundActivity().pending.some((r) => r.id === draft.id));
});

test("a draft claimed for sending cannot be discarded", () => {
  const draft = composeDraft({ subject: "Claimed for sending" });
  db.prepare(`UPDATE outbound_drafts SET status = 'sending', send_attempted_at = datetime('now') WHERE id = ?`).run(draft.id);

  assert.throws(
    () => discardDraft(draft.id),
    (err) => err instanceof DraftError && err.status === 409 && /current status: sending/.test(err.message),
  );
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c, 1);
});

test("a failed send cannot be discarded -- it stays as audit evidence", async () => {
  const draft = await draftInStatus("failed");

  assert.throws(
    () => discardDraft(draft.id),
    (err) => err instanceof DraftError && err.status === 409 && /current status: failed/.test(err.message),
  );
  const retained = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(retained.status, "failed");
  assert.equal(retained.approved_by, "operator");
  assert.ok(retained.send_attempted_at);
});

test("a sent message cannot be discarded", async () => {
  const draft = await draftInStatus("sent");

  assert.throws(
    () => discardDraft(draft.id),
    (err) => err instanceof DraftError && err.status === 409 && /current status: sent/.test(err.message),
  );
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "sent");
});

test("a sent message's attachment evidence survives an attempted discard", async () => {
  const draft = composeDraft({
    subject: "Sent with evidence",
    attachments: [{ filename: "evidence.txt", contentType: "text/plain", sizeBytes: 8, content: Buffer.from("evidence") }],
  });
  await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: sent });

  assert.throws(() => discardDraft(draft.id), DraftError);
  const attachment = db.prepare(`SELECT * FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id);
  assert.deepEqual(attachment.content, Buffer.from("evidence"));
});

test("discarding a nonexistent draft fails cleanly", () => {
  assert.throws(() => discardDraft(999999), (err) => err instanceof DraftError && err.status === 404);
});

// --- 4. discard racing approval ---------------------------------------------

test("a discard racing an in-flight approval cannot delete a draft already claimed for sending", async () => {
  const draft = composeDraft({ subject: "Racing discard against approval" });

  let signalStarted;
  let releaseSend;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const blockingSend = async () => {
    signalStarted();
    await new Promise((resolve) => { releaseSend = resolve; });
    return { outcome: "sent", messageId: "race-send" };
  };

  const approval = approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn: blockingSend,
  });
  await started; // the draft is now claimed ('sending') with SMTP in flight

  assert.throws(
    () => discardDraft(draft.id),
    (err) => err instanceof DraftError && err.status === 409,
    "discard must lose the race rather than erase a send that may already have happened",
  );
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c, 1);

  releaseSend();
  assert.equal((await approval).outcome, "sent");

  const final = db.prepare(`SELECT status, provider_message_id FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(final.status, "sent", "the send must still complete and be recorded despite the discard attempt");
  assert.equal(final.provider_message_id, "race-send");
});

test("approving a draft that was discarded first fails without touching SMTP", async () => {
  const draft = composeDraft({ subject: "Discarded before approval" });
  discardDraft(draft.id);

  const calls = [];
  await assert.rejects(
    () =>
      approveAndSend(draft.id, {
        approvedBy: "operator",
        expectedContentHash: draft.contentHash,
        sendMailFn: async (args) => { calls.push(args); return { outcome: "sent", messageId: "x" }; },
      }),
    (err) => err instanceof DraftError && err.status === 404,
  );
  assert.equal(calls.length, 0, "a discarded draft must never reach SMTP");
});

// --- 5. stored attachment access is scoped to its own draft -----------------

test("a draft attachment is readable with the exact stored bytes", () => {
  const bytes = Buffer.from("the exact bytes under review");
  const draft = composeDraft({
    subject: "Attachment review",
    attachments: [{ filename: "review.txt", contentType: "text/plain", sizeBytes: bytes.length, content: bytes }],
  });
  const attachmentId = getDraftForReview(draft.id).attachments[0].id;

  const row = getDraftAttachment(draft.id, attachmentId);
  assert.equal(row.filename, "review.txt");
  assert.equal(row.content_type, "text/plain");
  assert.deepEqual(row.content, bytes, "review must show the persisted bytes, not a re-derived copy");
});

test("an attachment cannot be read through a draft it does not belong to", () => {
  const owner = composeDraft({
    subject: "Owner",
    attachments: [{ filename: "secret.txt", contentType: "text/plain", sizeBytes: 6, content: Buffer.from("secret") }],
  });
  const other = composeDraft({ subject: "Other" });
  const attachmentId = getDraftForReview(owner.id).attachments[0].id;

  assert.equal(getDraftAttachment(other.id, attachmentId), null, "attachment access must not cross draft boundaries");
  assert.equal(getDraftAttachment(999999, attachmentId), null);
  assert.ok(getDraftAttachment(owner.id, attachmentId), "the owning draft still reads its own attachment");
});

// --- 6. Sam's proposed reply never becomes an outbound draft by itself -------

test("a Sam proposed reply does not create an outbound draft on its own", () => {
  const threadId = seedThread("sam@studio.example.test");
  const messageId = db.prepare(`SELECT id FROM messages WHERE thread_id = ?`).get(threadId).id;
  db.prepare(
    `INSERT INTO agent_tasks (message_id, thread_id, state, response_recommended, proposed_reply)
     VALUES (?, ?, 'analyzed', 1, 'Sam thinks this is a good reply.')`,
  ).run(messageId, threadId);

  assert.equal(
    db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE thread_id = ?`).get(threadId).c,
    0,
    "an analyzed proposed_reply must never be persisted as an outbound draft by itself",
  );
  assert.ok(!listOutboundActivity().pending.some((r) => r.threadId === threadId));
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
