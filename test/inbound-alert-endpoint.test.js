// Phase 2C closeout, app side: POST /internal/inbound-alert, the authenticated
// internal endpoint the Worker calls after preserving an undeliverable inbound
// message under R2 dead/. Exercised through the real Express app with an
// injected SMTP transport (never a real one), plus end to end through the
// real Worker dead-letter consumer and hourly run. What matters: only the
// Worker's bearer token gets in, the payload is strictly validated and can
// never name a recipient, one dead-letter incident produces exactly one
// operator notification, and nothing here ingests or sends the message itself.
import {
  SPOOL_BUCKET_NAME as DEFAULT_SPOOL_BUCKET_NAME,
  DELIVERY_QUEUE_NAME as DEFAULT_DELIVERY_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME as DEFAULT_DEAD_LETTER_QUEUE_NAME,
  WORKER_RESOURCES,
} from "./cloudflare-fakes.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { FakeQueueProducer, FakeR2Bucket, batchOf, fakeEmailMessage, queueMessage, r2Event } from "./cloudflare-fakes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKEN = "a".repeat(40);
const OPERATOR = "operator@example.com";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-inbound-alert-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = OPERATOR;
process.env.INBOUND_API_TOKEN = TOKEN;
process.env.INBOUND_DEAD_LETTER_RETENTION_DAYS = "30";
process.env.OPERATOR_USERNAME = "operator";
delete process.env.SMTP_HOST; // never configure a real transport in tests

const OPERATOR_PASSWORD = "correct horse battery staple";
const { hashPassword } = await import("../src/password.js");
process.env.OPERATOR_PASSWORD_HASH = hashPassword(OPERATOR_PASSWORD);

const { db } = await import("../src/db.js");
const { configureMailer } = await import("../src/mailer.js");
const { processInboundAlert, validateInboundAlert, INBOUND_ALERT_SUBJECT, SENDING_STALE_MS } = await import("../src/inbound-alerts.js");
const { app } = await import("../src/server.js");
const { default: emailWorker, handleQueueBatch, handleScheduled } = await import("../worker/inbound.js");

// A nodemailer-shaped transport that records instead of sending.
const transport = {
  sent: [],
  fail: false,
  async sendMail(options) {
    if (this.fail) throw new Error("simulated SMTP outage");
    this.sent.push(options);
    return { messageId: `<alert-${this.sent.length}@test>` };
  },
};
configureMailer({ transport, fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio" });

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

function validAlert(overrides = {}) {
  const deliveryId = overrides.deliveryId ?? randomUUID();
  return {
    type: "inbound-dead-letter",
    deliveryId,
    deadKey: `dead/${deliveryId}.eml`,
    reason: "retries-exhausted",
    mailbox: "sam@studio.example.test",
    receivedAt: "2026-09-15T10:00:00.000Z",
    deadLetteredAt: "2026-09-16T01:00:00.000Z",
    envelopeFrom: "bounce-77@mailer.example.com",
    ...overrides,
  };
}

function postAlert(body, { token = TOKEN, headers = {} } = {}) {
  return fetch(`${baseUrl}/internal/inbound-alert`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const count = (table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
const alertRow = (deliveryId) => db.prepare(`SELECT * FROM inbound_alerts WHERE delivery_id = ?`).get(deliveryId);

function reset() {
  transport.sent.length = 0;
  transport.fail = false;
}

test("a valid alert notifies the configured operator once, with safe operational metadata and recovery guidance", async () => {
  reset();
  const alert = validAlert();
  const res = await postAlert(alert);

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(transport.sent.length, 1);

  const [mail] = transport.sent;
  assert.equal(mail.to, OPERATOR);
  assert.equal(mail.subject, INBOUND_ALERT_SUBJECT);
  assert.equal(mail.subject, "MailTandem: inbound message needs attention");
  // Phase 3C.1 (D-015): internal notifications come from Sam, reply to Sam,
  // and carry the Message-ID persisted for this incident.
  assert.deepEqual(mail.from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" }, "internal notifications come from Sam");
  assert.equal(mail.replyTo, "sam@studio.example.test");
  assert.deepEqual(
    Object.keys(mail).sort(),
    ["from", "headers", "messageId", "replyTo", "subject", "text", "to"],
    "no cc, bcc, threading headers or attachments",
  );
  const record = db
    .prepare(`SELECT n.* FROM operator_notifications n JOIN inbound_alerts a ON a.id = n.inbound_alert_id WHERE a.delivery_id = ?`)
    .get(alert.deliveryId);
  assert.equal(record.kind, "inbound-dead-letter");
  assert.equal(mail.messageId, record.rfc_message_id, "the persisted Message-ID is the one sent");
  assert.ok(record.sent_at);
  for (const expected of [
    alert.deliveryId,
    "sam@studio.example.test",
    "2026-09-15T10:00:00.000Z",
    "2026-09-16T01:00:00.000Z",
    "retries-exhausted",
    `dead/${alert.deliveryId}.eml`,
    "bounce-77@mailer.example.com (SMTP envelope, unverified)",
    "moved the raw email to the private Cloudflare R2 spool bucket",
    "2026-10-16T01:00:00.000Z", // 30-day lifecycle expiry
    "docs/operations.md",
    "Replaying this delivery ID is safe",
  ]) {
    assert.ok(mail.text.includes(expected), `notification must mention ${expected}`);
  }

  const row = alertRow(alert.deliveryId);
  assert.equal(row.notification_state, "sent");
  assert.equal(row.notification_attempts, 1);
  assert.ok(row.notified_at);
});

test("repeated submissions of the same alert are successful duplicates and never notify again", async () => {
  reset();
  const alert = validAlert();
  assert.equal((await postAlert(alert)).status, 200);

  for (let i = 0; i < 3; i += 1) {
    const res = await postAlert({ ...alert, deadLetteredAt: `2026-09-16T0${i + 2}:00:00.000Z` });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: true });
  }
  assert.equal(transport.sent.length, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM inbound_alerts WHERE delivery_id = ?`).get(alert.deliveryId).c, 1);
});

test("concurrent submissions of one new alert still produce exactly one notification", async () => {
  reset();
  const alert = validAlert();
  const responses = await Promise.all([postAlert(alert), postAlert(alert), postAlert(alert)]);
  const statuses = responses.map((r) => r.status);

  assert.equal(transport.sent.length, 1);
  assert.ok(statuses.includes(200));
  assert.ok(statuses.every((s) => s === 200 || s === 503), `unexpected statuses ${statuses}`);

  const later = await postAlert(alert);
  assert.deepEqual(await later.json(), { ok: true, duplicate: true });
  assert.equal(transport.sent.length, 1);
});

test("missing or invalid bearer auth is rejected before anything is parsed, recorded or sent", async () => {
  reset();
  const before = count("inbound_alerts");
  const alert = validAlert();
  const attempts = [
    postAlert(alert, { token: null }),
    postAlert(alert, { token: "b".repeat(40) }),
    postAlert(alert, { token: `${TOKEN}x` }),
    postAlert(alert, { token: null, headers: { authorization: `Basic ${TOKEN}` } }),
    postAlert(alert, { token: null, headers: { authorization: TOKEN } }),
    postAlert("{ not json", { token: null }),
  ];
  for (const res of await Promise.all(attempts)) {
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  }

  // An operator browser session is not a credential for this route either.
  const login = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "operator", password: OPERATOR_PASSWORD }),
  });
  const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const withSession = await postAlert(alert, { token: null, headers: { cookie } });
  assert.equal(withSession.status, 401);

  assert.equal(count("inbound_alerts"), before);
  assert.equal(transport.sent.length, 0);
});

test("the alert type and required fields are strictly validated", async () => {
  reset();
  const before = count("inbound_alerts");
  const id = randomUUID();
  const invalid = [
    [validAlert({ type: "inbound-delivered" }), "unsupported alert type"],
    [(({ type, ...rest }) => rest)(validAlert()), "unsupported alert type"],
    [(({ deliveryId, ...rest }) => rest)(validAlert()), "invalid deliveryId"],
    [validAlert({ deliveryId: "not-a-uuid", deadKey: "dead/not-a-uuid.eml" }), "invalid deliveryId"],
    [(({ deadKey, ...rest }) => rest)(validAlert()), "deadKey does not match deliveryId"],
    [validAlert({ deliveryId: id, deadKey: `pending/${id}.eml` }), "deadKey does not match deliveryId"],
    [validAlert({ deadKey: `dead/${randomUUID()}.eml` }), "deadKey does not match deliveryId"],
    [(({ reason, ...rest }) => rest)(validAlert()), "invalid reason"],
    [validAlert({ reason: "Retries exhausted\r\nBcc: x@example.com" }), "invalid reason"],
    [validAlert({ mailbox: "not an address" }), "invalid mailbox"],
    [validAlert({ receivedAt: "yesterday-ish" }), "invalid receivedAt"],
    [validAlert({ envelopeFrom: "a@example.com\r\nTo: victim@example.com" }), "invalid envelopeFrom"],
    [validAlert({ envelopeFrom: 42 }), "invalid envelopeFrom"],
  ];
  for (const [body, detail] of invalid) {
    const res = await postAlert(body);
    assert.equal(res.status, 400, `expected 400 for ${detail}`);
    assert.deepEqual(await res.json(), { error: "invalid alert", detail });
  }

  for (const raw of ["[]", "null", '"text"', "{ not json"]) {
    assert.equal((await postAlert(raw)).status, 400, `expected 400 for ${raw}`);
  }
  const notJson = await postAlert(JSON.stringify(validAlert()), { headers: { "content-type": "text/plain" } });
  assert.equal(notJson.status, 400);
  const oversized = await postAlert(validAlert({ envelopeFrom: "x".repeat(20_000) }));
  assert.equal(oversized.status, 413);

  assert.equal(count("inbound_alerts"), before);
  assert.equal(transport.sent.length, 0);
});

test("the Worker cannot choose a notification recipient or smuggle message content through the alert", async () => {
  reset();
  for (const field of ["to", "notifyTo", "recipient", "cc", "bcc", "replyTo", "from", "subject", "text", "body", "raw", "attachments"]) {
    const res = await postAlert({ ...validAlert(), [field]: field === "attachments" ? [] : "attacker@example.com" });
    assert.equal(res.status, 400, `a "${field}" field must be refused`);
    assert.deepEqual(await res.json(), { error: "invalid alert", detail: `unexpected field: ${field}` });
  }
  assert.equal(transport.sent.length, 0);

  // Address-shaped values that ARE allowed are display metadata only.
  const res = await postAlert(validAlert({ mailbox: "attacker@example.com", envelopeFrom: "attacker@example.com" }));
  assert.equal(res.status, 200);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].to, OPERATOR);
  assert.match(transport.sent[0].text, /attacker@example\.com \(not a managed mailbox on this server\)/);
});

test("a failed notification is recorded, answered as retryable, and sent once when the Worker re-posts", async () => {
  reset();
  const alert = validAlert();
  transport.fail = true;
  const failed = await postAlert(alert);
  assert.equal(failed.status, 503);
  const body = await failed.json();
  assert.equal(body.ok, false);
  assert.equal(body.retryable, true);

  let row = alertRow(alert.deliveryId);
  assert.equal(row.notification_state, "pending");
  assert.equal(row.notification_attempts, 1);
  assert.match(row.notification_error, /simulated SMTP outage/);

  transport.fail = false;
  const retried = await postAlert(alert);
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { ok: true });
  assert.equal(transport.sent.length, 1);
  row = alertRow(alert.deliveryId);
  assert.equal(row.notification_state, "sent");
  assert.equal(row.notification_attempts, 2);
  assert.equal(row.notification_error, null);

  assert.deepEqual(await (await postAlert(alert)).json(), { ok: true, duplicate: true });
  assert.equal(transport.sent.length, 1);
});

test("with operator notifications not configured the alert is kept, not acknowledged, and sent once configured", async () => {
  const sends = [];
  const send = async (args) => {
    sends.push(args);
    return { outcome: "sent", messageId: "x" };
  };
  const { alert } = validateInboundAlert(validAlert());

  assert.equal((await processInboundAlert(alert, { send, notifyConfigured: false })).outcome, "not-configured");
  assert.equal(alertRow(alert.deliveryId).notification_state, "pending");
  assert.equal(alertRow(alert.deliveryId).notification_attempts, 0);
  assert.equal(sends.length, 0);

  assert.equal((await processInboundAlert(alert, { send, notifyConfigured: true })).outcome, "sent");
  assert.equal((await processInboundAlert(alert, { send, notifyConfigured: true })).outcome, "duplicate");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, OPERATOR);
});

test("an in-flight send claim blocks a second send; a stale claim from a crashed request is reclaimed", async () => {
  const sends = [];
  const send = async () => {
    sends.push(1);
    return { outcome: "sent" };
  };
  const { alert } = validateInboundAlert(validAlert());
  const now = Date.parse("2026-09-16T12:00:00.000Z");

  assert.equal((await processInboundAlert(alert, { send, notifyConfigured: false })).outcome, "not-configured");
  db.prepare(`UPDATE inbound_alerts SET notification_state = 'sending', last_attempt_at = ? WHERE delivery_id = ?`)
    .run(new Date(now - 60_000).toISOString(), alert.deliveryId);

  assert.equal((await processInboundAlert(alert, { send, now: () => now })).outcome, "in-progress");
  assert.equal(sends.length, 0);

  assert.equal((await processInboundAlert(alert, { send, now: () => now + SENDING_STALE_MS })).outcome, "sent");
  assert.equal(sends.length, 1);
});

test("an alert never ingests mail, touches threads, Sam tasks or outbound drafts, and /inbound is unchanged and separate", async () => {
  reset();
  const before = ["messages", "threads", "attachments", "agent_tasks", "agent_events", "outbound_drafts"].map((t) => [t, count(t)]);
  assert.equal((await postAlert(validAlert())).status, 200);
  assert.deepEqual(before.map(([t]) => [t, count(t)]), before);

  // The alert endpoint does not accept an /inbound payload...
  const inboundPayload = { deliveryId: randomUUID(), from: "a@example.com", to: "info@studio.example.test", subject: "s", text: "t" };
  assert.equal((await postAlert(inboundPayload)).status, 400);

  // ...and /inbound neither accepts an alert nor changed its behavior.
  const post = (body) =>
    fetch(`${baseUrl}/inbound`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  assert.equal((await post(validAlert())).status, 400);
  const unauthorized = await fetch(`${baseUrl}/inbound`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(inboundPayload) });
  assert.equal(unauthorized.status, 401);
  const ingested = await post(inboundPayload);
  assert.equal(ingested.status, 201);
  assert.equal((await ingested.json()).ok, true);
  const duplicate = await post(inboundPayload);
  assert.deepEqual(Object.keys(await duplicate.json()).sort(), ["duplicate", "ok", "threadId"]);
  assert.equal(transport.sent.length, 1, "ingestion itself sends no alert");
});

test("the alert module can only reach the internal notification sender, never the external send or approval path", () => {
  const source = readFileSync(join(__dirname, "..", "src", "inbound-alerts.js"), "utf8");
  const imports = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)].map((m) => [m[2], m[1].trim()]);
  assert.deepEqual(imports.find(([from]) => from === "./mailer.js"), ["./mailer.js", "sendOperatorNotification"]);
  assert.ok(!/\bsendMail\s*\(/.test(source));
  assert.ok(!imports.some(([from]) => /outbound|threading|attachments|agent\/tasks/.test(from)));
  assert.ok(!/\binsertInboundMessage\b/.test(source), "an alert must never ingest the dead-lettered message");
  assert.match(source, /notifyTo: NOTIFY_TO,/, "the recipient is the configured operator address");

  const server = readFileSync(join(__dirname, "..", "src", "server.js"), "utf8");
  assert.equal((server.match(/app\.post\(\s*"\/internal\/inbound-alert"/g) || []).length, 1);
  assert.ok(!/app\.(use|get|post|put|delete)\(\s*"\/api\/internal/.test(server), "not an /api (session) route");
});

// --- End to end with the real Worker --------------------------------------------

const CRLF = "\r\n";
const SECRET_BODY = "Confidential offer BLUEHERON 9921";

async function spoolDeadLetter(bucket, env, fetchImpl) {
  const raw = ["From: Jane <jane@example.com>", "To: info@studio.example.test", "Subject: Private", "", SECRET_BODY, ""].join(CRLF);
  const message = fakeEmailMessage({ raw });
  const before = new Set(bucket.keys("pending/"));
  await emailWorker.email(message, env, {});
  const [key] = bucket.keys("pending/").filter((k) => !before.has(k));
  const msg = queueMessage(r2Event(key), { attempts: 21 });
  await handleQueueBatch(batchOf(DEFAULT_DEAD_LETTER_QUEUE_NAME, [msg]), env, { fetch: fetchImpl });
  assert.equal(msg.outcome, "ack");
  return { key, deliveryId: key.slice("pending/".length, -".eml".length), msg };
}

test("end to end: dead-letter, redelivered DLQ message, lost marker and a VPS outage still give one notification per incident", async () => {
  reset();
  const bucket = new FakeR2Bucket();
  const queue = new FakeQueueProducer();
  const env = {
    MANAGED_ADDRESSES: "info@studio.example.test,sam@studio.example.test",
    ...WORKER_RESOURCES,
    TOOL_URL: "https://inbox.example.test/inbound",
    INBOUND_API_TOKEN: TOKEN,
    INBOUND_SPOOL: bucket,
    INBOUND_DELIVERY_QUEUE: queue,
  };
  const fetchApp = (url, init) => fetch(new URL(new URL(url).pathname, baseUrl), init);
  const messagesBefore = count("messages");
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    // 1. Retries exhausted while the app is reachable: alert right away.
    const first = await spoolDeadLetter(bucket, env, fetchApp);
    assert.equal(transport.sent.length, 1);
    assert.ok(bucket.objects.has(`dead-alerted/${first.deliveryId}`));

    // 2. The DLQ message is redelivered: pending/ is gone, no second alert.
    await handleQueueBatch(batchOf(DEFAULT_DEAD_LETTER_QUEUE_NAME, [queueMessage(r2Event(first.key), { attempts: 22 })]), env, { fetch: fetchApp });
    // 3. The marker write was lost: the hourly run re-posts, the app answers duplicate.
    bucket.objects.delete(`dead-alerted/${first.deliveryId}`);
    await handleScheduled({ scheduledTime: Date.now() }, env, { fetch: fetchApp });
    assert.ok(bucket.objects.has(`dead-alerted/${first.deliveryId}`));
    assert.equal(transport.sent.length, 1);

    // 4. A second message dead-letters while the VPS is down.
    const vpsDown = async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    };
    const second = await spoolDeadLetter(bucket, env, vpsDown);
    assert.equal(transport.sent.length, 1);
    assert.ok(!bucket.objects.has(`dead-alerted/${second.deliveryId}`));
    await handleScheduled({ scheduledTime: Date.now() }, env, { fetch: vpsDown });
    assert.equal(transport.sent.length, 1);

    // 5. The VPS is back: the next hourly run delivers exactly that alert.
    await handleScheduled({ scheduledTime: Date.now() }, env, { fetch: fetchApp });
    await handleScheduled({ scheduledTime: Date.now() }, env, { fetch: fetchApp });
    assert.equal(transport.sent.length, 2);
    assert.ok(transport.sent[1].text.includes(second.deliveryId));
  } finally {
    Object.assign(console, quiet);
  }

  assert.equal(count("messages"), messagesBefore, "dead-lettered mail is never ingested by alerting");
  assert.deepEqual(bucket.keys("pending/"), []);
  assert.equal(bucket.keys("dead/").length, 2, "both raw messages stay preserved");
  for (const mail of transport.sent) {
    assert.equal(mail.to, OPERATOR);
    assert.ok(!mail.text.includes(SECRET_BODY), "the notification never carries message content");
  }
});
