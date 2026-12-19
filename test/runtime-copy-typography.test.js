// Phase 3C.2C typography pass. First-party runtime copy (inbox UI, login page,
// Sam emails, Telegram messages, status labels) uses no em or en dashes, and
// newly generated Sam text is normalized once, before it is stored and hashed.
// Customer content and historical immutable revisions are never rewritten.
//
// Scope of the source scan: src/ (JavaScript), views/ and public/ (HTML).
// Documentation, the Cloudflare Worker (comments and customer entity decoding
// only), and test fixtures are deliberately out of scope.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeAnalysis, fakeSuggestion } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EM = "—";
const EN = "–";
const LONG_DASH = /[–—]/;

const dir = mkdtempSync(join(tmpdir(), "mailtandem-typography-"));
process.env.DB_PATH = join(dir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "observe";
process.env.MAIL_AGENT_MODEL = "test-model";
process.env.OPENAI_API_KEY = "test";
process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET = "typography_secret" + "_fixture_only_0123456789";
process.env.TELEGRAM_OPERATOR_USER_ID = "777";
process.env.TELEGRAM_OPERATOR_CHAT_ID = "778";

const { db } = await import("../src/db.js");
const { normalizeSamTypography } = await import("../src/typography.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { claimNextPendingTask, markAnalyzed } = await import("../src/agent/tasks.js");
const { processPendingReplySuggestion, REPLY_SYSTEM_INSTRUCTIONS } = await import("../src/agent/reply-suggestions.js");
const { buildRevisionMessages, processPendingReplyRevision } = await import("../src/agent/reply-revisions.js");
const { processPendingChatRequest, CHAT_INSTRUCTIONS, CHAT_TEXT } = await import("../src/agent/sam-chat.js");
const { ensureInitialRevision, proposalContentHash } = await import("../src/revisions.js");
const { ACK_TEXT } = await import("../src/operator-channel.js");
const { OUTBOUND_STATUS_LABELS } = await import("../src/outbound.js");
const { TELEGRAM_ACK_TEXT, processTelegramNotificationForTask, retryPendingTelegram, sendTelegramAcknowledgement, storeTelegramUpdate } = await import("../src/telegram/channel.js");
const { CONTROL_TEXT, rejectionText, revisePromptText, sendConfirmationText } = await import("../src/telegram/controls.js");
const { SEND_RESULT_TEXT } = await import("../src/telegram-approval.js");

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function runtimeFiles() {
  const files = [];
  const walk = (path, extensions) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full, extensions);
      else if (extensions.some((ext) => name.endsWith(ext))) files.push(full);
    }
  };
  walk(join(ROOT, "src"), [".js"]);
  walk(join(ROOT, "views"), [".html"]);
  walk(join(ROOT, "public"), [".html"]);
  return files;
}

test("first-party runtime sources contain no em or en dash characters", () => {
  const offenders = [];
  for (const file of runtimeFiles()) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (LONG_DASH.test(line)) offenders.push(`${relative(ROOT, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("fixed Sam, email, Telegram and status copy is dash-free", () => {
  const copy = [
    ...Object.values(ACK_TEXT),
    ...Object.values(TELEGRAM_ACK_TEXT),
    ...Object.values(CONTROL_TEXT),
    ...Object.values(OUTBOUND_STATUS_LABELS),
    ...["stale", "integrity", "conversation-advanced", "already-replied", "routing-changed", "unavailable", "revision-in-progress"]
      .map((reason) => rejectionText(reason, { version: 4, latestVersion: 5 })),
    revisePromptText(4),
    sendConfirmationText({ revision_version: 4, recipient_email: "jane@example.com", mailbox_address: "info@studio.example.test" }),
    ...Object.values(SEND_RESULT_TEXT).map((render) => render({ revision_version: 4, recipient_email: "jane@example.com" })),
    ...Object.values(CHAT_TEXT),
  ];
  assert.ok(copy.length > 30);
  assert.deepEqual(copy.filter((text) => LONG_DASH.test(text)), []);
  assert.equal(SEND_RESULT_TEXT.sent({ revision_version: 4, recipient_email: "jane@example.com" }), "Sent proposal v4 to jane@example.com.");
  assert.equal(CONTROL_TEXT.cancelled, "Cancelled. Nothing was sent.");
  assert.equal(rejectionText("stale", { latestVersion: 5 }), "That proposal is no longer current. The latest proposal is v5. Nothing was sent.");
});

test("normalizeSamTypography uses natural punctuation and leaves other text alone", () => {
  assert.equal(normalizeSamTypography(`Thanks ${EM} happy to help.`), "Thanks, happy to help.");
  assert.equal(normalizeSamTypography(`word${EM}word`), "word, word");
  assert.equal(normalizeSamTypography(`Open 9${EN}5, Monday ${EN} Friday`), "Open 9-5, Monday, Friday");
  assert.equal(normalizeSamTypography(`Paris${EN}London`), "Paris-London");
  assert.equal(normalizeSamTypography(`Options:\n${EN} one\n${EM} two`), "Options:\n- one\n- two");
  assert.equal(normalizeSamTypography(`We can do it ${EM}.`), "We can do it.");
  const plain = "No dashes here - just a hyphen, email a@b.test and https://example.test/a-b.";
  assert.equal(normalizeSamTypography(plain), plain);
  assert.equal(normalizeSamTypography(null), null);
});

test("reply and revision prompts instruct against long dashes", () => {
  assert.match(REPLY_SYSTEM_INSTRUCTIONS, /Do not use em dashes or en dashes/);
  assert.match(CHAT_INSTRUCTIONS, /Do not use em\s+dashes or en dashes/);
  const [system] = buildRevisionMessages({
    context: {
      message: { id: 1, body_text: "Hi", from_email: "a@example.test", subject: "S", created_at: "2026-09-17T00:00:00Z", direction: "inbound" },
      thread: { id: 1, mailbox_address: "info@studio.example.test", subject_display: "S", counterpart_email: "a@example.test" },
      priorMessages: [],
      analysis: fakeAnalysis(),
      attachments: [],
    },
    parentRevision: { body_text: "Hello" },
    instruction: "Shorter",
  });
  assert.match(system.content, /Do not use em dashes or en dashes/);
});

let seq = 0;
async function suggestion(bodyText) {
  seq += 1;
  insertInboundMessage({
    from: `customer${seq}@example.test`, to: "info@studio.example.test", subject: `Typography ${seq}`,
    text: `Customer text keeps its dash ${EM} exactly.`, messageId: `<typo-${seq}@example.test>`,
  });
  const task = claimNextPendingTask();
  markAnalyzed(task.id, fakeAnalysis({ notification_briefing: `Jane ${EM} a returning customer ${EN} has a question.` }));
  await processPendingReplySuggestion(task.id, { suggest: async () => fakeSuggestion({ bodyText }) });
  return { task, row: db.prepare(`SELECT * FROM sam_reply_suggestions WHERE agent_task_id = ?`).get(task.id) };
}

test("new Sam proposals and revisions are normalized before persistence and hashing; customer text is not", async () => {
  const telegram = { sent: [], next: 1, async sendMessage(payload) { this.sent.push(payload); return { messageId: String(this.next++) }; }, async editMessageReplyMarkup() { return { ok: true }; } };
  const { task, row } = await suggestion(`Thanks ${EM} we can help.`);
  assert.equal(row.body_text, "Thanks, we can help.");
  const v1 = db.prepare(`SELECT * FROM sam_reply_revisions WHERE suggestion_id = ?`).get(row.id);
  assert.equal(v1.body_text, "Thanks, we can help.");
  assert.equal(v1.content_hash, createHash("sha256").update("Thanks, we can help.", "utf8").digest("hex"));
  assert.equal(db.prepare(`SELECT notification_briefing FROM agent_tasks WHERE id = ?`).get(task.id).notification_briefing, "Jane, a returning customer, has a question.");
  assert.ok(LONG_DASH.test(db.prepare(`SELECT body_text FROM messages WHERE id = ?`).get(row.message_id).body_text), "customer mail is untouched");

  await processTelegramNotificationForTask(task.id, { client: telegram });
  const part = db.prepare(`SELECT p.* FROM telegram_notification_parts p JOIN telegram_notifications n ON n.id = p.notification_id WHERE n.agent_task_id = ?`).get(task.id);
  assert.ok(!LONG_DASH.test(telegram.sent[0].text));
  const stored = storeTelegramUpdate({
    update_id: 1, message: { message_id: 10, date: 1_789_000_000, from: { id: 777, is_bot: false }, chat: { id: 778, type: "private" }, text: `Warmer ${EM} please`, reply_to_message: { message_id: Number(part.telegram_message_id) } },
  });
  assert.equal(stored.message.text, `Warmer ${EM} please`, "operator text is stored exactly");
  // D-023: Sam's chat step (mocked) restates the text as an editing instruction.
  await processPendingChatRequest(stored.chatRequestId, { chat: async () => ({ action: "revise", instruction: `Warmer ${EM} please` }) });
  assert.equal(db.prepare(`SELECT instruction_text FROM sam_reply_revision_requests ORDER BY id DESC LIMIT 1`).get().instruction_text, "Warmer, please");
  const result = await processPendingReplyRevision(null, { revise: async () => ({ bodyText: `Warm thanks ${EM} we'd love to help (9${EN}5 support).` }) });
  assert.equal(result.revision.body_text, "Warm thanks, we'd love to help (9-5 support).");
  assert.equal(result.revision.content_hash, proposalContentHash(result.revision.body_text));
  await retryPendingTelegram({ limit: 10, client: telegram });
  // Sam's restated instruction and everything else Sam wrote is dash-free.
  assert.ok(telegram.sent.some((message) => message.text.includes("Change: Warmer, please")));
  assert.deepEqual(telegram.sent.map((message) => message.text).filter((text) => LONG_DASH.test(text)), []);
});

test("historical immutable revisions are not rewritten or re-hashed", async () => {
  const { row } = await suggestion("placeholder");
  const historic = `Historic reply ${EM} kept as approved.`;
  // Simulate a suggestion stored before normalization existed: no v1 snapshot yet.
  db.prepare(`DELETE FROM sam_reply_revisions WHERE suggestion_id = ?`).run(row.id);
  db.prepare(`UPDATE sam_reply_suggestions SET body_text = ? WHERE id = ?`).run(historic, row.id);
  const v1 = ensureInitialRevision(row.id);
  assert.equal(v1.body_text, historic);
  assert.equal(v1.content_hash, proposalContentHash(historic));
});
