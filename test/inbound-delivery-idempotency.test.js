// Phase 2C, app side: inbound ingestion is idempotent per Worker delivery id.
// The durable Queue path is at-least-once and retries whenever the app's
// answer is lost, so one SMTP delivery can reach POST /inbound more than
// once. None of those repeats may create a second message, thread bump,
// attachment set, Sam task, or operator notification -- including for mail
// with no MIME Message-ID. Exercised directly, through the real Express
// route, and end to end through the real Worker queue consumer.
import {
  SPOOL_BUCKET_NAME as DEFAULT_SPOOL_BUCKET_NAME,
  DELIVERY_QUEUE_NAME as DEFAULT_DELIVERY_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME as DEFAULT_DEAD_LETTER_QUEUE_NAME,
  WORKER_RESOURCES,
} from "./cloudflare-fakes.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";
import { FakeQueueProducer, FakeR2Bucket, batchOf, fakeEmailMessage, queueMessage, r2Event } from "./cloudflare-fakes.js";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-delivery-id-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.OPENAI_API_KEY = "test-key";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = "operator@example.com";
process.env.INBOUND_API_TOKEN = "i".repeat(40);
process.env.OPERATOR_USERNAME = "operator";
delete process.env.SMTP_HOST; // never configure a real transport in tests

const { hashPassword } = await import("../src/password.js");
process.env.OPERATOR_PASSWORD_HASH = hashPassword("not used by these tests");

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, nextPendingNotificationTaskId } = await import("../src/agent/tasks.js");
const { processTask } = await import("../src/agent/runner.js");
const { sendNotificationForTask } = await import("../src/agent/notify.js");
// Importing the app does not listen or start the agent runner (see startServer).
const { app } = await import("../src/server.js");
const { default: emailWorker, handleQueueBatch } = await import("../worker/inbound.js");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

function count(table, where = "1 = 1", ...params) {
  return db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE ${where}`).get(...params).c;
}

function snapshot() {
  return {
    messages: count("messages"),
    threads: count("threads"),
    attachments: count("attachments"),
    tasks: count("agent_tasks"),
    events: count("agent_events"),
  };
}

// Both agent queues are FIFO across the whole table; same reasoning as
// drainAll() in test/notify-enabled.test.js.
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

const attachment = () => ({ filename: "notes.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("notes") });

test("a redelivered delivery id with no Message-ID is a duplicate: no second message, thread bump, attachments, Sam task, or task event", () => {
  drainAll();
  const deliveryId = randomUUID();
  const delivery = {
    deliveryId,
    from: "no-message-id@example.com",
    to: "info@studio.example.test",
    subject: "Mail without a Message-ID",
    text: "hello",
    occurredAt: "2026-09-15T08:00:00.000Z",
    attachments: [attachment()],
  };

  const first = insertInboundMessage(delivery);
  assert.equal(first.duplicate, false);
  db.prepare(`UPDATE threads SET unread = 0 WHERE id = ?`).run(first.threadId); // the operator has read it
  const threadBefore = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(first.threadId);
  const before = snapshot();

  // The Queue retry of the same delivery, arriving later.
  const retry = insertInboundMessage({ ...delivery, occurredAt: "2026-09-15T09:30:00.000Z" });

  assert.deepEqual(retry, { duplicate: true, matchedBy: "delivery-id", messageId: first.messageId, threadId: first.threadId });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(db.prepare(`SELECT * FROM threads WHERE id = ?`).get(first.threadId), threadBefore, "no unread flag or last_message_at bump");

  const row = db.prepare(`SELECT message_id, inbound_delivery_id, created_at FROM messages WHERE id = ?`).get(first.messageId);
  assert.deepEqual(row, { message_id: null, inbound_delivery_id: deliveryId, created_at: "2026-09-15T08:00:00.000Z" });
});

test("distinct deliveries of identical mail with no Message-ID are both kept", () => {
  const before = count("messages");
  const delivery = { from: "twice@example.com", to: "info@studio.example.test", subject: "Same mail twice", text: "same", occurredAt: new Date().toISOString() };
  const a = insertInboundMessage({ ...delivery, deliveryId: randomUUID() });
  const b = insertInboundMessage({ ...delivery, deliveryId: randomUUID() });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, false);
  assert.equal(count("messages"), before + 2);
});

test("the MIME Message-ID is stored unchanged beside the delivery id and still deduplicates a different delivery of the same message", () => {
  const deliveryId = randomUUID();
  const first = insertInboundMessage({
    deliveryId,
    from: "legacy@example.com",
    to: "sam@studio.example.test",
    subject: "Has a Message-ID",
    text: "hi",
    messageId: "<legacy-dedup-1@example.com>",
    occurredAt: new Date().toISOString(),
  });
  const row = db.prepare(`SELECT message_id, inbound_delivery_id FROM messages WHERE id = ?`).get(first.messageId);
  assert.deepEqual(row, { message_id: "<legacy-dedup-1@example.com>", inbound_delivery_id: deliveryId });

  const otherDelivery = insertInboundMessage({
    deliveryId: randomUUID(),
    from: "legacy@example.com",
    to: "sam@studio.example.test",
    subject: "Has a Message-ID",
    text: "hi (sender re-sent it)",
    messageId: "<legacy-dedup-1@example.com>",
    occurredAt: new Date().toISOString(),
  });
  assert.equal(otherDelivery.duplicate, true);
  assert.equal(otherDelivery.matchedBy, "message-id");

  const upperCased = insertInboundMessage({
    deliveryId: deliveryId.toUpperCase(),
    from: "legacy@example.com",
    to: "sam@studio.example.test",
    subject: "Has a Message-ID",
    text: "hi",
    occurredAt: new Date().toISOString(),
  });
  assert.equal(upperCased.matchedBy, "delivery-id");

  const legacyPayload = insertInboundMessage({ from: "old-worker@example.com", to: "info@studio.example.test", subject: "s", text: "t", occurredAt: new Date().toISOString() });
  assert.equal(db.prepare(`SELECT inbound_delivery_id FROM messages WHERE id = ?`).get(legacyPayload.messageId).inbound_delivery_id, null);
});

test("a duplicate delivery never produces a second Sam task or operator notification", async () => {
  drainAll();
  const delivery = { deliveryId: randomUUID(), from: "customer@example.com", to: "info@studio.example.test", subject: "Question", text: "Do you do audits?", occurredAt: new Date().toISOString() };
  const first = insertInboundMessage(delivery);

  const task = claimNextPendingTask();
  assert.equal(task.message_id, first.messageId);
  const sends = [];
  const notify = (id) =>
    sendNotificationForTask(id, {
      send: async (args) => {
        sends.push(args);
        return { outcome: "sent", messageId: "smtp-notify-1" };
      },
    });
  await processTask(task, {
    analyze: async () => fakeAnalysis(),
    suggest: async () => fakeSuggestion(),
    notify,
  });
  assert.equal(sends.length, 1);

  assert.equal(insertInboundMessage(delivery).duplicate, true);
  assert.equal(count("agent_tasks", "message_id = ?", first.messageId), 1);
  assert.ok(!claimNextPendingTask(), "no second analysis task");
  assert.equal(nextPendingNotificationTaskId(), null, "no second notification pending");
  assert.equal(sends.length, 1);
});

test("POST /inbound stores the delivery id, answers a redelivery with the 2xx duplicate response, and refuses a malformed delivery id", async () => {
  const post = (payload) =>
    fetch(`${baseUrl}/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.INBOUND_API_TOKEN}` },
      body: JSON.stringify(payload),
    });
  const deliveryId = randomUUID();
  const payload = { deliveryId, from: "http@example.com", to: "info@studio.example.test", subject: "Over HTTP", text: "hello", occurredAt: new Date().toISOString() };

  const first = await post(payload);
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.ok, true);

  const again = await post(payload);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, duplicate: true, threadId: firstBody.threadId });
  assert.equal(count("messages", "inbound_delivery_id = ?", deliveryId), 1);

  const before = count("messages");
  for (const bad of ["not-a-uuid", 12345, null, ""]) {
    const res = await post({ ...payload, deliveryId: bad });
    assert.equal(res.status, 400, `deliveryId ${JSON.stringify(bad)} must be refused`);
  }
  assert.equal(count("messages"), before);

  const { deliveryId: _omitted, ...legacy } = payload;
  const legacyRes = await post({ ...legacy, subject: "From a pre-2C Worker" });
  assert.equal(legacyRes.status, 201, "a payload without a delivery id is still accepted");
});

test("end to end: the app commits but its response is lost; the Queue retry is recognised by delivery id, then the spool object is deleted -- one message, one Sam task", async () => {
  drainAll();
  const bucket = new FakeR2Bucket();
  const env = {
    MANAGED_ADDRESSES: process.env.MANAGED_ADDRESSES,
    ...WORKER_RESOURCES,
    TOOL_URL: "https://inbox.example.test/inbound",
    INBOUND_API_TOKEN: process.env.INBOUND_API_TOKEN,
    INBOUND_SPOOL: bucket,
  };
  const raw = [
    "From: Pat Example <pat@example.com>",
    "To: sam@studio.example.test",
    "Subject: No Message-ID here",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="E2E"',
    "",
    "--E2E",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello Sam, this mail has no Message-ID.",
    "--E2E",
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("attached notes").toString("base64"),
    "--E2E--",
    "",
  ].join("\r\n");

  const message = fakeEmailMessage({ to: "sam@studio.example.test", from: "bounce@mailer.example.com", raw });
  await emailWorker.email(message, env, {});
  assert.equal(message.rejection, null);
  const [key] = bucket.keys("pending/");
  const deliveryId = key.slice("pending/".length, -".eml".length);
  const receivedAt = bucket.objects.get(key).customMetadata["received-at"];
  const delivery = (attempts) => batchOf(DEFAULT_DELIVERY_QUEUE_NAME, [queueMessage(r2Event(key), { attempts })]);

  // Attempt 1: the app commits, but its answer never reaches the Worker.
  const lostResponse = async (url, init) => {
    const res = await fetch(new URL(new URL(url).pathname, baseUrl), init);
    await res.text();
    throw new TypeError("network connection lost before the response arrived");
  };
  const attempt1 = delivery(1);
  await handleQueueBatch(attempt1, env, { fetch: lostResponse });
  assert.equal(attempt1.messages[0].outcome, "retry");
  assert.ok(bucket.objects.has(key), "unacknowledged, so the spool object is kept");
  assert.equal(count("messages", "inbound_delivery_id = ?", deliveryId), 1);
  const afterCommit = snapshot();

  // Attempt 2: the Queue redelivers the same event.
  let answer;
  const recording = async (url, init) => {
    const res = await fetch(new URL(new URL(url).pathname, baseUrl), init);
    answer = { status: res.status, body: await res.clone().json() };
    return res;
  };
  const attempt2 = delivery(2);
  await handleQueueBatch(attempt2, env, { fetch: recording });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.duplicate, true);
  assert.equal(attempt2.messages[0].outcome, "ack");
  assert.ok(!bucket.objects.has(key), "deleted once positively acknowledged");
  assert.deepEqual(snapshot(), afterCommit);

  // A late duplicate event after deletion never reaches the app at all.
  const attempt3 = delivery(1);
  await handleQueueBatch(attempt3, env, { fetch: async () => assert.fail("must not reach the app") });
  assert.equal(attempt3.messages[0].outcome, "ack");

  const row = db.prepare(`SELECT id, message_id, from_email, envelope_from, to_email, created_at FROM messages WHERE inbound_delivery_id = ?`).get(deliveryId);
  assert.deepEqual(
    { ...row, id: undefined },
    { id: undefined, message_id: null, from_email: "pat@example.com", envelope_from: "bounce@mailer.example.com", to_email: "sam@studio.example.test", created_at: receivedAt },
  );
  assert.equal(count("attachments", "message_id = ?", row.id), 1);
  assert.equal(count("agent_tasks", "message_id = ?", row.id), 1);
});

test("end to end: duplicate reconciliation references racing the native R2 event still create one message and one Sam task", async () => {
  drainAll();
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const env = {
    MANAGED_ADDRESSES: process.env.MANAGED_ADDRESSES,
    ...WORKER_RESOURCES,
    TOOL_URL: "https://inbox.example.test/inbound",
    INBOUND_API_TOKEN: process.env.INBOUND_API_TOKEN,
    INBOUND_SPOOL: bucket,
    INBOUND_DELIVERY_QUEUE: queue,
  };
  const raw = [
    "From: Robin Example <robin@example.com>",
    "To: info@studio.example.test",
    "Subject: Reconciled without a Message-ID",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello, this mail has no Message-ID either.",
    "",
  ].join("\r\n");

  const message = fakeEmailMessage({ to: "info@studio.example.test", raw });
  await emailWorker.email(message, env, {});
  assert.equal(message.rejection, null);
  const [key] = bucket.keys("pending/");
  const deliveryId = key.slice("pending/".length, -".eml".length);

  // Its notification is slow or missing, and the hourly run 45 minutes after
  // upload is invoked twice: two references for the same object.
  const scheduledTime = bucket.objects.get(key).uploaded.getTime() + 45 * 60 * 1000;
  await emailWorker.scheduled({ cron: "0 * * * *", scheduledTime }, env, {});
  await emailWorker.scheduled({ cron: "0 * * * *", scheduledTime }, env, {});
  assert.equal(queue.sent.length, 2);
  const [firstReference, secondReference] = queue.sent.map((m) => m.body);

  const consume = async (body, attempts, fetchImpl) => {
    const batch = batchOf(DEFAULT_DELIVERY_QUEUE_NAME, [queueMessage(body, { attempts })]);
    await handleQueueBatch(batch, env, { fetch: fetchImpl });
    return batch.messages[0];
  };

  // First reference: the app commits, but its answer is lost.
  const lostResponse = async (url, init) => {
    const res = await fetch(new URL(new URL(url).pathname, baseUrl), init);
    await res.text();
    throw new TypeError("network connection lost before the response arrived");
  };
  assert.equal((await consume(firstReference, 1, lostResponse)).outcome, "retry");
  assert.equal(count("messages", "inbound_delivery_id = ?", deliveryId), 1);
  const afterCommit = snapshot();

  // Second reference, from the duplicate run: a 2xx duplicate, so the spool object is deleted.
  let status;
  const recording = async (url, init) => {
    const res = await fetch(new URL(new URL(url).pathname, baseUrl), init);
    status = res.status;
    return res;
  };
  assert.equal((await consume(secondReference, 1, recording)).outcome, "ack");
  assert.equal(status, 200);
  assert.ok(!bucket.objects.has(key));

  // The late native event and the retry of the first reference find nothing left to do.
  const noRequest = async () => assert.fail("must not reach the app");
  assert.equal((await consume(r2Event(key), 1, noRequest)).outcome, "ack");
  assert.equal((await consume(firstReference, 2, noRequest)).outcome, "ack");

  assert.deepEqual(snapshot(), afterCommit);
  const row = db.prepare(`SELECT id, message_id FROM messages WHERE inbound_delivery_id = ?`).get(deliveryId);
  assert.equal(row.message_id, null);
  assert.equal(count("agent_tasks", "message_id = ?", row.id), 1);
});

// --- Mailbox scope ------------------------------------------------------------
// Info and Sam are distinct managed inboxes. A delivery id identifies one SMTP
// delivery wherever it was sent; the MIME Message-ID fallback is scoped to the
// receiving mailbox, so one email addressed to both is two messages, while a
// retry or re-send to the same mailbox stays a duplicate.

const MAILBOXES = ["info@studio.example.test", "sam@studio.example.test"];
let scopeSeq = 0;

function scopedMail(to, overrides = {}) {
  scopeSeq += 1;
  return {
    from: `scope-sender-${scopeSeq}@example.com`,
    to,
    subject: `Mailbox scope ${scopeSeq}`,
    text: "hello",
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

const threadRow = (id) => db.prepare(`SELECT * FROM threads WHERE id = ?`).get(id);

for (const mailbox of MAILBOXES) {
  test(`the same deliveryId twice to ${mailbox} stores one message`, () => {
    const delivery = scopedMail(mailbox, { deliveryId: randomUUID(), messageId: `<scope-delivery-${randomUUID()}@example.com>` });
    const first = insertInboundMessage(delivery);
    const again = insertInboundMessage(delivery);

    assert.equal(first.duplicate, false);
    assert.deepEqual(again, { duplicate: true, matchedBy: "delivery-id", messageId: first.messageId, threadId: first.threadId });
    assert.equal(count("messages", "inbound_delivery_id = ?", delivery.deliveryId), 1);
  });

  test(`the same MIME Message-ID twice to ${mailbox} without a deliveryId stores one message`, () => {
    const mail = scopedMail(mailbox, { messageId: `<scope-legacy-${randomUUID()}@example.com>` });
    const first = insertInboundMessage(mail);
    const again = insertInboundMessage({ ...mail, text: "sent again" });

    assert.equal(first.duplicate, false);
    assert.deepEqual(again, { duplicate: true, matchedBy: "message-id", messageId: first.messageId, threadId: first.threadId });
    assert.equal(count("messages", "direction = 'inbound' AND message_id = ?", mail.messageId), 1);
  });
}

for (const variant of [
  { label: "as two separate SMTP deliveries (distinct delivery ids)", deliveryIds: true },
  { label: "from a Worker that sends no delivery id", deliveryIds: false },
]) {
  test(`the same MIME Message-ID once to Info and once to Sam stores two messages, one per mailbox, each with its own Sam task -- ${variant.label}`, () => {
    drainAll();
    const messageId = `<to-both-${randomUUID()}@example.com>`;
    const mail = { from: "partner@example.com", subject: "Proposal for Info and Sam", text: "Hi both", messageId, occurredAt: new Date().toISOString() };
    const ids = () => (variant.deliveryIds ? { deliveryId: randomUUID() } : {});

    const toInfo = insertInboundMessage({ ...mail, ...ids(), to: "info@studio.example.test" });
    const toSam = insertInboundMessage({ ...mail, ...ids(), to: "sam@studio.example.test" });

    assert.equal(toInfo.duplicate, false);
    assert.equal(toSam.duplicate, false, "the Sam copy is a legitimate second message, not a duplicate of the Info copy");
    assert.notEqual(toSam.messageId, toInfo.messageId);

    const rows = db
      .prepare(`SELECT id, to_email, message_id, thread_id FROM messages WHERE direction = 'inbound' AND message_id = ? ORDER BY id`)
      .all(messageId);
    assert.deepEqual(
      rows.map((r) => [r.id, r.to_email, r.message_id]),
      [[toInfo.messageId, "info@studio.example.test", messageId], [toSam.messageId, "sam@studio.example.test", messageId]],
      "both copies keep the original MIME Message-ID, each owned by its own mailbox",
    );
    assert.equal(threadRow(toInfo.threadId).mailbox_address, "info@studio.example.test");
    assert.equal(threadRow(toSam.threadId).mailbox_address, "sam@studio.example.test");

    // Each copy independently queued exactly one Sam task.
    assert.equal(count("agent_tasks", "message_id = ?", toInfo.messageId), 1);
    assert.equal(count("agent_tasks", "message_id = ?", toSam.messageId), 1);
  });
}

test("the Info and Sam copies of one email keep separate attachments and thread state, and a retry to one mailbox touches only that copy", () => {
  const messageId = `<to-both-attachments-${randomUUID()}@example.com>`;
  const mail = { from: "partner2@example.com", subject: "Contract draft", messageId, occurredAt: "2026-09-15T08:00:00.000Z" };
  const file = (filename, content) => ({ filename, contentType: "text/plain", sizeBytes: Buffer.byteLength(content), content: Buffer.from(content) });

  const infoCopy = insertInboundMessage({ ...mail, to: "info@studio.example.test", text: "info copy", attachments: [file("info.txt", "for info")] });
  const samCopy = insertInboundMessage({ ...mail, to: "sam@studio.example.test", text: "sam copy", attachments: [file("sam.txt", "for sam"), file("notes.txt", "sam notes")] });
  assert.notEqual(infoCopy.threadId, samCopy.threadId);

  const attachmentsOf = (id) => db.prepare(`SELECT filename, CAST(content AS TEXT) AS content FROM attachments WHERE message_id = ? ORDER BY id`).all(id);
  assert.deepEqual(attachmentsOf(infoCopy.messageId), [{ filename: "info.txt", content: "for info" }]);
  assert.deepEqual(attachmentsOf(samCopy.messageId), [{ filename: "sam.txt", content: "for sam" }, { filename: "notes.txt", content: "sam notes" }]);

  // The operator has read the Sam copy only.
  db.prepare(`UPDATE threads SET unread = 0 WHERE id = ?`).run(samCopy.threadId);
  const infoThreadBefore = threadRow(infoCopy.threadId);
  const samThreadBefore = threadRow(samCopy.threadId);
  assert.deepEqual([infoThreadBefore.unread, samThreadBefore.unread], [1, 0]);
  const before = snapshot();

  // A later re-send to Info (recipient case differs; stored mailbox is normalized)
  // is a duplicate of the Info copy only, and changes nothing anywhere.
  const retry = insertInboundMessage({ ...mail, to: "Info@Studio.Example.Test", text: "info copy", occurredAt: "2026-09-15T09:30:00.000Z" });
  assert.deepEqual(retry, { duplicate: true, matchedBy: "message-id", messageId: infoCopy.messageId, threadId: infoCopy.threadId });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(threadRow(infoCopy.threadId), infoThreadBefore);
  assert.deepEqual(threadRow(samCopy.threadId), samThreadBefore);
  assert.deepEqual(attachmentsOf(samCopy.messageId).map((a) => a.filename), ["sam.txt", "notes.txt"]);
});

test("POST /inbound: one Message-ID to Info and to Sam is two 201s; a repeat to either mailbox is that mailbox's own 200 duplicate", async () => {
  const post = (payload) =>
    fetch(`${baseUrl}/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.INBOUND_API_TOKEN}` },
      body: JSON.stringify(payload),
    });
  const messageId = `<http-to-both-${randomUUID()}@example.com>`;
  const base = { from: "http-both@example.com", subject: "Over HTTP to both", text: "hello", messageId, occurredAt: new Date().toISOString() };

  const info = await post({ ...base, to: "info@studio.example.test", deliveryId: randomUUID() });
  const sam = await post({ ...base, to: "sam@studio.example.test", deliveryId: randomUUID() });
  assert.deepEqual([info.status, sam.status], [201, 201]);
  const infoBody = await info.json();
  const samBody = await sam.json();
  assert.notEqual(infoBody.threadId, samBody.threadId);

  const infoAgain = await post({ ...base, to: "info@studio.example.test" });
  const samAgain = await post({ ...base, to: "sam@studio.example.test" });
  assert.equal(infoAgain.status, 200);
  assert.deepEqual(await infoAgain.json(), { ok: true, duplicate: true, threadId: infoBody.threadId });
  assert.equal(samAgain.status, 200);
  assert.deepEqual(await samAgain.json(), { ok: true, duplicate: true, threadId: samBody.threadId });

  assert.equal(count("messages", "direction = 'inbound' AND message_id = ?", messageId), 2);
});
