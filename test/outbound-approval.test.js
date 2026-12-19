// Outbound identity selection + human approval (see src/outbound.js). Core
// invariants under test: a browser-supplied sender is never trusted without
// server-side validation against MANAGED_ADDRESSES, a reply defaults to the
// thread's own mailbox_address (not MANAGED_ADDRESSES[0]), nothing reaches
// SMTP without going through approveAndSend(), and approveAndSend() can
// never send the same draft twice -- whether retried sequentially after a
// terminal state, or raced concurrently (the double-click case). Attempted
// send audit evidence must also survive destructive conversation deletion.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-outbound-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
// Order matters for one assertion below: MANAGED_ADDRESSES[0] must be
// info@, so a reply defaulting to sam@ can only be explained by the thread's
// own mailbox_address, never by falling back to index 0.
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { deleteThread } = await import("../src/threading.js");
const { createReplyDraft, createComposeDraft, approveAndSend, getDraftForReview, DraftError } = await import(
  "../src/outbound.js"
);

let seq = 0;
function seedThread(to) {
  seq += 1;
  const result = insertInboundMessage({
    from: `counterpart${seq}@example.com`,
    to,
    subject: `Outbound test ${seq}`,
    text: "Hello, can you help?",
    messageId: `outbound-test-${seq}@example.com`,
    occurredAt: new Date().toISOString(),
  });
  return result.threadId;
}

function fakeSend(outcome) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    return outcome;
  };
  fn.calls = calls;
  return fn;
}

// --- 1. unmanaged/forged sender identities are rejected server-side -------

test("createComposeDraft rejects a forged/unmanaged sender identity", () => {
  assert.throws(
    () =>
      createComposeDraft({
        fromEmail: "attacker@evil.example",
        toEmail: "someone@example.com",
        subject: "hi",
        bodyText: "hello",
      }),
    (err) => err instanceof DraftError && /not an allowed managed address/.test(err.message),
  );
});

test("createComposeDraft rejects a missing sender identity rather than guessing one", () => {
  assert.throws(
    () => createComposeDraft({ toEmail: "someone@example.com", subject: "hi", bodyText: "hello" }),
    (err) => err instanceof DraftError && /not an allowed managed address/.test(err.message),
  );
});

test("createReplyDraft rejects a forged/unmanaged sender identity even for a real thread", () => {
  const threadId = seedThread("info@studio.example.test");
  assert.throws(
    () => createReplyDraft({ threadId, fromEmail: "attacker@evil.example", bodyText: "hi" }),
    (err) => err instanceof DraftError && /not an allowed managed address/.test(err.message),
  );
});

test("approveAndSend re-validates the sender identity at send time too (defense in depth)", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, fromEmail: "info@studio.example.test", bodyText: "hi there" });
  // Simulate the managed-address configuration having changed between draft
  // creation and approval by corrupting the stored from_email directly.
  db.prepare(`UPDATE outbound_drafts SET from_email = 'no-longer-managed@example.com' WHERE id = ?`).run(draft.id);

  const send = fakeSend({ outcome: "sent", messageId: "x" });
  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    (err) => err instanceof DraftError && /no longer an allowed managed address/.test(err.message),
  );
  assert.equal(send.calls.length, 0, "must never reach SMTP for an unmanaged identity");
});

// --- 2. reply defaults to the thread's mailbox identity, not MANAGED_ADDRESSES[0] --

test("a reply to a sam@ thread defaults fromEmail to sam@, not MANAGED_ADDRESSES[0] (info@)", () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Thanks for reaching out." });
  assert.equal(draft.fromEmail, "sam@studio.example.test");
});

test("a reply to an info@ thread defaults fromEmail to info@", () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Thanks for reaching out." });
  assert.equal(draft.fromEmail, "info@studio.example.test");
});

test("the operator may still explicitly select a different managed identity for a reply", () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, fromEmail: "info@studio.example.test", bodyText: "Hi, Info here instead." });
  assert.equal(draft.fromEmail, "info@studio.example.test");
});

// --- 3. external sending cannot occur without approval --------------------

test("creating a draft never sends: no outbound message row exists and status stays 'draft'", () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, fromEmail: "info@studio.example.test", bodyText: "Not sent yet." });

  const row = db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(row.status, "draft");

  const outboundMessages = db
    .prepare(`SELECT COUNT(*) c FROM messages WHERE thread_id = ? AND direction = 'outbound'`)
    .get(threadId);
  assert.equal(outboundMessages.c, 0);
});

test("approveAndSend actually sends an approved draft, using the injected transport, and records the audit trail", async () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Happy to help with that." });

  const send = fakeSend({ outcome: "sent", messageId: "provider-msg-1" });
  const result = await approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn: send,
  });

  assert.equal(result.outcome, "sent");
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0].from, "sam@studio.example.test");

  const row = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(row.status, "sent");
  assert.equal(row.approved_by, "operator");
  assert.ok(row.approved_at);
  assert.equal(row.provider_message_id, "provider-msg-1");
  assert.equal(row.approved_content_hash, draft.contentHash);

  const message = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(row.message_id);
  assert.equal(message.direction, "outbound");
  assert.equal(message.from_email, "sam@studio.example.test");
});

// --- 4. changing approved content invalidates/prevents use of the old approval --

test("approveAndSend rejects a content hash that doesn't match the stored draft, and never sends", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Original approved text." });

  const send = fakeSend({ outcome: "sent", messageId: "should-not-happen" });
  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: "stale-or-tampered-hash", sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 409 && /content has changed/.test(err.message),
  );
  assert.equal(send.calls.length, 0);

  const row = db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(row.status, "draft", "a rejected approval must not consume the draft");
});

test("approveAndSend requires the reviewed content hash and never sends when it is omitted", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Review me first." });
  const send = fakeSend({ outcome: "sent", messageId: "should-not-happen" });

  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 400 && /content hash is required/.test(err.message),
  );
  assert.equal(send.calls.length, 0);
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "draft");
});

test("approveAndSend detects stored draft content drift even when the original hash is echoed", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Original reviewed text." });
  db.prepare(`UPDATE outbound_drafts SET body_text = 'tampered after review' WHERE id = ?`).run(draft.id);
  const send = fakeSend({ outcome: "sent", messageId: "should-not-happen" });

  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 409 && /content has changed/.test(err.message),
  );
  assert.equal(send.calls.length, 0);
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "draft");
});

test("editing content creates a distinct draft with its own hash, leaving the earlier draft unusable for the new text", () => {
  const threadId = seedThread("info@studio.example.test");
  const draftA = createReplyDraft({ threadId, bodyText: "First version of the reply." });
  const draftB = createReplyDraft({ threadId, bodyText: "Edited, second version of the reply." });

  assert.notEqual(draftA.id, draftB.id);
  assert.notEqual(draftA.contentHash, draftB.contentHash);
  // draftA's hash was never valid for draftB's content and vice versa --
  // there is no operation that lets one draft's approval apply to another.
  assert.notEqual(getDraftForReview(draftA.id).bodyText, getDraftForReview(draftB.id).bodyText);
});

// --- 5. duplicate/repeated send requests cannot produce a second normal send --

test("approving an already-sent draft again is rejected and does not call SMTP a second time", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Send me exactly once." });

  const send = fakeSend({ outcome: "sent", messageId: "only-once" });
  const first = await approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn: send,
  });
  assert.equal(first.outcome, "sent");
  assert.equal(send.calls.length, 1);

  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 409 && /current status: sent/.test(err.message),
  );
  assert.equal(send.calls.length, 1, "a second approve call must never reach SMTP again");
});

test("a failed send is not automatically retried by approving the same draft again", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "This one will fail to send." });

  const send = fakeSend({ outcome: "failed", error: "smtp rejected the message" });
  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    DraftError,
  );
  assert.equal(send.calls.length, 1);

  const row = db.prepare(`SELECT status, send_error FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(row.status, "failed");
  assert.match(row.send_error, /smtp rejected/);

  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 409 && /current status: failed/.test(err.message),
  );
  assert.equal(send.calls.length, 1, "a failed draft must never be auto-retried by re-approving it");
});

test("concurrent approve-and-send calls for the same draft (double click) can only send once", async () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Racing double click." });

  let sendCalls = 0;
  const racySend = async () => {
    sendCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { outcome: "sent", messageId: "race-winner" };
  };

  const [r1, r2] = await Promise.allSettled([
    approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: racySend }),
    approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: racySend }),
  ]);

  const outcomes = [r1, r2];
  const fulfilled = outcomes.filter((r) => r.status === "fulfilled");
  const rejected = outcomes.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one of the two racing approvals must succeed");
  assert.equal(rejected.length, 1, "the other must be rejected, not silently ignored or duplicated");
  assert.ok(rejected[0].reason instanceof DraftError);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(sendCalls, 1, "the SMTP transport must only ever be invoked once for this draft");

  const outboundCount = db
    .prepare(`SELECT COUNT(*) c FROM messages WHERE thread_id = ? AND direction = 'outbound'`)
    .get(threadId);
  assert.equal(outboundCount.c, 1, "only one outbound message row may exist for this draft");
});

test("approving a nonexistent draft id fails cleanly without touching SMTP", async () => {
  const send = fakeSend({ outcome: "sent", messageId: "x" });
  await assert.rejects(
    () => approveAndSend(999999, { approvedBy: "operator", sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 404,
  );
  assert.equal(send.calls.length, 0);
});

// --- 6. compose drafts behave the same way, and attachments carry through --

test("a compose draft with an attachment sends it through to the resulting outbound message", async () => {
  const attachment = { filename: "notes.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") };
  const draft = createComposeDraft({
    fromEmail: "info@studio.example.test",
    toEmail: "partner@example.com",
    subject: "Partnership",
    bodyText: "See attached.",
    attachments: [attachment],
  });
  assert.equal(draft.attachments.length, 1);
  assert.equal(draft.attachments[0].filename, "notes.txt");

  const send = fakeSend({ outcome: "sent", messageId: "compose-1" });
  const result = await approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn: send,
  });

  assert.equal(send.calls[0].attachments.length, 1);
  assert.equal(send.calls[0].attachments[0].filename, "notes.txt");
  assert.deepEqual(send.calls[0].attachments[0].content, Buffer.from("hello"));

  const storedAttachments = db.prepare(`SELECT filename, content FROM attachments WHERE message_id = ?`).all(result.messageId);
  assert.deepEqual(
    storedAttachments.map((a) => a.filename),
    ["notes.txt"],
  );
  assert.deepEqual(storedAttachments[0].content, Buffer.from("hello"));
});

test("approveAndSend rejects attachment-byte drift before SMTP", async () => {
  const draft = createComposeDraft({
    fromEmail: "info@studio.example.test",
    toEmail: "partner@example.com",
    subject: "Attachment integrity",
    bodyText: "See attached.",
    attachments: [{ filename: "proof.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") }],
  });
  db.prepare(`UPDATE outbound_draft_attachments SET content = ? WHERE draft_id = ?`).run(Buffer.from("other"), draft.id);
  const send = fakeSend({ outcome: "sent", messageId: "should-not-happen" });

  await assert.rejects(
    () => approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash, sendMailFn: send }),
    (err) => err instanceof DraftError && err.status === 409 && /attachment integrity/.test(err.message),
  );
  assert.equal(send.calls.length, 0);
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "draft");
});

test("draft creation rolls back the draft row if attachment persistence fails", () => {
  const before = db.prepare(`SELECT COUNT(*) count FROM outbound_drafts`).get().count;
  db.exec(`
    CREATE TEMP TRIGGER reject_test_attachment
    BEFORE INSERT ON outbound_draft_attachments
    WHEN NEW.filename = 'reject-me.txt'
    BEGIN
      SELECT RAISE(ABORT, 'simulated attachment persistence failure');
    END;
  `);

  try {
    assert.throws(
      () =>
        createComposeDraft({
          fromEmail: "info@studio.example.test",
          toEmail: "partner@example.com",
          subject: "Atomic persistence",
          bodyText: "This draft must roll back.",
          attachments: [
            { filename: "reject-me.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") },
          ],
        }),
      /simulated attachment persistence failure/,
    );
  } finally {
    db.exec(`DROP TRIGGER reject_test_attachment`);
  }

  assert.equal(db.prepare(`SELECT COUNT(*) count FROM outbound_drafts`).get().count, before);
});

function assertForeignKeysValid() {
  assert.deepEqual(db.pragma("foreign_key_check"), []);
}

test("deleting a conversation removes an unapproved draft, its attachments, and thread-local Sam analysis", () => {
  const threadId = seedThread("info@studio.example.test");
  const messageId = db.prepare(`SELECT id FROM messages WHERE thread_id = ?`).get(threadId).id;
  const { lastInsertRowid: taskId } = db
    .prepare(`INSERT INTO agent_tasks (message_id, thread_id, state) VALUES (?, ?, 'analyzed')`)
    .run(messageId, threadId);
  db.prepare(`INSERT INTO agent_events (agent_task_id, event_type) VALUES (?, 'analyzed')`).run(taskId);
  const draft = createReplyDraft({
    threadId,
    bodyText: "Draft tied to a conversation.",
    attachments: [{ filename: "draft.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("hello") }],
  });

  assert.doesNotThrow(() => deleteThread(threadId));
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM threads WHERE id = ?`).get(threadId).count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM messages WHERE thread_id = ?`).get(threadId).count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM agent_tasks WHERE thread_id = ?`).get(threadId).count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM agent_events WHERE agent_task_id = ?`).get(taskId).count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM outbound_drafts WHERE id = ?`).get(draft.id).count, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id).count, 0);
  assertForeignKeysValid();
});

test("deleting a conversation retains and detaches a sent outbound audit row and its exact attachment evidence", async () => {
  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({
    threadId,
    bodyText: "Approved and delivered evidence.",
    createdBy: "operator",
    attachments: [{ filename: "sent.txt", contentType: "text/plain", sizeBytes: 4, content: Buffer.from("sent") }],
  });
  await approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn: fakeSend({ outcome: "sent", messageId: "provider-sent-audit" }),
  });
  const before = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);

  deleteThread(threadId);

  const retained = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.ok(retained);
  assert.equal(retained.thread_id, null);
  assert.equal(retained.message_id, null);
  for (const field of [
    "kind", "from_email", "to_email", "subject", "body_text", "in_reply_to", "content_hash",
    "status", "created_by", "created_at", "approved_by", "approved_at", "approved_content_hash",
    "send_attempted_at", "sent_at", "provider_message_id", "send_error",
  ]) {
    assert.equal(retained[field], before[field], `${field} must survive conversation deletion`);
  }
  assert.equal(retained.status, "sent");
  assert.equal(retained.provider_message_id, "provider-sent-audit");
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM messages WHERE thread_id = ?`).get(threadId).count, 0);
  const attachment = db.prepare(`SELECT * FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id);
  assert.equal(attachment.filename, "sent.txt");
  assert.deepEqual(attachment.content, Buffer.from("sent"));
  assertForeignKeysValid();
});

test("deleting a conversation retains and detaches a failed outbound attempt with approval and failure evidence", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({
    threadId,
    bodyText: "Attempted but failed evidence.",
    createdBy: "operator",
    attachments: [{ filename: "failed.txt", contentType: "text/plain", sizeBytes: 6, content: Buffer.from("failed") }],
  });
  await assert.rejects(
    () =>
      approveAndSend(draft.id, {
        approvedBy: "operator",
        expectedContentHash: draft.contentHash,
        sendMailFn: fakeSend({ outcome: "failed", error: "simulated SMTP failure" }),
      }),
    DraftError,
  );

  deleteThread(threadId);

  const retained = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.ok(retained);
  assert.equal(retained.status, "failed");
  assert.equal(retained.thread_id, null);
  assert.equal(retained.message_id, null);
  assert.equal(retained.created_by, "operator");
  assert.equal(retained.approved_by, "operator");
  assert.equal(retained.approved_content_hash, draft.contentHash);
  assert.ok(retained.approved_at);
  assert.ok(retained.send_attempted_at);
  assert.match(retained.send_error, /simulated SMTP failure/);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id).count, 1);
  assertForeignKeysValid();
});

test("deleting during an in-flight send retains the sending audit and records its eventual provider outcome without recreating the thread", async () => {
  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "In-flight evidence.", createdBy: "operator" });
  let signalStarted;
  let releaseSend;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const sendMailFn = async () => {
    signalStarted();
    await new Promise((resolve) => { releaseSend = resolve; });
    return { outcome: "sent", messageId: "provider-after-delete" };
  };

  const approval = approveAndSend(draft.id, {
    approvedBy: "operator",
    expectedContentHash: draft.contentHash,
    sendMailFn,
  });
  await started;

  deleteThread(threadId);
  const inFlight = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(inFlight.status, "sending");
  assert.equal(inFlight.thread_id, null);
  assert.equal(inFlight.message_id, null);
  assert.equal(inFlight.approved_by, "operator");
  assert.equal(inFlight.approved_content_hash, draft.contentHash);
  assert.ok(inFlight.send_attempted_at);
  assertForeignKeysValid();

  releaseSend();
  const result = await approval;
  assert.equal(result.outcome, "sent");
  assert.equal(result.threadId, null);
  assert.equal(result.messageId, null);

  const completed = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(completed.status, "sent");
  assert.equal(completed.thread_id, null);
  assert.equal(completed.message_id, null);
  assert.equal(completed.provider_message_id, "provider-after-delete");
  assert.ok(completed.sent_at);
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM threads WHERE id = ?`).get(threadId).count, 0);
  assertForeignKeysValid();
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});
