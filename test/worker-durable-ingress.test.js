// Phase 2C: the durable inbound path inside the Cloudflare Worker -- email()
// spooling raw MIME to R2, the delivery Queue consumer, and the dead-letter
// consumer (worker/inbound.js + worker/spool.js). R2, Queues, the Email
// Workers message and the network are fakes (test/cloudflare-fakes.js);
// nothing here needs a live Cloudflare resource. The app side of idempotency
// is covered in test/inbound-delivery-idempotency.test.js.
import {
  SPOOL_BUCKET_NAME as DEFAULT_SPOOL_BUCKET_NAME,
  DELIVERY_QUEUE_NAME as DEFAULT_DELIVERY_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME as DEFAULT_DEAD_LETTER_QUEUE_NAME,
  WORKER_RESOURCES,
} from "./cloudflare-fakes.js";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import emailWorker, { handleQueueBatch, parseEmail } from "../worker/inbound.js";
import {
  RETRY_MAX_SECONDS,
  classifyDeliveryResponse,
  retryDelaySeconds,
} from "../worker/spool.js";
import { FakeR2Bucket, batchOf, fakeEmailMessage, jsonResponse, queueMessage, r2Event } from "./cloudflare-fakes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CRLF = "\r\n";
const TOKEN = "t".repeat(40);
const TOOL_URL = "https://mail-inbound.example.test/inbound";
// Dead-letter operator alerts (test/worker-dead-letter-alert.test.js) go to the
// same origin. The fakes below answer them separately, so `calls` keeps
// counting only deliveries to /inbound.
const ALERT_URL = "https://mail-inbound.example.test/internal/inbound-alert";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0xfe, 0x0a]);

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function workerEnv(bucket, overrides = {}) {
  return {
    MANAGED_ADDRESSES: "info@studio.example.test,sam@studio.example.test",
    ...WORKER_RESOURCES,
    TOOL_URL,
    INBOUND_API_TOKEN: TOKEN,
    INBOUND_SPOOL: bucket,
    ...overrides,
  };
}

function sampleMime({ messageId = "<quote-1@example.com>" } = {}) {
  const boundary = "PHASE2C-BOUNDARY";
  const headers = [
    'From: "Jane Doe" <jane@example.com>',
    "To: info@studio.example.test",
    "Subject: Quote request",
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    "In-Reply-To: <earlier@example.com>",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  return (
    headers.join(CRLF) + CRLF + CRLF
    + `--${boundary}${CRLF}Content-Type: text/plain; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}`
    + `Could you send a quote? Caf=C3=A9 =F0=9F=91=8B${CRLF}`
    + `--${boundary}${CRLF}Content-Type: application/pdf; name="quote.pdf"${CRLF}`
    + `Content-Disposition: attachment; filename="quote.pdf"${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}`
    + `${PDF_BYTES.toString("base64")}${CRLF}--${boundary}--${CRLF}`
  );
}

/** Raw bytes that are not valid UTF-8 (an 8bit Latin-1 body): any decode/re-encode on the storage path would change them. */
function nonUtf8Mime() {
  return Buffer.concat([
    Buffer.from(
      ["From: legacy@example.com", "To: info@studio.example.test", "Subject: 8bit body", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: 8bit", "", "Caf"].join(CRLF),
    ),
    Buffer.from([0xe9, 0x20, 0xff, 0xfe, 0x00, 0x0d, 0x0a]),
  ]);
}

/** Runs a message through the real email() handler and returns the spool object it created. */
async function spoolOne(bucket, raw, { env, ...messageOptions } = {}) {
  const before = new Set(bucket.keys("pending/"));
  const message = fakeEmailMessage({ raw, ...messageOptions });
  await emailWorker.email(message, env || workerEnv(bucket), {});
  assert.equal(message.rejection, null, "a valid message must not be rejected");
  const created = bucket.keys("pending/").filter((k) => !before.has(k));
  assert.equal(created.length, 1, "exactly one spool object per accepted message");
  const key = created[0];
  return { key, deliveryId: key.slice("pending/".length, -".eml".length), message };
}

function fakeTool(respond) {
  const calls = [];
  const alertCalls = [];
  return {
    calls,
    alertCalls,
    fetch: async (url, init) => {
      if (url === ALERT_URL) {
        alertCalls.push(JSON.parse(init.body));
        return jsonResponse(200, { ok: true });
      }
      const call = { url, init, payload: JSON.parse(init.body) };
      calls.push(call);
      return respond(call, calls.length);
    },
  };
}

async function deliver(bucket, messages, fetch, envOverrides) {
  await handleQueueBatch(batchOf(DEFAULT_DELIVERY_QUEUE_NAME, messages), workerEnv(bucket, envOverrides), { fetch });
}

async function deadLetter(bucket, messages) {
  const requests = [];
  const fetch = async (url) => {
    requests.push(url);
    return url === ALERT_URL ? jsonResponse(200, { ok: true }) : new Response("unexpected", { status: 500 });
  };
  await handleQueueBatch(batchOf(DEFAULT_DEAD_LETTER_QUEUE_NAME, messages), workerEnv(bucket), { fetch });
  assert.ok(requests.every((url) => url === ALERT_URL), "the dead-letter consumer must never deliver into the inbox");
  return requests;
}

function sameBytes(a, b) {
  return Buffer.from(a).equals(Buffer.from(b));
}

// --- Email ingress ----------------------------------------------------------

test("an unmanaged recipient is still rejected immediately, before its raw stream is read or anything is stored", async () => {
  const bucket = new FakeR2Bucket();
  const message = fakeEmailMessage({ to: "random@studio.example.test", raw: sampleMime() });
  await emailWorker.email(message, workerEnv(bucket), {});
  assert.equal(message.rejection, "address not accepted");
  assert.equal(message.rawReads, 0);
  assert.deepEqual(bucket.ops, []);
});

test("oversized mail is still rejected before durable storage (by declared rawSize, and by actual length)", async () => {
  const bucket = new FakeR2Bucket();

  const declared = fakeEmailMessage({ raw: sampleMime(), rawSize: 16 * 1024 * 1024 });
  await emailWorker.email(declared, workerEnv(bucket), {});
  assert.equal(declared.rejection, "message too large");
  assert.equal(declared.rawReads, 0);

  const understated = fakeEmailMessage({ raw: new Uint8Array(15 * 1024 * 1024 + 1), rawSize: 10 });
  await emailWorker.email(understated, workerEnv(bucket), {});
  assert.equal(understated.rejection, "message too large");

  assert.deepEqual(bucket.ops, [], "nothing may be written for a rejected message");
});

test("a valid message is stored in R2 as the exact raw bytes, read from the stream exactly once", async () => {
  const bucket = new FakeR2Bucket();
  const raw = nonUtf8Mime();
  const { key, message } = await spoolOne(bucket, raw);

  assert.match(key, /^pending\/[0-9a-f-]{36}\.eml$/);
  const stored = bucket.objects.get(key);
  assert.ok(sameBytes(stored.bytes, raw), "stored bytes must be byte-for-byte identical, including non-UTF-8 bytes");
  assert.equal(stored.httpMetadata.contentType, "message/rfc822");
  assert.equal(message.rawReads, 1);
});

test("spooling does not depend on the VPS: no request is made during the email event, even with the tool unconfigured", async () => {
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("VPS unreachable");
  };
  const bucket = new FakeR2Bucket();
  const env = workerEnv(bucket, { TOOL_URL: undefined, INBOUND_API_TOKEN: undefined });
  const { key } = await spoolOne(bucket, sampleMime(), { env });

  assert.equal(fetchCalls, 0);
  assert.ok(bucket.objects.has(key));
});

test("spool metadata carries a stable delivery id, the envelope, the original receipt time, size and hash -- and no credentials", async () => {
  const bucket = new FakeR2Bucket();
  const raw = Buffer.from(sampleMime());
  const before = Date.now();
  const { key, deliveryId } = await spoolOne(bucket, raw, { to: "Sam@Studio.Example.Test", from: "010f01a0-bounce@relay-east.example.test" });
  const after = Date.now();

  const meta = bucket.objects.get(key).customMetadata;
  assert.match(deliveryId, UUID_V4_RE);
  assert.equal(meta["delivery-id"], deliveryId);
  assert.equal(meta.recipient, "sam@studio.example.test");
  assert.equal(meta["envelope-from"], "010f01a0-bounce@relay-east.example.test");
  const receivedAt = Date.parse(meta["received-at"]);
  assert.ok(receivedAt >= before && receivedAt <= after, "received-at is captured at ingress");
  assert.equal(meta["raw-size"], String(raw.byteLength));
  assert.equal(meta.sha256, createHash("sha256").update(raw).digest("hex"));
  for (const value of Object.values(meta)) {
    assert.ok(!value.includes(TOKEN), "no credential may be stored in object metadata");
  }
});

test("separate SMTP deliveries of identical mail receive separate delivery ids and separate spool objects", async () => {
  const bucket = new FakeR2Bucket();
  const first = await spoolOne(bucket, sampleMime());
  const second = await spoolOne(bucket, sampleMime());
  assert.notEqual(first.deliveryId, second.deliveryId);
  assert.equal(bucket.keys("pending/").length, 2);
});

test("if R2 cannot durably store the message, the email is rejected (never silently accepted) and no CC is sent", async () => {
  const bucket = new FakeR2Bucket();
  bucket.failPut = () => true;
  const message = fakeEmailMessage({ raw: sampleMime() });
  await emailWorker.email(message, workerEnv(bucket, { CC_ADDRESS: "copy@example.com" }), {});

  assert.equal(message.rejection, "message could not be stored");
  assert.equal(bucket.count("put"), 3, "bounded in-invocation retries before giving up");
  assert.deepEqual(bucket.keys(), []);
  assert.deepEqual(message.forwarded, []);
});

test("a put that committed but lost its response is confirmed by head() and accepted, not rejected", async () => {
  const bucket = new FakeR2Bucket();
  bucket.lostPutResponses = 1;
  const { key } = await spoolOne(bucket, sampleMime());
  assert.equal(bucket.count("put"), 1, "no second write once the first is confirmed");
  assert.ok(bucket.objects.has(key));
});

test("inbound delivery spools but cannot forward an email, even with a legacy forwarding option", async () => {
  const bucket = new FakeR2Bucket();
  const message = fakeEmailMessage({ raw: sampleMime() });
  await emailWorker.email(message, workerEnv(bucket, { CC_ADDRESS: "copy@example.com" }), {});
  assert.equal(message.rejection, null);
  assert.deepEqual(message.forwarded, []);
  assert.equal(bucket.keys("pending/").length, 1);
});

// --- Delivery consumer --------------------------------------------------------

test("the consumer rebuilds the /inbound payload from the stored bytes with the delivery id and original receipt time, and deletes the spool object only after the app acknowledges", async () => {
  const bucket = new FakeR2Bucket();
  const raw = sampleMime();
  const { key, deliveryId } = await spoolOne(bucket, raw, { from: "bounce-9@ses.example.com" });
  // As if this message was received hours before this delivery attempt.
  bucket.objects.get(key).customMetadata["received-at"] = "2026-09-14T23:59:00.000Z";

  const tool = fakeTool(() => {
    assert.ok(bucket.objects.has(key), "the spool object must still exist while the app is processing");
    return jsonResponse(201, { ok: true, threadId: 1 });
  });
  const msg = queueMessage(r2Event(key));
  await deliver(bucket, [msg], tool.fetch);

  assert.equal(tool.calls.length, 1);
  const { url, init, payload } = tool.calls[0];
  assert.equal(url, TOOL_URL);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(init.redirect, "manual");

  const parsed = parseEmail(raw);
  assert.deepEqual(payload, {
    deliveryId,
    from: "jane@example.com",
    fromName: "Jane Doe",
    envelopeFrom: "bounce-9@ses.example.com",
    to: "info@studio.example.test",
    subject: "Quote request",
    text: parsed.text,
    messageId: "<quote-1@example.com>",
    inReplyTo: "<earlier@example.com>",
    occurredAt: "2026-09-14T23:59:00.000Z",
    attachments: parsed.attachments,
  });
  assert.equal(payload.text, "Could you send a quote? Café \u{1F44B}");
  assert.ok(sameBytes(Buffer.from(payload.attachments[0].contentBase64, "base64"), PDF_BYTES));

  assert.equal(msg.outcome, "ack");
  assert.ok(!bucket.objects.has(key));
  assert.ok(bucket.opIndex("get", key) < bucket.opIndex("delete", key));
});

test("stored bytes that no longer match their recorded hash are dead-lettered, never parsed or delivered", async () => {
  const bucket = new FakeR2Bucket();
  const { key, deliveryId } = await spoolOne(bucket, sampleMime());
  const stored = bucket.objects.get(key);
  stored.bytes[stored.bytes.length - 3] ^= 0x01; // same size, different content

  const tool = fakeTool(() => assert.fail("a corrupted spool object must not be delivered"));
  const msg = queueMessage(r2Event(key));
  await deliver(bucket, [msg], tool.fetch);

  assert.equal(msg.outcome, "ack");
  const dead = bucket.objects.get(`dead/${deliveryId}.eml`);
  assert.equal(dead.customMetadata["dead-letter-reason"], "sha256-mismatch");
  assert.ok(sameBytes(dead.bytes, stored.bytes), "the dead-letter copy is exactly what was read");
});

test("network failure and timeout leave the spool object intact and retry with backoff", async () => {
  for (const error of [new TypeError("fetch failed: ECONNREFUSED"), new DOMException("The operation timed out.", "TimeoutError")]) {
    const bucket = new FakeR2Bucket();
    const { key } = await spoolOne(bucket, sampleMime());
    const tool = fakeTool(() => {
      throw error;
    });
    const msg = queueMessage(r2Event(key), { attempts: 1 });
    await deliver(bucket, [msg], tool.fetch);

    assert.equal(msg.outcome, "retry", `${error.name} must be retried`);
    assert.equal(msg.delaySeconds, 60);
    assert.ok(bucket.objects.has(key));
    assert.equal(bucket.count("delete"), 0);
  }
});

test("HTTP 5xx retains the spool object and retries; the next attempt sends the same delivery id and receipt time", async () => {
  const bucket = new FakeR2Bucket();
  const { key } = await spoolOne(bucket, sampleMime());
  const tool = fakeTool((call, n) => (n === 1 ? new Response("bad gateway", { status: 502 }) : jsonResponse(201, { ok: true, threadId: 7 })));

  const first = queueMessage(r2Event(key), { attempts: 1 });
  await deliver(bucket, [first], tool.fetch);
  assert.equal(first.outcome, "retry");
  assert.ok(bucket.objects.has(key));

  const second = queueMessage(r2Event(key), { attempts: 2 });
  await deliver(bucket, [second], tool.fetch);
  assert.equal(second.outcome, "ack");
  assert.ok(!bucket.objects.has(key));

  assert.deepEqual(tool.calls[1].payload, tool.calls[0].payload);
});

test("retry backoff is exponential from one minute and capped at one hour", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 72, 100, 10_000].map(retryDelaySeconds),
    [60, 120, 240, 480, 960, 1920, 3600, 3600, 3600, 3600, 3600],
  );
  for (const invalid of [0, -1, undefined, Number.NaN, 1.5]) {
    assert.equal(retryDelaySeconds(invalid), 60);
  }
  let previous = 0;
  for (let attempts = 1; attempts <= 200; attempts += 1) {
    const delay = retryDelaySeconds(attempts);
    assert.ok(delay >= previous && delay <= RETRY_MAX_SECONDS);
    previous = delay;
  }
});

test("worker/wrangler.example.jsonc wires the bucket, delivery queue and DLQ consistently, with a generous but bounded retry budget", () => {
  const text = readFileSync(join(__dirname, "..", "worker", "wrangler.example.jsonc"), "utf8");
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));

  assert.equal(config.main, "inbound.js");
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.r2_buckets, [{ binding: "INBOUND_SPOOL", bucket_name: DEFAULT_SPOOL_BUCKET_NAME }]);
  assert.equal(config.vars.SPOOL_BUCKET_NAME, DEFAULT_SPOOL_BUCKET_NAME);
  assert.equal(config.vars.DELIVERY_QUEUE_NAME, DEFAULT_DELIVERY_QUEUE_NAME);
  assert.equal(config.vars.DEAD_LETTER_QUEUE_NAME, DEFAULT_DEAD_LETTER_QUEUE_NAME);
  assert.ok(!("INBOUND_API_TOKEN" in config.vars) && !("CC_ADDRESS" in config.vars), "secrets never live in vars");
  assert.equal(config.send_email, undefined, "the Worker gains no send binding");

  const delivery = config.queues.consumers.find((c) => c.queue === DEFAULT_DELIVERY_QUEUE_NAME);
  assert.equal(delivery.dead_letter_queue, DEFAULT_DEAD_LETTER_QUEUE_NAME);
  const retryWindowSeconds = (maxRetries) => {
    let total = 0;
    for (let attempts = 1; attempts <= maxRetries; attempts += 1) total += retryDelaySeconds(attempts);
    return total;
  };

  // The committed default is the Workers Free profile: the whole retry
  // schedule must finish comfortably inside Free's platform-fixed 24 h queue
  // retention, so messages reach the DLQ instead of expiring.
  assert.equal(delivery.max_retries, 20);
  assert.ok(retryWindowSeconds(delivery.max_retries) <= 18 * 3600, "Free profile fits inside 24 h retention with margin");
  assert.ok(retryWindowSeconds(delivery.max_retries) >= 12 * 3600, "and still rides out a long VPS outage");

  // The documented Workers Paid profile: 72 retries inside a 7-day retention.
  const paidRetries = 72;
  assert.ok(paidRetries <= 100, "Cloudflare's documented per-message maximum is 100");
  assert.ok(retryWindowSeconds(paidRetries) <= 3 * 24 * 3600, "Paid profile fits inside 7-day retention with margin");

  const dlq = config.queues.consumers.find((c) => c.queue === DEFAULT_DEAD_LETTER_QUEUE_NAME);
  assert.ok(dlq, "the dead-letter queue has a consumer");
  assert.equal(dlq.dead_letter_queue, undefined);
});

test("HTTP classification: only an { ok: true } 2xx is an acknowledgement; 400/422 are permanent; everything else is retried", async () => {
  assert.equal(classifyDeliveryResponse(201, { ok: true, threadId: 1 }), "delivered");
  assert.equal(classifyDeliveryResponse(200, { ok: true, duplicate: true, threadId: 1 }), "delivered");
  assert.equal(classifyDeliveryResponse(200, null), "retry");
  assert.equal(classifyDeliveryResponse(200, { ok: false }), "retry");
  assert.equal(classifyDeliveryResponse(400, null), "rejected");
  assert.equal(classifyDeliveryResponse(422, null), "rejected");

  const retried = [
    () => new Response("unauthorized", { status: 401 }),
    () => new Response("forbidden", { status: 403 }),
    () => new Response("not found", { status: 404 }),
    () => new Response("method not allowed", { status: 405 }),
    () => new Response("timeout", { status: 408 }),
    () => new Response("too large", { status: 413 }),
    () => new Response("slow down", { status: 429 }),
    () => new Response("error", { status: 500 }),
    () => new Response("unavailable", { status: 503 }),
    () => new Response(null, { status: 302, headers: { location: "https://login.example.test/" } }),
    () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } }),
  ];
  for (const respond of retried) {
    const bucket = new FakeR2Bucket();
    const { key } = await spoolOne(bucket, sampleMime());
    const msg = queueMessage(r2Event(key));
    await deliver(bucket, [msg], fakeTool(respond).fetch);
    const status = respond().status;
    assert.equal(msg.outcome, "retry", `HTTP ${status} must be retried`);
    assert.ok(bucket.objects.has(key), `HTTP ${status} must keep the spool object`);
    assert.deepEqual(bucket.keys("dead/"), []);
  }
});

test("HTTP 400/422 (the app refused this exact message) dead-letters it immediately with the exact bytes -- never deletes it", async () => {
  for (const status of [400, 422]) {
    const bucket = new FakeR2Bucket();
    const { key, deliveryId } = await spoolOne(bucket, nonUtf8Mime());
    const original = bucket.objects.get(key);
    const msg = queueMessage(r2Event(key));
    await deliver(bucket, [msg], fakeTool(() => jsonResponse(status, { error: "refused" })).fetch);

    assert.equal(msg.outcome, "ack");
    assert.ok(!bucket.objects.has(key));
    const dead = bucket.objects.get(`dead/${deliveryId}.eml`);
    assert.ok(sameBytes(dead.bytes, original.bytes));
    assert.equal(dead.customMetadata["dead-letter-reason"], `http-${status}`);
    assert.equal(dead.customMetadata["delivery-id"], deliveryId);
  }
});

test("once the tool fails to acknowledge, the rest of the batch is retried without further requests to it", async () => {
  const bucket = new FakeR2Bucket();
  const keys = [];
  for (let i = 0; i < 3; i += 1) keys.push((await spoolOne(bucket, sampleMime())).key);
  const tool = fakeTool(() => new Response("unavailable", { status: 503 }));
  const messages = [queueMessage(r2Event(keys[0]), { attempts: 1 }), queueMessage(r2Event(keys[1]), { attempts: 3 }), queueMessage(r2Event(keys[2]), { attempts: 9 })];

  await deliver(bucket, messages, tool.fetch);

  assert.equal(tool.calls.length, 1);
  assert.deepEqual(messages.map((m) => [m.outcome, m.delaySeconds]), [["retry", 60], ["retry", 240], ["retry", 3600]]);
  assert.equal(bucket.keys("pending/").length, 3);
});

test("a duplicate R2/Queue event -- in the same batch or after delivery -- never causes a second app ingestion", async () => {
  const bucket = new FakeR2Bucket();
  const { key } = await spoolOne(bucket, sampleMime());
  const tool = fakeTool(() => jsonResponse(201, { ok: true, threadId: 1 }));

  const original = queueMessage(r2Event(key));
  const sameBatchDuplicate = queueMessage(r2Event(key));
  await deliver(bucket, [original, sameBatchDuplicate], tool.fetch);
  assert.deepEqual([original.outcome, sameBatchDuplicate.outcome], ["ack", "ack"]);

  const lateDuplicate = queueMessage(r2Event(key), { attempts: 1 });
  await deliver(bucket, [lateDuplicate], tool.fetch);
  assert.equal(lateDuplicate.outcome, "ack");

  assert.equal(tool.calls.length, 1);
});

test("if deleting the spool object fails after the app acknowledged, the retry is answered as a duplicate and then deleted", async () => {
  const bucket = new FakeR2Bucket();
  const { key } = await spoolOne(bucket, sampleMime({ messageId: null }));
  const tool = fakeTool((call, n) => (n === 1 ? jsonResponse(201, { ok: true, threadId: 3 }) : jsonResponse(200, { ok: true, duplicate: true, threadId: 3 })));

  bucket.failDelete = true;
  const first = queueMessage(r2Event(key), { attempts: 1 });
  await deliver(bucket, [first], tool.fetch);
  assert.equal(first.outcome, "retry");
  assert.ok(bucket.objects.has(key));

  bucket.failDelete = false;
  const second = queueMessage(r2Event(key), { attempts: 2 });
  await deliver(bucket, [second], tool.fetch);
  assert.equal(second.outcome, "ack");
  assert.ok(!bucket.objects.has(key));
  assert.equal(tool.calls[0].payload.deliveryId, tool.calls[1].payload.deliveryId);
});

test("events outside the expected bucket, action, or pending/ layout are acknowledged without touching R2 or the app", async () => {
  const bucket = new FakeR2Bucket();
  const { key, deliveryId } = await spoolOne(bucket, sampleMime());
  const tool = fakeTool(() => assert.fail("an ignored event must not reach the app"));
  const bodies = [
    r2Event(key, { bucket: "some-other-bucket" }),
    r2Event(key, { action: "DeleteObject" }),
    r2Event(`dead/${deliveryId}.eml`),
    r2Event("pending/not-a-delivery-id.eml"),
    r2Event(`pending/../${deliveryId}.eml`),
    "not an event",
    null,
  ];
  const messages = bodies.map((body) => queueMessage(body));
  bucket.ops.length = 0;

  await deliver(bucket, messages, tool.fetch);

  assert.ok(messages.every((m) => m.outcome === "ack"));
  assert.deepEqual(bucket.ops, []);
  assert.ok(bucket.objects.has(key));
});

test("a spool object with unusable metadata is dead-lettered for an operator rather than delivered or deleted", async () => {
  const bucket = new FakeR2Bucket();
  const { key, deliveryId } = await spoolOne(bucket, sampleMime());
  delete bucket.objects.get(key).customMetadata.recipient;

  const msg = queueMessage(r2Event(key));
  await deliver(bucket, [msg], fakeTool(() => assert.fail("must not deliver")).fetch);

  assert.equal(msg.outcome, "ack");
  assert.equal(bucket.objects.get(`dead/${deliveryId}.eml`).customMetadata["dead-letter-reason"], "metadata-missing-recipient");
});

test("missing tool configuration or an R2 read failure retries without losing the spool object", async () => {
  const bucket = new FakeR2Bucket();
  const { key } = await spoolOne(bucket, sampleMime());
  const tool = fakeTool(() => assert.fail("must not be called"));

  const unconfigured = queueMessage(r2Event(key));
  await deliver(bucket, [unconfigured], tool.fetch, { TOOL_URL: undefined });
  assert.equal(unconfigured.outcome, "retry");

  bucket.failGet = true;
  const unreadable = queueMessage(r2Event(key));
  await deliver(bucket, [unreadable], tool.fetch);
  assert.equal(unreadable.outcome, "retry");

  assert.ok(bucket.objects.has(key));
});

// --- Dead-letter consumer -----------------------------------------------------

test("the dead-letter consumer preserves the exact raw bytes and metadata under dead/, then removes pending/ and acks", async () => {
  const bucket = new FakeR2Bucket();
  const raw = nonUtf8Mime();
  const { key, deliveryId } = await spoolOne(bucket, raw);
  const originalMeta = { ...bucket.objects.get(key).customMetadata };
  const deadKey = `dead/${deliveryId}.eml`;

  const msg = queueMessage(r2Event(key), { attempts: 1 });
  await deadLetter(bucket, [msg]);

  assert.equal(msg.outcome, "ack");
  assert.ok(!bucket.objects.has(key));
  const dead = bucket.objects.get(deadKey);
  assert.ok(sameBytes(dead.bytes, raw));
  for (const [name, value] of Object.entries(originalMeta)) assert.equal(dead.customMetadata[name], value);
  assert.equal(dead.customMetadata["dead-letter-reason"], "retries-exhausted");
  assert.equal(dead.customMetadata["source-key"], key);
  assert.ok(!Number.isNaN(Date.parse(dead.customMetadata["dead-lettered-at"])));

  const put = bucket.opIndex("put", deadKey);
  const confirm = bucket.opIndex("head", deadKey);
  const remove = bucket.opIndex("delete", key);
  assert.ok(put < confirm && confirm < remove, "pending/ is deleted only after the dead/ copy is confirmed");
});

test("a failure while creating or confirming the dead-letter copy never deletes the pending copy", async () => {
  const bucket = new FakeR2Bucket();
  const raw = nonUtf8Mime();
  const { key, deliveryId } = await spoolOne(bucket, raw);

  bucket.failPut = (k) => k.startsWith("dead/");
  const putFails = queueMessage(r2Event(key), { attempts: 1 });
  await deadLetter(bucket, [putFails]);
  assert.equal(putFails.outcome, "retry");
  assert.equal(putFails.delaySeconds, 60);

  bucket.failPut = () => false;
  bucket.failHead = (k) => k.startsWith("dead/");
  const confirmFails = queueMessage(r2Event(key), { attempts: 2 });
  await deadLetter(bucket, [confirmFails]);
  assert.equal(confirmFails.outcome, "retry");

  assert.equal(bucket.count("delete"), 0);
  assert.ok(sameBytes(bucket.objects.get(key).bytes, raw));

  bucket.failHead = () => false;
  const recovered = queueMessage(r2Event(key), { attempts: 3 });
  await deadLetter(bucket, [recovered]);
  assert.equal(recovered.outcome, "ack");
  assert.ok(sameBytes(bucket.objects.get(`dead/${deliveryId}.eml`).bytes, raw));
  assert.ok(!bucket.objects.has(key));
});

test("a dead-letter event whose pending object is already gone is acknowledged without writing anything", async () => {
  const bucket = new FakeR2Bucket();
  const msg = queueMessage(r2Event("pending/0b7c5f0e-7e0b-4a55-9d4a-2f1d1f6c9a10.eml"));
  await deadLetter(bucket, [msg]);
  assert.equal(msg.outcome, "ack");
  assert.equal(bucket.count("put"), 0);
});

test("a batch from an unrecognised queue is retried, never acknowledged", async () => {
  const bucket = new FakeR2Bucket();
  const messages = [queueMessage(r2Event("pending/x.eml")), queueMessage(r2Event("pending/y.eml"))];
  await handleQueueBatch(batchOf("some-other-queue", messages), workerEnv(bucket), { fetch: async () => assert.fail("no fetch") });
  assert.deepEqual(messages.map((m) => [m.outcome, m.delaySeconds]), [["retry", RETRY_MAX_SECONDS], ["retry", RETRY_MAX_SECONDS]]);
  assert.deepEqual(bucket.ops, []);
});

// --- Trust boundary -----------------------------------------------------------

test("the durable inbound path adds no send capability and leaves the outbound/Sam approval boundary untouched", () => {
  const workerDir = join(__dirname, "..", "worker");
  for (const file of readdirSync(workerDir).filter((f) => f.endsWith(".js"))) {
    const source = readFileSync(join(workerDir, file), "utf8");
    assert.ok(!/\bsend_email\b|\bsendMail\b|\bEmailMessage\b|\.reply\s*\(/.test(source), `${file} must not send or reply to mail`);
    assert.ok(!/\/api\/outbound|approveAndSend|\/approve\b/.test(source), `${file} must not reference the outbound approval path`);
  }

  const inboundWorker = readFileSync(join(workerDir, "inbound.js"), "utf8");
  assert.equal((inboundWorker.match(/await message\.forward\(/g) || []).length, 0, "the Worker cannot forward mail");

  assert.ok(!/send_email/.test(readFileSync(join(workerDir, "wrangler.example.jsonc"), "utf8")));

  const inboundMail = readFileSync(join(__dirname, "..", "src", "inbound-mail.js"), "utf8");
  assert.ok(!/from\s*["'][^"']*(mailer|outbound)\.js["']/.test(inboundMail), "inbound ingestion must not import a send path");
});
