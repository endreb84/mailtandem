// Phase 2C closeout, Worker side: operator alerts for dead-lettered inbound
// mail (worker/dead-letter-alert.js, wired into worker/inbound.js). R2, Queues
// and the network are fakes (test/cloudflare-fakes.js). The app side --
// authentication, validation, the one-notification-per-incident guarantee --
// is in test/inbound-alert-endpoint.test.js, including an end-to-end run.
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
import { ALERT_ACK_PREFIX, ALERT_MAX_LIST_PAGES, ALERT_MAX_PER_RUN, alertUrl, buildDeadLetterAlert } from "../worker/dead-letter-alert.js";
import { FakeQueueProducer, FakeR2Bucket, batchOf, fakeEmailMessage, jsonResponse, queueMessage, r2Event } from "./cloudflare-fakes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CRLF = "\r\n";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TOKEN = "t".repeat(40);
const ORIGIN = "https://mail-inbound.example.test";
const TOOL_URL = `${ORIGIN}/inbound`;
const ALERT_URL = `${ORIGIN}/internal/inbound-alert`;
const RUN_AT = Date.parse("2026-09-15T12:00:00.000Z");

// Distinctive content that must never appear in an alert or a log line.
const SECRET_SUBJECT = "Acquisition terms 7731";
const SECRET_BODY = "Project codename BLUEHERON";
const SENDER = "jane.private@example.com";
const ENVELOPE = "bounce-42@mailer.example.com";
const ATTACHMENT_BYTES = Buffer.from("%PDF-1.7 SECRET-ATTACHMENT-BYTES %%EOF");
const ALERT_FIELDS = ["deadKey", "deadLetteredAt", "deliveryId", "envelopeFrom", "mailbox", "reason", "receivedAt", "type"];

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

function workerEnv(bucket, overrides = {}) {
  return {
    MANAGED_ADDRESSES: "info@studio.example.test,sam@studio.example.test",
    ...WORKER_RESOURCES,
    TOOL_URL,
    INBOUND_API_TOKEN: TOKEN,
    INBOUND_SPOOL: bucket,
    INBOUND_DELIVERY_QUEUE: new FakeQueueProducer(),
    ...overrides,
  };
}

function mime(n = 0) {
  const b = "ALERT-BOUNDARY";
  return [
    `From: Jane <${SENDER}>`,
    "To: sam@studio.example.test",
    `Subject: ${SECRET_SUBJECT} #${n}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${b}"`,
    "",
    `--${b}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    SECRET_BODY,
    `--${b}`,
    'Content-Type: application/pdf; name="terms.pdf"',
    'Content-Disposition: attachment; filename="terms.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    ATTACHMENT_BYTES.toString("base64"),
    `--${b}--`,
    "",
  ].join(CRLF);
}

/** The app as the Worker sees it: /inbound and the alert endpoint, each with its own recorded calls. */
function fakeApp({ inbound = () => new Response("unavailable", { status: 503 }), alert = () => jsonResponse(200, { ok: true }) } = {}) {
  const app = { inboundCalls: [], alertCalls: [] };
  app.fetch = async (url, init) => {
    if (url === TOOL_URL) {
      app.inboundCalls.push({ url, init });
      return inbound();
    }
    if (url === ALERT_URL) {
      const call = { url, init, payload: JSON.parse(init.body) };
      app.alertCalls.push(call);
      return alert(call, app.alertCalls.length);
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return app;
}

const vpsDown = () =>
  fakeApp({
    alert: () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    },
  });

async function spool(bucket, n = 0) {
  const before = new Set(bucket.keys("pending/"));
  const message = fakeEmailMessage({ to: "sam@studio.example.test", from: ENVELOPE, raw: mime(n) });
  await emailWorker.email(message, workerEnv(bucket), {});
  assert.equal(message.rejection, null);
  const [key] = bucket.keys("pending/").filter((k) => !before.has(k));
  const deliveryId = key.slice("pending/".length, -".eml".length);
  return { key, deliveryId, deadKey: `dead/${deliveryId}.eml`, markerKey: `${ALERT_ACK_PREFIX}${deliveryId}` };
}

async function exhaust(bucket, app, keys, env = workerEnv(bucket)) {
  const messages = keys.map((key) => queueMessage(r2Event(key), { attempts: 21 }));
  await handleQueueBatch(batchOf(DEFAULT_DEAD_LETTER_QUEUE_NAME, messages), env, { fetch: app.fetch });
  return messages;
}

async function deliver(bucket, app, keys) {
  const messages = keys.map((key) => queueMessage(r2Event(key), { attempts: 1 }));
  await handleQueueBatch(batchOf(DEFAULT_DELIVERY_QUEUE_NAME, messages), workerEnv(bucket), { fetch: app.fetch });
  return messages;
}

/** Spools n messages and dead-letters each in its own DLQ batch while the VPS is down; returns them oldest first. */
async function deadLetteredWhileDown(bucket, n) {
  const items = [];
  for (let i = 0; i < n; i += 1) {
    const item = await spool(bucket, i);
    await exhaust(bucket, vpsDown(), [item.key]);
    bucket.objects.get(item.deadKey).uploaded = new Date(RUN_AT - (n - i) * HOUR);
    items.push(item);
  }
  return items;
}

function cron(bucket, app, { scheduledTime = RUN_AT, env = workerEnv(bucket) } = {}) {
  return handleScheduled({ cron: "0 * * * *", scheduledTime }, env, { fetch: app.fetch });
}

const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));

// --- Alert on dead-lettering -------------------------------------------------------

test("a message moved to dead/ by the DLQ consumer produces exactly one alert request, sent after dead/ is confirmed and pending/ removed", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  const stateAtAlert = [];
  const app = fakeApp({
    alert: () => {
      stateAtAlert.push({ pending: bucket.objects.has(item.key), dead: bucket.objects.has(item.deadKey) });
      return jsonResponse(200, { ok: true });
    },
  });

  const [msg] = await exhaust(bucket, app, [item.key]);

  assert.equal(msg.outcome, "ack");
  assert.equal(app.inboundCalls.length, 0, "dead-lettering never delivers into the inbox");
  assert.equal(app.alertCalls.length, 1);
  assert.deepEqual(stateAtAlert, [{ pending: false, dead: true }]);

  const { url, init } = app.alertCalls[0];
  assert.equal(url, ALERT_URL);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(init.headers["content-type"], "application/json");
  assert.equal(init.redirect, "manual");

  const order = [bucket.opIndex("put", item.deadKey), bucket.opIndex("head", item.deadKey), bucket.opIndex("delete", item.key), bucket.opIndex("put", item.markerKey)];
  assert.deepEqual([...order].sort((a, b) => a - b), order, "dead/ put, confirm, pending/ delete, then the acknowledgement marker");
  assert.equal(bucket.objects.get(item.markerKey).bytes.byteLength, 0, "the marker holds no content");
});

test("the alert payload is operational metadata only: no raw MIME, body, subject, MIME sender, attachment bytes or credentials", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  bucket.objects.get(item.key).customMetadata["received-at"] = "2026-09-14T23:59:00.000Z";
  const app = fakeApp();

  await exhaust(bucket, app, [item.key]);

  const { payload, init } = app.alertCalls[0];
  const dead = bucket.objects.get(item.deadKey).customMetadata;
  assert.deepEqual(Object.keys(payload).sort(), ALERT_FIELDS);
  assert.deepEqual(payload, {
    type: "inbound-dead-letter",
    deliveryId: item.deliveryId,
    deadKey: item.deadKey,
    reason: "retries-exhausted",
    mailbox: "sam@studio.example.test",
    receivedAt: "2026-09-14T23:59:00.000Z",
    deadLetteredAt: dead["dead-lettered-at"],
    envelopeFrom: ENVELOPE,
  });
  assert.ok(init.body.length < 600, `alert is ${init.body.length} bytes`);
  for (const secret of [SECRET_SUBJECT, SECRET_BODY, SENDER, ATTACHMENT_BYTES.toString("base64"), "SECRET-ATTACHMENT-BYTES", "Content-Type", TOKEN, dead.sha256]) {
    assert.ok(!init.body.includes(secret), `the alert must not carry "${secret}"`);
  }
});

test("unusable metadata never blocks or corrupts an alert: invalid values become null, a hostile reason becomes unknown", () => {
  const id = "0b7c5f0e-7e0b-4a55-9d4a-2f1d1f6c9a10";
  assert.deepEqual(
    buildDeadLetterAlert(`dead/${id}.eml`, {
      recipient: "sam@studio.example.test\r\nBcc: attacker@example.com",
      "dead-letter-reason": "Retries\r\nExhausted",
      "received-at": "not a date",
      "envelope-from": "bounce@example.com\r\nX-Evil: 1",
    }),
    {
      type: "inbound-dead-letter",
      deliveryId: id,
      deadKey: `dead/${id}.eml`,
      reason: "unknown",
      mailbox: null,
      receivedAt: null,
      deadLetteredAt: null,
      envelopeFrom: "bounce@example.comX-Evil: 1",
    },
  );
  assert.equal(buildDeadLetterAlert(`pending/${id}.eml`, {}), null);
  assert.equal(buildDeadLetterAlert("dead/not-a-delivery-id.eml", {}), null);
});

test("dead letters decided by the delivery consumer (HTTP 400/422, failed verification, unusable metadata) alert once each", async () => {
  captureConsole();
  for (const status of [400, 422]) {
    const bucket = new FakeR2Bucket();
    const item = await spool(bucket);
    const app = fakeApp({ inbound: () => jsonResponse(status, { error: "refused" }) });
    const [msg] = await deliver(bucket, app, [item.key]);
    assert.equal(msg.outcome, "ack");
    assert.equal(app.inboundCalls.length, 1);
    assert.deepEqual(app.alertCalls.map((c) => [c.payload.deliveryId, c.payload.reason]), [[item.deliveryId, `http-${status}`]]);
    assert.ok(bucket.objects.has(item.markerKey));
  }

  const corrupted = new FakeR2Bucket();
  const bad = await spool(corrupted);
  corrupted.objects.get(bad.key).bytes[10] ^= 0x01;
  const app = fakeApp();
  await deliver(corrupted, app, [bad.key]);
  assert.equal(app.inboundCalls.length, 0);
  assert.deepEqual(app.alertCalls.map((c) => c.payload.reason), ["sha256-mismatch"]);

  const noRecipient = new FakeR2Bucket();
  const odd = await spool(noRecipient);
  delete noRecipient.objects.get(odd.key).customMetadata.recipient;
  const app2 = fakeApp();
  await deliver(noRecipient, app2, [odd.key]);
  assert.deepEqual(app2.alertCalls.map((c) => [c.payload.reason, c.payload.mailbox]), [["metadata-missing-recipient", null]]);
  assert.ok(noRecipient.objects.has(odd.markerKey));
});

test("normal delivery is unchanged and never alerts", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  const app = fakeApp({ inbound: () => jsonResponse(201, { ok: true, threadId: 1 }) });

  const [msg] = await deliver(bucket, app, [item.key]);
  await cron(bucket, app);

  assert.equal(msg.outcome, "ack");
  assert.equal(app.inboundCalls.length, 1);
  assert.equal(app.alertCalls.length, 0);
  assert.deepEqual(bucket.keys(), []);
});

// --- VPS unavailable ------------------------------------------------------------------

test("if the alert cannot be delivered, the dead/ object survives untouched, no marker is written, and the dead letter is still acked", async () => {
  captureConsole();
  const failures = [
    () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    },
    () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    () => new Response("bad gateway", { status: 502 }),
    () => new Response("unavailable", { status: 503 }),
    () => new Response("unauthorized", { status: 401 }),
    () => new Response(null, { status: 302, headers: { location: "https://login.example.test/" } }),
    () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } }),
    () => jsonResponse(503, { ok: false, retryable: true }),
    () => jsonResponse(400, { error: "invalid alert" }),
  ];
  for (const alert of failures) {
    const bucket = new FakeR2Bucket();
    const item = await spool(bucket);
    const raw = bucket.objects.get(item.key).bytes.slice();
    const app = fakeApp({ alert });

    const [msg] = await exhaust(bucket, app, [item.key]);

    assert.equal(msg.outcome, "ack", "an alert failure never turns into a dead-letter retry");
    assert.equal(app.alertCalls.length, 1);
    assert.ok(!bucket.objects.has(item.key));
    const dead = bucket.objects.get(item.deadKey);
    assert.ok(sameBytes(dead.bytes, raw), "the raw message is preserved byte for byte");
    assert.equal(dead.customMetadata["dead-letter-reason"], "retries-exhausted");
    assert.ok(!bucket.objects.has(item.markerKey));
    assert.ok(!bucket.ops.some(([op, k]) => op === "delete" && k.startsWith("dead/")));
    assert.deepEqual(bucket.keys("pending/"), [], "nothing is restored to normal delivery");
  }
});

test("a failed alert is retried by the hourly run, which never reads, rewrites, deletes, re-queues or re-delivers the dead/ object", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const env = workerEnv(bucket);
  const [item] = await deadLetteredWhileDown(bucket, 1);
  const deadBefore = structuredClone(bucket.objects.get(item.deadKey));
  bucket.ops.length = 0;

  const app = fakeApp();
  const result = await cron(bucket, app, { env });

  assert.deepEqual(result.alerts.acknowledged, [item.deliveryId]);
  assert.equal(app.alertCalls.length, 1);
  assert.equal(app.alertCalls[0].payload.deadKey, item.deadKey);
  assert.ok(bucket.objects.has(item.markerKey));

  for (const hours of [1, 2, 24, 48]) await cron(bucket, app, { scheduledTime: RUN_AT + hours * HOUR, env });
  assert.equal(app.alertCalls.length, 1, "one acknowledged alert per incident");

  assert.equal(app.inboundCalls.length, 0);
  assert.deepEqual(env.INBOUND_DELIVERY_QUEUE.sent, []);
  assert.deepEqual(bucket.objects.get(item.deadKey), deadBefore);
  assert.ok(!bucket.ops.some(([op, k]) => op !== "list" && k.startsWith("dead/")), "dead/ is only ever listed");
  assert.deepEqual(bucket.keys("pending/"), []);
});

test("while the VPS stays down the hourly run makes one attempt and stops; afterwards alerts go out oldest first, bounded per run", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const items = await deadLetteredWhileDown(bucket, ALERT_MAX_PER_RUN + 3);

  const down = fakeApp({ alert: () => new Response("bad gateway", { status: 502 }) });
  const failed = await cron(bucket, down);
  assert.equal(down.alertCalls.length, 1, "no hammering an unavailable app");
  assert.equal(failed.alerts.unavailable, true);
  assert.equal(down.alertCalls[0].payload.deliveryId, items[0].deliveryId);

  const up = fakeApp();
  const first = await cron(bucket, up, { scheduledTime: RUN_AT + HOUR });
  assert.equal(first.alerts.awaiting, ALERT_MAX_PER_RUN + 3);
  assert.deepEqual(up.alertCalls.map((c) => c.payload.deliveryId), items.slice(0, ALERT_MAX_PER_RUN).map((i) => i.deliveryId));

  const second = await cron(bucket, up, { scheduledTime: RUN_AT + 2 * HOUR });
  assert.deepEqual(second.alerts.acknowledged, items.slice(ALERT_MAX_PER_RUN).map((i) => i.deliveryId));
  await cron(bucket, up, { scheduledTime: RUN_AT + 3 * HOUR });
  assert.equal(up.alertCalls.length, ALERT_MAX_PER_RUN + 3);
  assert.equal(bucket.keys(ALERT_ACK_PREFIX).length, ALERT_MAX_PER_RUN + 3);
  assert.equal(bucket.keys("dead/").length, ALERT_MAX_PER_RUN + 3);
});

test("once one alert in a DLQ batch finds the tool unavailable, the rest of the batch leaves its alerts to the hourly run", async () => {
  const lines = captureConsole();
  const bucket = new FakeR2Bucket();
  const items = [await spool(bucket, 1), await spool(bucket, 2), await spool(bucket, 3)];
  const down = vpsDown();

  const messages = await exhaust(bucket, down, items.map((i) => i.key));

  assert.deepEqual(messages.map((m) => m.outcome), ["ack", "ack", "ack"]);
  assert.equal(down.alertCalls.length, 1);
  assert.equal(bucket.keys("dead/").length, 3);
  assert.deepEqual(bucket.keys(ALERT_ACK_PREFIX), []);
  assert.equal(lines.filter((l) => /tool unavailable earlier in this batch/.test(l.text)).length, 2);

  const up = fakeApp();
  await cron(bucket, up);
  assert.deepEqual(new Set(up.alertCalls.map((c) => c.payload.deliveryId)), new Set(items.map((i) => i.deliveryId)));
});

test("a refused alert does not block the others, and is retried on the next run", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const [oldest, newer] = await deadLetteredWhileDown(bucket, 2);
  const app = fakeApp({ alert: (call) => (call.payload.deliveryId === oldest.deliveryId ? jsonResponse(400, { error: "invalid alert" }) : jsonResponse(200, { ok: true })) });

  const result = await cron(bucket, app);
  assert.deepEqual(result.alerts.refused, [oldest.deliveryId]);
  assert.deepEqual(result.alerts.acknowledged, [newer.deliveryId]);

  await cron(bucket, app, { scheduledTime: RUN_AT + HOUR });
  assert.deepEqual(app.alertCalls.map((c) => c.payload.deliveryId), [oldest.deliveryId, newer.deliveryId, oldest.deliveryId]);
});

// --- Idempotency ------------------------------------------------------------------------

test("duplicate processing of one dead letter sends one alert request: in-batch duplicate, redelivered DLQ message, later runs", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  const app = fakeApp();

  const messages = await exhaust(bucket, app, [item.key, item.key]);
  const [redelivered] = await exhaust(bucket, app, [item.key]);
  await cron(bucket, app);
  await cron(bucket, app, { scheduledTime: RUN_AT + HOUR });

  assert.deepEqual([...messages, redelivered].map((m) => m.outcome), ["ack", "ack", "ack"]);
  assert.equal(app.alertCalls.length, 1);
  assert.equal(app.inboundCalls.length, 0);
});

test("the app's duplicate answer counts as an acknowledgement, and a lost marker only costs one duplicate re-post", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  const app = fakeApp({ alert: (call, n) => jsonResponse(200, n === 1 ? { ok: true } : { ok: true, duplicate: true }) });

  bucket.failPut = (key) => key.startsWith(ALERT_ACK_PREFIX);
  const [msg] = await exhaust(bucket, app, [item.key]);
  assert.equal(msg.outcome, "ack");
  assert.equal(app.alertCalls.length, 1);
  assert.ok(!bucket.objects.has(item.markerKey));

  bucket.failPut = () => false;
  const retry = await cron(bucket, app);
  assert.deepEqual(retry.alerts.acknowledged, [item.deliveryId]);
  assert.ok(bucket.objects.has(item.markerKey));

  await cron(bucket, app, { scheduledTime: RUN_AT + HOUR });
  assert.equal(app.alertCalls.length, 2);
});

test("a dead/ object written before alerting existed (no marker) is alerted by the first hourly run", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const id = "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f";
  await bucket.put(`dead/${id}.eml`, new TextEncoder().encode(mime(7)), {
    customMetadata: {
      "spool-version": "1",
      "delivery-id": id,
      recipient: "info@studio.example.test",
      "envelope-from": ENVELOPE,
      "received-at": "2026-09-15T08:00:00.000Z",
      "raw-size": "1",
      sha256: "0".repeat(64),
      "dead-letter-reason": "retries-exhausted",
      "dead-lettered-at": "2026-09-15T23:00:00.000Z",
      "source-key": `pending/${id}.eml`,
    },
  });
  const app = fakeApp();

  await cron(bucket, app);

  assert.deepEqual(app.alertCalls.map((c) => c.payload), [
    {
      type: "inbound-dead-letter",
      deliveryId: id,
      deadKey: `dead/${id}.eml`,
      reason: "retries-exhausted",
      mailbox: "info@studio.example.test",
      receivedAt: "2026-09-15T08:00:00.000Z",
      deadLetteredAt: "2026-09-15T23:00:00.000Z",
      envelopeFrom: ENVELOPE,
    },
  ]);
  assert.equal(bucket.count("get"), 0, "built from listed metadata, never from the object body");
});

test("markers whose dead/ object is gone are removed, but never while the listing is incomplete; dead/ is never deleted", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  await exhaust(bucket, fakeApp(), [item.key]);
  bucket.objects.delete(item.deadKey); // expired, or removed by the operator after recovery
  const app = fakeApp();

  const result = await cron(bucket, app);
  assert.equal(result.alerts.orphansRemoved, 1);
  assert.ok(!bucket.objects.has(item.markerKey));
  assert.equal(app.alertCalls.length, 0);

  const big = new FakeR2Bucket();
  big.maxListPageSize = 1;
  for (let i = 0; i <= ALERT_MAX_LIST_PAGES; i += 1) await exhaust(big, fakeApp(), [(await spool(big, i)).key]);
  const orphan = `${ALERT_ACK_PREFIX}0b7c5f0e-7e0b-4a55-9d4a-2f1d1f6c9a10`;
  await big.put(orphan, new Uint8Array(0));
  big.ops.length = 0;

  const partial = await cron(big, fakeApp());
  assert.equal(partial.alerts.listingIncomplete, true);
  assert.ok(big.objects.has(orphan));
  assert.equal(big.count("delete"), 0);
});

// --- Hourly run --------------------------------------------------------------------------

test("the pending reconciliation and the alert pass are independent: either failing still runs the other, and the run reports failure", async () => {
  const lines = captureConsole();

  const bucket = new FakeR2Bucket();
  const [item] = await deadLetteredWhileDown(bucket, 1);
  const app = fakeApp();
  await assert.rejects(cron(bucket, app, { env: workerEnv(bucket, { INBOUND_DELIVERY_QUEUE: undefined }) }), /producer binding is not configured/);
  assert.equal(app.alertCalls.length, 1, "the alert pass ran although reconciliation failed");
  assert.ok(bucket.objects.has(item.markerKey));

  const other = new FakeR2Bucket();
  const pending = await spool(other);
  other.objects.get(pending.key).uploaded = new Date(RUN_AT - 45 * MINUTE);
  const list = other.list.bind(other);
  other.list = async (options) => {
    if (options.prefix !== "pending/") throw new Error("simulated R2 list failure");
    return list(options);
  };
  const env = workerEnv(other);
  await assert.rejects(cron(other, fakeApp(), { env }), /simulated R2 list failure/);
  assert.deepEqual(env.INBOUND_DELIVERY_QUEUE.sent.map((m) => m.body.key), [pending.key], "reconciliation ran although the alert pass failed");

  assert.equal(lines.filter((l) => l.level === "error" && l.text.startsWith("dead-letter-alerts: run failed")).length, 1);
  assert.equal(lines.filter((l) => l.level === "error" && l.text.startsWith("reconcile: run failed")).length, 1);
});

test("without TOOL_URL or the token no alert is attempted, and the dead letter is still preserved for the hourly retry", async () => {
  captureConsole();
  const bucket = new FakeR2Bucket();
  const item = await spool(bucket);
  const app = fakeApp();

  const [msg] = await exhaust(bucket, app, [item.key], workerEnv(bucket, { INBOUND_API_TOKEN: undefined }));

  assert.equal(msg.outcome, "ack");
  assert.equal(app.alertCalls.length, 0);
  assert.ok(bucket.objects.has(item.deadKey));
  assert.ok(!bucket.objects.has(item.markerKey));

  await cron(bucket, app);
  assert.equal(app.alertCalls.length, 1);
});

test("no mail content, sender address, or credential is logged anywhere along the alert path", async () => {
  const lines = captureConsole();
  const bucket = new FakeR2Bucket();
  await deadLetteredWhileDown(bucket, 2);
  await cron(bucket, fakeApp({ alert: () => new Response("bad gateway", { status: 502 }) }));
  await cron(bucket, fakeApp(), { scheduledTime: RUN_AT + HOUR });
  Object.assign(console, originalConsole);

  const logged = lines.map((l) => l.text).join("\n");
  assert.match(logged, /dead-letter-alerts: 2 dead object\(s\), 2 awaiting an operator alert, acknowledged 2/);
  for (const secret of [SECRET_SUBJECT, SECRET_BODY, SENDER, ENVELOPE, "sam@studio.example.test", TOKEN]) {
    assert.ok(!logged.includes(secret), `logs must not contain "${secret}"`);
  }
});

// --- Trust boundary -------------------------------------------------------------------------

test("alerts go only to the tool's own origin and cannot name a recipient; the alert module has no send, queue or read capability", () => {
  assert.equal(alertUrl(TOOL_URL), ALERT_URL);
  assert.equal(alertUrl("https://mail-inbound.studio.example.test/inbound"), "https://mail-inbound.studio.example.test/internal/inbound-alert");
  assert.equal(alertUrl("https://tool.example.test/deep/path/inbound?x=1"), "https://tool.example.test/internal/inbound-alert");
  assert.equal(alertUrl("not a url"), null);
  assert.equal(alertUrl("http://inbox.example.test/inbound"), null);

  const source = readFileSync(join(__dirname, "..", "worker", "dead-letter-alert.js"), "utf8");
  assert.ok(!/\.get\s*\(|sendBatch|\.send\s*\(|\.forward\s*\(|setReject/.test(source), "no object reads, queue sends or mail actions");
  assert.ok(!/\/inbound["'`]/.test(source), "never addresses /inbound");

  const builder = source.slice(source.indexOf("export function buildDeadLetterAlert"), source.indexOf("export async function postDeadLetterAlert"));
  assert.ok(builder.length > 0);
  assert.ok(!/\b(to|cc|bcc|notifyTo|recipient|subject|text|body|raw|attachments)\s*:/.test(builder), "the payload has no recipient or content field");
});
