// Phase 2B: the HTTP boundary for outbound management, exercised through the
// real Express app (routes, the default-deny /api auth gate, and the
// attachment response headers) rather than by calling the domain functions
// directly. What matters here is that the browser cannot reach any of this
// without a session, cannot read another draft's attachment bytes by id, and
// cannot talk the server out of its own view of a draft's status.
import { execFileSync } from "node:child_process";
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-http-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";
process.env.INBOUND_API_TOKEN = "x".repeat(40);
process.env.OPERATOR_USERNAME = "operator";
delete process.env.SMTP_HOST; // never configure a real transport in tests

const OPERATOR_PASSWORD = "correct horse battery staple";
const { hashPassword } = await import("../src/password.js");
process.env.OPERATOR_PASSWORD_HASH = hashPassword(OPERATOR_PASSWORD);

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { createReplyDraft, createComposeDraft, approveAndSend, getDraftForReview, DraftError } = await import(
  "../src/outbound.js"
);
// Importing the app must not bind the production port or start the agent
// runner -- src/server.js only listens when it is the process entrypoint.
const { app } = await import("../src/server.js");

let server;
let baseUrl;
let sessionCookie;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "operator", password: OPERATOR_PASSWORD }),
  });
  assert.equal(res.status, 200, "test operator login must succeed");
  sessionCookie = (res.headers.getSetCookie?.() || [res.headers.get("set-cookie")])
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(sessionCookie.includes("mailtandem_session="), "expected a session cookie");
});

/** Authenticated request as the logged-in operator. */
const authed = (path, opts = {}) =>
  fetch(`${baseUrl}${path}`, { ...opts, redirect: "manual", headers: { cookie: sessionCookie, ...(opts.headers || {}) } });

/** Same request with no session at all. */
const anon = (path, opts = {}) => fetch(`${baseUrl}${path}`, { ...opts, redirect: "manual" });

let seq = 0;
function seedThread(to = "sam@studio.example.test") {
  seq += 1;
  return insertInboundMessage({
    from: `counterpart${seq}@example.com`,
    to,
    subject: `HTTP test ${seq}`,
    text: "Hello there.",
    messageId: `http-test-${seq}@example.com`,
    occurredAt: new Date().toISOString(),
  }).threadId;
}

function composeDraft(overrides = {}) {
  return createComposeDraft({
    fromEmail: "info@studio.example.test",
    toEmail: "partner@example.com",
    subject: "HTTP compose",
    bodyText: "Body text.",
    createdBy: "operator",
    ...overrides,
  });
}

// --- 1. every outbound-management route is behind authentication ------------

test("outbound management routes reject an unauthenticated caller", async () => {
  const draft = composeDraft({
    subject: "Protected",
    attachments: [{ filename: "private.txt", contentType: "text/plain", sizeBytes: 7, content: Buffer.from("private") }],
  });
  const attachmentId = getDraftForReview(draft.id).attachments[0].id;

  const requests = [
    ["GET", "/api/outbound"],
    ["GET", `/api/outbound/${draft.id}`],
    ["DELETE", `/api/outbound/${draft.id}`],
    ["GET", `/api/outbound/${draft.id}/attachments/${attachmentId}`],
  ];

  for (const [method, path] of requests) {
    const res = await anon(path, { method });
    assert.equal(res.status, 401, `${method} ${path} must require a session`);
    const body = await res.text();
    assert.ok(!body.includes("private"), `${method} ${path} must not leak stored content to an anonymous caller`);
  }

  assert.equal(
    db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c,
    1,
    "an unauthenticated DELETE must not have discarded the draft",
  );
});

test("an invalid session cookie is rejected the same way as none at all", async () => {
  const res = await fetch(`${baseUrl}/api/outbound`, { headers: { cookie: "mailtandem_session=not-a-real-token" } });
  assert.equal(res.status, 401);
});

// --- 2. listing and reopening ----------------------------------------------

test("GET /api/outbound lists pending drafts for the authenticated operator", async () => {
  const draft = composeDraft({ subject: "Listed pending" });

  const res = await authed("/api/outbound");
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.ok(Array.isArray(body.pending) && Array.isArray(body.needsAttention) && Array.isArray(body.recentlySent));
  const row = body.pending.find((r) => r.id === draft.id);
  assert.ok(row);
  assert.equal(row.subject, "Listed pending");
  assert.equal(row.statusLabel, "Draft: awaiting approval");
  // Bytes and full bodies are not part of the listing payload.
  assert.equal(row.content, undefined);
});

test("GET /api/outbound/:id returns the persisted draft and the hash approval requires", async () => {
  const threadId = seedThread();
  const draft = createReplyDraft({ threadId, bodyText: "Persisted reply body.", createdBy: "operator" });

  const res = await authed(`/api/outbound/${draft.id}`);
  assert.equal(res.status, 200);
  const { draft: reopened } = await res.json();

  const stored = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  assert.equal(reopened.id, draft.id);
  assert.equal(reopened.fromEmail, stored.from_email);
  assert.equal(reopened.toEmail, stored.to_email);
  assert.equal(reopened.subject, stored.subject);
  assert.equal(reopened.bodyText, "Persisted reply body.");
  assert.equal(reopened.contentHash, stored.content_hash);
  assert.equal(reopened.status, "draft");
  assert.ok(reopened.threadContext, "a reply reopens with its thread context when the thread still exists");
});

test("GET /api/outbound/:id 404s for an unknown draft and 400s for a malformed id", async () => {
  assert.equal((await authed("/api/outbound/999999")).status, 404);
  assert.equal((await authed("/api/outbound/not-a-number")).status, 400);
  assert.equal((await authed("/api/outbound/0")).status, 400);
});

// --- 3. discard over HTTP ---------------------------------------------------

test("DELETE /api/outbound/:id discards a pending draft and its stored attachments", async () => {
  const draft = composeDraft({
    subject: "Discard me",
    attachments: [{ filename: "gone.txt", contentType: "text/plain", sizeBytes: 4, content: Buffer.from("gone") }],
  });

  const res = await authed(`/api/outbound/${draft.id}`, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, draftId: draft.id, attachmentsRemoved: 1 });

  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM outbound_draft_attachments WHERE draft_id = ?`).get(draft.id).c, 0);
  assert.equal((await authed(`/api/outbound/${draft.id}`)).status, 404);
});

test("DELETE /api/outbound/:id refuses every attempted-send status", async () => {
  const sending = composeDraft({ subject: "In flight" });
  db.prepare(`UPDATE outbound_drafts SET status = 'sending', send_attempted_at = datetime('now') WHERE id = ?`).run(sending.id);

  const failed = composeDraft({ subject: "Rejected" });
  await assert.rejects(
    () =>
      approveAndSend(failed.id, {
        approvedBy: "operator",
        expectedContentHash: failed.contentHash,
        sendMailFn: async () => ({ outcome: "failed", error: "provider said no" }),
      }),
    DraftError,
  );

  const sent = composeDraft({ subject: "Delivered" });
  await approveAndSend(sent.id, {
    approvedBy: "operator",
    expectedContentHash: sent.contentHash,
    sendMailFn: async () => ({ outcome: "sent", messageId: "http-sent" }),
  });

  for (const [label, draft] of [["sending", sending], ["failed", failed], ["sent", sent]]) {
    const res = await authed(`/api/outbound/${draft.id}`, { method: "DELETE" });
    assert.equal(res.status, 409, `${label} must not be discardable over HTTP`);
    assert.match((await res.json()).error, /audit evidence/);
    assert.equal(
      db.prepare(`SELECT COUNT(*) c FROM outbound_drafts WHERE id = ?`).get(draft.id).c,
      1,
      `${label} row must still exist`,
    );
  }
});

// --- 4. stored attachment download -----------------------------------------

test("a draft attachment downloads the exact stored bytes with safe headers", async () => {
  const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x41, 0x42]);
  const draft = composeDraft({
    subject: "Byte-exact review",
    attachments: [{ filename: "report.pdf", contentType: "application/pdf", sizeBytes: bytes.length, content: bytes }],
  });
  const attachmentId = getDraftForReview(draft.id).attachments[0].id;

  const res = await authed(`/api/outbound/${draft.id}/attachments/${attachmentId}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-disposition"), /^attachment; filename="report\.pdf"/);

  const received = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(received, bytes, "the operator must receive the exact persisted bytes");
});

test("a hostile attachment filename cannot inject into the response headers", async () => {
  const draft = composeDraft({
    subject: "Header safety",
    attachments: [
      {
        filename: 'evil".txt\r\nX-Injected: yes',
        contentType: "text/plain\r\nX-Also-Injected: yes",
        sizeBytes: 2,
        content: Buffer.from("ok"),
      },
    ],
  });
  const attachmentId = getDraftForReview(draft.id).attachments[0].id;

  const res = await authed(`/api/outbound/${draft.id}/attachments/${attachmentId}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-injected"), null);
  assert.equal(res.headers.get("x-also-injected"), null);
  assert.ok(!res.headers.get("content-disposition").includes("\r"));
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("an attachment cannot be downloaded through a draft that does not own it", async () => {
  const owner = composeDraft({
    subject: "Owner draft",
    attachments: [{ filename: "owned.txt", contentType: "text/plain", sizeBytes: 5, content: Buffer.from("owned") }],
  });
  const other = composeDraft({ subject: "Unrelated draft" });
  const attachmentId = getDraftForReview(owner.id).attachments[0].id;

  const crossed = await authed(`/api/outbound/${other.id}/attachments/${attachmentId}`);
  assert.equal(crossed.status, 404, "attachment ids must not be dereferenceable across drafts");
  assert.ok(!(await crossed.text()).includes("owned"));

  assert.equal((await authed(`/api/outbound/${owner.id}/attachments/${attachmentId}`)).status, 200);
  assert.equal((await authed(`/api/outbound/${owner.id}/attachments/999999`)).status, 404);
  assert.equal((await authed(`/api/outbound/${owner.id}/attachments/abc`)).status, 400);
});

// --- 5. approval remains the only send path, unchanged by this milestone ----

test("approval over HTTP still refuses a draft whose reviewed hash is missing or wrong", async () => {
  const draft = composeDraft({ subject: "Hash still required" });

  const noHash = await authed(`/api/outbound/${draft.id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(noHash.status, 400);

  const wrongHash = await authed(`/api/outbound/${draft.id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contentHash: "not-the-reviewed-hash" }),
  });
  assert.equal(wrongHash.status, 409);

  assert.equal(
    db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status,
    "draft",
    "a refused approval must leave the draft reviewable",
  );
});

test("an unauthenticated caller cannot approve a draft", async () => {
  const draft = composeDraft({ subject: "Anon approval attempt" });
  const res = await anon(`/api/outbound/${draft.id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contentHash: draft.contentHash }),
  });

  assert.equal(res.status, 401);
  assert.equal(db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draft.id).status, "draft");
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

test("browser approvals require same-origin requests and downloads treat HTML as a file", async () => {
  const attachment = Buffer.from("<b>Fictional attachment</b>");
  const draft = composeDraft({
    attachments: [{ filename: "letter.html", contentType: "text/html", sizeBytes: attachment.length, content: attachment }],
  });
  const denied = await authed(`/api/outbound/${draft.id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-site" },
    body: JSON.stringify({ contentHash: draft.contentHash }),
  });
  assert.equal(denied.status, 403);
  assert.equal(getDraftForReview(draft.id).status, "draft");

  const download = await authed(`/api/outbound/${draft.id}/attachments/${draft.attachments[0].id}`);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), attachment);
});

test("inbound authenticates before parsing the request body", async () => {
  const webhook = (authorization) => anon("/inbound", {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: "{invalid JSON",
  });
  assert.equal((await webhook()).status, 401);
  assert.equal((await webhook(`Bearer ${process.env.INBOUND_API_TOKEN}`)).status, 400);
});


test("rotating operator credentials invalidates issued sessions across restarts", () => {
  const token = sessionCookie.split("=")[1];
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { touchSession } from "./src/auth.js";
    assert.equal(touchSession(${JSON.stringify(token)}), null);
  `], { env: { ...process.env, OPERATOR_PASSWORD_HASH: hashPassword("different fictional password") } });
});
