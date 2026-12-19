// Phase 2C hardening: the hourly scheduled() reconciliation safety net for
// stranded pending/ objects, and how the delivery and dead-letter consumers
// handle its references (worker/inbound.js + worker/spool.js). R2, Queues and
// the network are fakes (test/cloudflare-fakes.js); nothing needs a live
// Cloudflare resource. End-to-end idempotency against the real app is in
// test/inbound-delivery-idempotency.test.js.
import {
  SPOOL_BUCKET_NAME as DEFAULT_SPOOL_BUCKET_NAME,
  DELIVERY_QUEUE_NAME as DEFAULT_DELIVERY_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME as DEFAULT_DEAD_LETTER_QUEUE_NAME,
  WORKER_RESOURCES,
} from "./cloudflare-fakes.js";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import emailWorker, { handleQueueBatch, handleScheduled } from "../worker/inbound.js";
import {
  RECONCILE_INTERVAL_MS,
  RECONCILE_MAX_LIST_PAGES,
  RECONCILE_MAX_PER_RUN,
  RECONCILE_MESSAGE_KIND,
  RECONCILE_REPEAT_MS,
  RECONCILE_STALE_AFTER_MS,
} from "../worker/spool.js";
import { FakeQueueProducer, FakeR2Bucket, batchOf, fakeEmailMessage, jsonResponse, queueMessage, r2Event } from "./cloudflare-fakes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TOKEN = "t".repeat(40);
const TOOL_URL = "https://mail-inbound.example.test/inbound";
// Since the Phase 2C closeout the same hourly run also retries dead-letter
// operator alerts (covered in test/worker-dead-letter-alert.test.js). These
// tests answer those alerts and record every request, so they can still prove
// that nothing on the reconciliation path delivers dead/ mail to /inbound.
const ALERT_URL = "https://mail-inbound.example.test/internal/inbound-alert";
const appRequests = [];
const CRON = "0 * * * *";
// An hourly cron slot; runs in these tests are scheduled relative to it.
const RUN_AT = Date.parse("2026-09-15T12:00:00.000Z");

// Distinctive content that must never appear in a log line or a Queue message.
const SECRET_SUBJECT = "Acquisition terms 7731";
const SECRET_BODY = "Project codename BLUEHERON";
const SENDER = "jane.private@example.com";

const originalConsole = { log: console.log, warn: console.warn, error: console.error };
afterEach(() => {
  Object.assign(console, originalConsole);
});

function captureConsole() {
  const lines = [];
  for (const level of ["log", "warn", "error"]) {
    console[level] = (...args) => lines.push({ level, text: args.map(String).join(" ") });
  }
  return lines;
}

function workerEnv(bucket, queue, overrides = {}) {
  return {
    MANAGED_ADDRESSES: "info@studio.example.test,sam@studio.example.test",
    ...WORKER_RESOURCES,
    TOOL_URL,
    INBOUND_API_TOKEN: TOKEN,
    INBOUND_SPOOL: bucket,
    INBOUND_DELIVERY_QUEUE: queue,
    ...overrides,
  };
}

function mime(n) {
  return [`From: Jane <${SENDER}>`, "To: info@studio.example.test", `Subject: ${SECRET_SUBJECT} #${n}`, "Content-Type: text/plain; charset=utf-8", "", SECRET_BODY, ""].join("\r\n");
}

const deliveryIdOf = (key) => key.slice("pending/".length, -".eml".length);

/** Spools a message through the real email() handler, then sets its upload time to `ageMs` before RUN_AT. */
async function spoolAged(bucket, ageMs, n = 0) {
  const before = new Set(bucket.keys("pending/"));
  const message = fakeEmailMessage({ raw: mime(n) });
  await emailWorker.email(message, workerEnv(bucket, new FakeQueueProducer()), {});
  assert.equal(message.rejection, null);
  const [key] = bucket.keys("pending/").filter((k) => !before.has(k));
  bucket.objects.get(key).uploaded = new Date(RUN_AT - ageMs);
  return key;
}

/** Answers dead-letter alerts; any other request is recorded and refused. */
async function alertOnly(url) {
  appRequests.push(url);
  return url === ALERT_URL ? jsonResponse(200, { ok: true }) : new Response("unexpected request to the app", { status: 500 });
}

function reconcile(bucket, queue, scheduledTime = RUN_AT) {
  return handleScheduled({ type: "scheduled", cron: CRON, scheduledTime }, workerEnv(bucket, queue), { fetch: alertOnly });
}

const pendingListCalls = (bucket) => bucket.listCalls.filter((call) => call.prefix === "pending/");

async function consume(queueName, bucket, queue, body, { attempts = 1, fetch } = {}) {
  const msg = queueMessage(body, { attempts });
  const noRequest = alertOnly;
  await handleQueueBatch(batchOf(queueName, [msg]), workerEnv(bucket, queue), { fetch: fetch ?? noRequest });
  return msg;
}

test("worker/wrangler.example.jsonc runs reconciliation hourly and binds a producer for the existing delivery queue", () => {
  const text = readFileSync(join(__dirname, "..", "worker", "wrangler.example.jsonc"), "utf8");
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  assert.deepEqual(config.triggers, { crons: [CRON] });
  assert.equal(RECONCILE_INTERVAL_MS, HOUR, "the due-window arithmetic assumes the hourly cron");
  assert.deepEqual(config.queues.producers, [{ binding: "INBOUND_DELIVERY_QUEUE", queue: DEFAULT_DELIVERY_QUEUE_NAME }]);
  assert.ok(RECONCILE_STALE_AFTER_MS >= 15 * MINUTE && RECONCILE_STALE_AFTER_MS <= 30 * MINUTE);
  assert.equal(RECONCILE_REPEAT_MS, 24 * HOUR);
});

test("reconciliation leaves pending objects younger than the stale threshold to the normal R2 notification path", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  await spoolAged(bucket, 0, 0);
  await spoolAged(bucket, RECONCILE_STALE_AFTER_MS - MINUTE, 1);

  const result = await reconcile(bucket, queue);

  assert.equal(result.scanned, 2);
  assert.equal(result.stale, 0);
  assert.deepEqual(result.referenced, []);
  assert.deepEqual(queue.sent, []);
});

test("a stale pending object is re-queued as a reference, and the object itself is only listed -- never read, rewritten or deleted", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);
  const before = structuredClone(bucket.objects.get(key));
  bucket.ops.length = 0;

  const result = await reconcile(bucket, queue);

  assert.deepEqual(result.referenced, [deliveryIdOf(key)]);
  assert.deepEqual(queue.sent.map((m) => m.body), [{ kind: RECONCILE_MESSAGE_KIND, bucket: DEFAULT_SPOOL_BUCKET_NAME, key }]);
  assert.deepEqual(bucket.ops.filter(([, k]) => k.startsWith("pending/")), [["list", "pending/"]]);
  assert.ok(bucket.ops.every(([op]) => op === "list"), "with nothing dead-lettered, the whole cron run only lists");
  assert.deepEqual(bucket.objects.get(key), before);
});

test("reconciliation re-queues only pending/: dead/ mail is never re-queued, delivered, read or resurrected (the alert pass lists its metadata only), and stray pending keys are ignored", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);

  const deadId = "0b7c5f0e-7e0b-4a55-9d4a-2f1d1f6c9a10";
  await bucket.put(`dead/${deadId}.eml`, new TextEncoder().encode(mime(9)), { customMetadata: { "delivery-id": deadId } });
  await bucket.put("pending/not-a-delivery-id.eml", new TextEncoder().encode("stray"));
  bucket.objects.get(`dead/${deadId}.eml`).uploaded = new Date(RUN_AT - 45 * MINUTE);
  bucket.objects.get("pending/not-a-delivery-id.eml").uploaded = new Date(RUN_AT - 45 * MINUTE);
  bucket.ops.length = 0;
  appRequests.length = 0;

  // +0 h and +24 h are the due windows for anything uploaded 45 minutes
  // before RUN_AT -- the dead/ object and the stray key included, had they
  // been eligible. The pending object is correctly referenced in both.
  for (const offset of [0, HOUR, 24 * HOUR]) await reconcile(bucket, queue, RUN_AT + offset);

  assert.deepEqual(queue.sent.map((m) => m.body.key), [key, key]);
  assert.ok(bucket.listCalls.every((call) => ["pending/", "dead-alerted/", "dead/"].includes(call.prefix)));
  assert.ok(!bucket.ops.some(([op, k]) => op !== "list" && k.startsWith("dead/")), "dead/ is never read, rewritten or deleted");
  assert.ok(bucket.ops.every(([op, k]) => op === "list" || (op === "put" && k === `dead-alerted/${deadId}`)), "the only write is the alert marker");
  assert.deepEqual(appRequests, [ALERT_URL], "one operator alert for the dead letter, never a delivery to /inbound");
  assert.ok(bucket.objects.has(`dead/${deadId}.eml`));
  assert.ok(!bucket.objects.has(`pending/${deadId}.eml`));
});

test("a reconciliation Queue message is only a small reference: no raw MIME, headers, or metadata", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  await spoolAged(bucket, 45 * MINUTE);

  await reconcile(bucket, queue);

  const [message] = queue.sent;
  assert.deepEqual(Object.keys(message.body).sort(), ["bucket", "key", "kind"]);
  assert.equal(message.contentType, "json");
  const serialized = JSON.stringify(message.body);
  assert.ok(serialized.length < 200, `reference is ${serialized.length} bytes`);
  for (const content of [SECRET_SUBJECT, SECRET_BODY, SENDER, "received-at", "sha256"]) {
    assert.ok(!serialized.includes(content), `reference must not carry ${content}`);
  }
});

test("native R2 events and reconciliation references go through the same delivery path to the same /inbound payload", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);
  const payloads = [];
  const fetch = async (url, init) => {
    payloads.push(JSON.parse(init.body));
    return payloads.length === 1 ? new Response("unavailable", { status: 503 }) : jsonResponse(201, { ok: true, threadId: 4 });
  };

  const native = await consume(DEFAULT_DELIVERY_QUEUE_NAME, bucket, queue, r2Event(key), { fetch });
  assert.equal(native.outcome, "retry");
  assert.ok(bucket.objects.has(key));

  await reconcile(bucket, queue);
  const reference = await consume(DEFAULT_DELIVERY_QUEUE_NAME, bucket, queue, queue.sent[0].body, { fetch });
  assert.equal(reference.outcome, "ack");
  assert.ok(!bucket.objects.has(key));

  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[1], payloads[0]);
  assert.equal(payloads[0].deliveryId, deliveryIdOf(key));
  assert.equal(queue.sent.length, 1, "consuming never produces further queue messages");
});

test("a reference or event for an object that is already gone is an idempotent success: acked, not retried, no dead letter, no warning", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = "pending/6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f.eml";
  const lines = captureConsole();

  const outcomes = [];
  for (const body of [{ kind: RECONCILE_MESSAGE_KIND, bucket: DEFAULT_SPOOL_BUCKET_NAME, key }, r2Event(key)]) {
    for (const queueName of [DEFAULT_DELIVERY_QUEUE_NAME, DEFAULT_DEAD_LETTER_QUEUE_NAME]) {
      outcomes.push(await consume(queueName, bucket, queue, body, { attempts: 3 }));
    }
  }
  Object.assign(console, originalConsole);

  assert.deepEqual(outcomes.map((m) => [m.outcome, m.delaySeconds]), Array(4).fill(["ack", undefined]));
  assert.deepEqual(bucket.keys(), []);
  assert.equal(bucket.count("put"), 0);
  assert.deepEqual(lines.filter((line) => line.level !== "log"), []);
});

test("hourly runs reference a still-pending object once when it first goes stale and then at most once a day -- never every hour", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  captureConsole();
  const key = await spoolAged(bucket, 10 * MINUTE); // uploaded 11:50 UTC

  const hoursWithReference = [];
  for (let hour = 0; hour <= 72; hour += 1) {
    const before = queue.sent.length;
    await reconcile(bucket, queue, RUN_AT + hour * HOUR);
    if (queue.sent.length > before) hoursWithReference.push(hour);
  }

  // 13:00 is the first run with the object 30+ minutes old; then one run a day.
  assert.deepEqual(hoursWithReference, [1, 25, 49]);
  assert.ok(queue.sent.every((m) => m.body.key === key));
});

test("a duplicate run in the same hour re-queues the same reference again, but each object at most once per run", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);

  await reconcile(bucket, queue);
  await reconcile(bucket, queue);

  assert.deepEqual(queue.sent.map((m) => m.body.key), [key, key]);
  assert.deepEqual(queue.batches, [1, 1]);
});

test("cron work is bounded: at most RECONCILE_MAX_PER_RUN references in one sendBatch, and at most RECONCILE_MAX_LIST_PAGES listing pages", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  for (let i = 0; i < RECONCILE_MAX_PER_RUN + 30; i += 1) await spoolAged(bucket, 45 * MINUTE, i);

  const capped = await reconcile(bucket, queue);
  assert.equal(capped.capped, true);
  assert.deepEqual(queue.batches, [RECONCILE_MAX_PER_RUN]);
  assert.equal(new Set(queue.sent.map((m) => m.body.key)).size, RECONCILE_MAX_PER_RUN);

  const big = new FakeR2Bucket();
  big.maxListPageSize = 2;
  for (let i = 0; i < 2 * RECONCILE_MAX_LIST_PAGES + 3; i += 1) await spoolAged(big, 0, i);
  const paged = await reconcile(big, new FakeQueueProducer());
  assert.equal(pendingListCalls(big).length, RECONCILE_MAX_LIST_PAGES);
  assert.equal(paged.scanned, 2 * RECONCILE_MAX_LIST_PAGES);
  assert.equal(paged.listingIncomplete, true);
});

test("listing follows R2 pagination cursors, so due objects on later pages are found", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  bucket.maxListPageSize = 2;
  const queue = new FakeQueueProducer();
  for (let i = 0; i < 5; i += 1) await spoolAged(bucket, 0, i);
  const due = [];
  for (let i = 0; i < 3; i += 1) due.push(await spoolAged(bucket, 45 * MINUTE, 10 + i));

  const result = await reconcile(bucket, queue);

  assert.equal(result.pages, 4);
  assert.equal(result.listingIncomplete, false);
  assert.deepEqual(pendingListCalls(bucket).map((c) => c.cursor), [undefined, "2", "4", "6"]);
  assert.deepEqual(new Set(queue.sent.map((m) => m.body.key)), new Set(due));
});

test("normal R2-event delivery is unchanged, and a delivered object is never referenced by a later reconciliation run", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);

  const msg = await consume(DEFAULT_DELIVERY_QUEUE_NAME, bucket, queue, r2Event(key), { fetch: async () => jsonResponse(201, { ok: true, threadId: 1 }) });
  assert.equal(msg.outcome, "ack");
  assert.ok(!bucket.objects.has(key));

  const result = await reconcile(bucket, queue);
  assert.equal(result.scanned, 0);
  assert.deepEqual(queue.sent, []);
});

test("DLQ semantics are unchanged: an exhausted reconciliation reference moves the exact bytes to dead/, and later runs never bring it back", async () => {
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);
  const original = bucket.objects.get(key).bytes;
  await reconcile(bucket, queue);

  const exhausted = await consume(DEFAULT_DEAD_LETTER_QUEUE_NAME, bucket, queue, queue.sent[0].body, { attempts: 21 });

  assert.equal(exhausted.outcome, "ack");
  assert.ok(!bucket.objects.has(key));
  const dead = bucket.objects.get(`dead/${deliveryIdOf(key)}.eml`);
  assert.ok(Buffer.from(dead.bytes).equals(Buffer.from(original)));
  assert.equal(dead.customMetadata["dead-letter-reason"], "retries-exhausted");

  for (const offset of [HOUR, 24 * HOUR, 48 * HOUR]) await reconcile(bucket, queue, RUN_AT + offset);
  assert.equal(queue.sent.length, 1);
  assert.deepEqual(bucket.keys("pending/"), []);
});

test("a failed reconciliation run changes nothing, is logged, and is reported as failed", async () => {
  const lines = captureConsole();
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const key = await spoolAged(bucket, 45 * MINUTE);
  const before = structuredClone(bucket.objects.get(key));

  bucket.failList = true;
  await assert.rejects(reconcile(bucket, queue), /simulated R2 list failure/);
  bucket.failList = false;
  queue.failSend = true;
  await assert.rejects(reconcile(bucket, queue), /simulated Queue send failure/);
  await assert.rejects(
    emailWorker.scheduled({ cron: CRON, scheduledTime: RUN_AT }, workerEnv(bucket, undefined), {}),
    /producer binding is not configured/,
  );

  assert.deepEqual(queue.sent, []);
  assert.deepEqual(bucket.objects.get(key), before);
  assert.equal(lines.filter((l) => l.level === "error" && l.text.startsWith("reconcile: run failed")).length, 3);
});

test("no mail content, sender address, or credential is logged or queued anywhere along the reconciliation path", async () => {
  const lines = captureConsole();
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const delivered = await spoolAged(bucket, 45 * MINUTE, 1);
  const exhausted = await spoolAged(bucket, 45 * MINUTE, 2);
  let requests = 0;
  const fetch = async () => (++requests === 1 ? new Response("unavailable", { status: 503 }) : jsonResponse(201, { ok: true, threadId: 1 }));

  await reconcile(bucket, queue);
  const references = queue.sent.map((m) => m.body);
  for (const body of references.filter((b) => b.key === delivered)) {
    await consume(DEFAULT_DELIVERY_QUEUE_NAME, bucket, queue, body, { fetch });
    await consume(DEFAULT_DELIVERY_QUEUE_NAME, bucket, queue, body, { attempts: 2, fetch });
  }
  await consume(DEFAULT_DEAD_LETTER_QUEUE_NAME, bucket, queue, references.find((b) => b.key === exhausted), { attempts: 21 });
  await reconcile(bucket, queue, RUN_AT + HOUR);
  Object.assign(console, originalConsole);

  const logged = lines.map((l) => l.text).join("\n");
  const queued = JSON.stringify(queue.sent);
  assert.match(logged, /reconcile: scanned 2 pending object\(s\), 2 stale, re-queued 2/);
  for (const secret of [SECRET_SUBJECT, SECRET_BODY, SENDER, TOKEN]) {
    assert.ok(!logged.includes(secret), `logs must not contain "${secret}"`);
    assert.ok(!queued.includes(secret), `queue messages must not contain "${secret}"`);
  }
});
