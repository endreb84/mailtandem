// Inbox conversation search (src/search.js, GET /api/search). Read-only: it
// must find older mail beyond the 200-row list, match case- and
// accent-insensitively, stay behind the /api auth gate, validate the mailbox
// filter server-side, and never change stored state (not even unread).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-search-"));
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
const { insertAttachments } = await import("../src/attachments.js");
const { searchThreads, parseSearchQuery, buildSnippet, foldForSearch, SearchError } = await import("../src/search.js");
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
  assert.equal(res.status, 200);
  sessionCookie = (res.headers.getSetCookie?.() || [res.headers.get("set-cookie")]).map((c) => c.split(";")[0]).join("; ");
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

const authed = (path) => fetch(`${baseUrl}${path}`, { redirect: "manual", headers: { cookie: sessionCookie } });

let seq = 0;
function seed({ to = "info@studio.example.test", from, fromName, subject, text, occurredAt }) {
  seq += 1;
  return insertInboundMessage({
    from: from || `sender${seq}@example.com`,
    fromName,
    to,
    subject: subject || `Search seed ${seq}`,
    text: text || "Nothing special here.",
    messageId: `search-test-${seq}@example.com`,
    occurredAt: occurredAt || new Date(Date.UTC(2026, 0, 1, 0, seq)).toISOString(),
  });
}

const ids = (result) => result.threads.map((t) => t.id);

// --- matching ----------------------------------------------------------------

test("finds a conversation by body text, case- and accent-insensitively", () => {
  const { threadId } = seed({ text: "Köszönöm az Árvíztűrő tükörfúrógép ajánlatot." });
  assert.ok(ids(searchThreads("arvizturo")).includes(threadId));
  assert.ok(ids(searchThreads("ÁRVÍZTŰRŐ")).includes(threadId));
  assert.ok(ids(searchThreads("koszonom")).includes(threadId));
});

test("matches subject, counterpart address, sender name and attachment filename", () => {
  const a = seed({ subject: "Quarterly zebrafish report" });
  const b = seed({ from: "wombat.keeper@example.org" });
  const c = seed({ fromName: "Philippa Quokka" });
  const d = seed({});
  insertAttachments(d.messageId, [
    { filename: "platypus-invoice.pdf", contentType: "application/pdf", sizeBytes: 3, content: Buffer.from("pdf") },
  ]);
  assert.deepEqual(ids(searchThreads("zebrafish")), [a.threadId]);
  assert.deepEqual(ids(searchThreads("wombat.keeper")), [b.threadId]);
  assert.deepEqual(ids(searchThreads("quokka")), [c.threadId]);
  assert.deepEqual(ids(searchThreads("platypus")), [d.threadId]);
});

test("every term must match somewhere in the conversation; quotes make a phrase", () => {
  const first = seed({ from: "lemur.buyer@example.com", subject: "Lemur pricing", text: "Hello" });
  seed({ from: "other.buyer@example.com", subject: "Lemur only" });
  // A later message in the same conversation carries the second term.
  const reply = seed({ from: "lemur.buyer@example.com", subject: "Re: Lemur pricing", text: "About the capybara budget" });
  assert.equal(reply.threadId, first.threadId, "precondition: same conversation");
  assert.deepEqual(ids(searchThreads("lemur capybara")), [first.threadId]);

  const phrase = seed({ text: "The narwhal was blue and the tapir was green." });
  assert.deepEqual(ids(searchThreads('"narwhal was blue"')), [phrase.threadId]);
  assert.deepEqual(ids(searchThreads('"narwhal was green"')), []);
  assert.deepEqual(ids(searchThreads("narwhal green")), [phrase.threadId]);
});

test("HTML entities in stored bodies are searchable as their characters", () => {
  const { threadId } = seed({ text: "Terms &amp; conditions for the ocelot deal" });
  assert.deepEqual(ids(searchThreads("terms & conditions")), [threadId]);
});

test("managed mailbox addresses do not make every conversation match", () => {
  const before = searchThreads("studio.example.test").threads.length;
  assert.equal(before, 0, "the managed side of every inbound message must not be indexed");
});

test("mailbox filter restricts results to one managed mailbox", () => {
  const info = seed({ to: "info@studio.example.test", text: "axolotl enquiry" });
  const sam = seed({ to: "sam@studio.example.test", text: "axolotl enquiry" });
  assert.deepEqual(new Set(ids(searchThreads("axolotl"))), new Set([info.threadId, sam.threadId]));
  assert.deepEqual(ids(searchThreads("axolotl", { mailbox: "sam@studio.example.test" })), [sam.threadId]);
  assert.deepEqual(ids(searchThreads("axolotl", { mailbox: "info@studio.example.test" })), [info.threadId]);
});

test("results are newest first, limited, and report truncation", () => {
  for (let i = 0; i < 5; i++) seed({ text: "pangolin newsletter" });
  const all = searchThreads("pangolin");
  assert.equal(all.threads.length, 5);
  assert.equal(all.truncated, false);
  const times = all.threads.map((t) => t.last_message_at);
  assert.deepEqual(times, [...times].sort().reverse());
  const limited = searchThreads("pangolin", { limit: 2 });
  assert.equal(limited.threads.length, 2);
  assert.equal(limited.truncated, true);
  assert.deepEqual(ids(limited), ids(all).slice(0, 2));
});

test("finds conversations older than the newest 200 the inbox list shows", async () => {
  const old = seed({ text: "the long-lost aardvark contract", occurredAt: "2020-01-01T00:00:00.000Z" });
  const insert = db.prepare(
    `INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at)
     VALUES ('info@studio.example.test', ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 205; i++) insert.run(`filler${i}@example.com`, `filler ${i}`, `Filler ${i}`, "2026-06-01T00:00:00.000Z");
  const list = await (await authed("/api/threads")).json();
  assert.ok(!list.threads.some((t) => t.id === old.threadId), "precondition: not in the capped list");
  assert.deepEqual(ids(searchThreads("aardvark")), [old.threadId]);
});

// --- snippets ----------------------------------------------------------------

test("snippet highlights the original text around the match", () => {
  const snippet = buildSnippet("Dear team,\n\nWe loved the Árvíztűrő demo yesterday.", ["arvizturo"]);
  assert.equal(snippet.match, "Árvíztűrő");
  assert.equal(snippet.before, "Dear team, We loved the ");
  assert.equal(snippet.after, " demo yesterday.");
});

test("snippet trims long bodies with ellipses and handles phrase matches across line breaks", () => {
  const body = `${"a".repeat(300)} alpha\n\n beta ${"z".repeat(300)}`;
  const snippet = buildSnippet(body, [foldForSearch("alpha beta")]);
  assert.equal(snippet.match, "alpha beta");
  assert.ok(snippet.before.startsWith("..."));
  assert.ok(snippet.after.endsWith("..."));
});

test("search results carry a snippet from the newest matching message", () => {
  const { threadId } = seed({ text: "We would like a quote for the manatee project." });
  const [hit] = searchThreads("manatee").threads;
  assert.equal(hit.id, threadId);
  assert.equal(hit.snippet.match, "manatee");
  assert.match(hit.snippet.before, /quote for the $/);
});

// --- query validation ----------------------------------------------------------

test("rejects empty, too short, too long and too many-term queries", () => {
  for (const q of ["", " ", "a", "x".repeat(201), Array.from({ length: 11 }, (_, i) => `t${i}`).join(" ")]) {
    assert.throws(() => parseSearchQuery(q), SearchError, JSON.stringify(q));
  }
  assert.deepEqual(parseSearchQuery('  Foo "Bar  Baz" foo '), ["foo", "bar baz"]);
});

// --- HTTP boundary -------------------------------------------------------------

test("GET /api/search requires a session", async () => {
  const res = await fetch(`${baseUrl}/api/search?q=anything`, { redirect: "manual" });
  assert.equal(res.status, 401);
});

test("GET /api/search returns matches and validates the mailbox filter", async () => {
  const { threadId } = seed({ to: "sam@studio.example.test", text: "okapi partnership" });
  const ok = await authed(`/api/search?q=okapi&mailbox=sam%40studio.example.test`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.deepEqual(body.threads.map((t) => t.id), [threadId]);
  assert.equal(body.truncated, false);

  assert.equal((await authed(`/api/search?q=okapi&mailbox=all`)).status, 200);
  const bad = await authed(`/api/search?q=okapi&mailbox=evil%40example.com`);
  assert.equal(bad.status, 400);
  assert.equal((await authed(`/api/search?q=o`)).status, 400);
  assert.equal((await authed(`/api/search`)).status, 400);
});

test("searching does not change stored state (conversations stay unread)", async () => {
  const { threadId } = seed({ text: "gharial proposal" });
  const before = db.prepare(`SELECT unread FROM threads WHERE id = ?`).get(threadId);
  assert.equal(before.unread, 1);
  const res = await authed(`/api/search?q=gharial`);
  assert.equal(res.status, 200);
  assert.equal(db.prepare(`SELECT unread FROM threads WHERE id = ?`).get(threadId).unread, 1);
});
