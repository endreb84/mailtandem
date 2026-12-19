// Static/structural guard for the core invariant: the agent may read, reason
// and draft, and (as of Phase 1.5) notify the operator internally, but
// nothing under src/agent/ may reach the EXTERNAL send path, sendMail(). This
// is deliberately a source check rather than a runtime one -- it catches the
// mistake (an accidental import, a copy-pasted send call) at the point it's
// introduced, for every file in the directory, not just the ones a
// hand-written runtime test happens to exercise.
//
// notify.js legitimately imports sendOperatorNotification from mailer.js
// (internal-only, never touches a customer thread), so a blanket "must not
// mention mailer.js" check would now false-positive on correct code. What
// actually matters is that the *external* sendMail export specifically is
// never imported or called from here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const agentDir = join(__dirname, "..", "src", "agent");

// Matches `import { sendMail } from "../mailer.js"` and `import { sendMail as x } from ...`
// -- catches an aliased import too, since the call-site regex below wouldn't.
const SEND_MAIL_IMPORT = /import\s*\{[^}]*\bsendMail\b[^}]*\}\s*from\s*["'][^"']*mailer\.js["']/;
const SEND_MAIL_CALL = /\bsendMail\s*\(/;

test("no file under src/agent/ imports the external sendMail() or calls it", () => {
  const files = readdirSync(agentDir).filter((f) => f.endsWith(".js"));
  assert.ok(files.length > 0, "expected to find agent source files");

  for (const file of files) {
    const contents = readFileSync(join(agentDir, file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents), `${file} must not import sendMail from mailer.js`);
    assert.ok(!SEND_MAIL_CALL.test(contents), `${file} must not call sendMail(...)`);
  }
});

test("notify.js only imports the internal notification sender, never sendMail", () => {
  const contents = readFileSync(join(agentDir, "notify.js"), "utf8");
  assert.match(contents, /import\s*\{\s*sendOperatorNotification\s*\}\s*from\s*["'][^"']*mailer\.js["']/);
});

// Phase 2: the outbound approval boundary (see src/outbound.js). server.js
// used to call sendMail() directly from its reply/compose routes, which is
// exactly the "legacy endpoint that can bypass approval" this milestone
// removes -- those routes now only ever create a draft (src/outbound.js's
// createReplyDraft/createComposeDraft), and approveAndSend() is the sole
// path to SMTP. This guards against that direct call being reintroduced.
const srcDir = join(__dirname, "..", "src");

test("server.js does not import or call the external sendMail() directly", () => {
  const contents = readFileSync(join(srcDir, "server.js"), "utf8");
  assert.ok(!SEND_MAIL_IMPORT.test(contents), "server.js must not import sendMail from mailer.js");
  assert.ok(!SEND_MAIL_CALL.test(contents), "server.js must not call sendMail(...)");
});

test("src/outbound.js is the only module (besides mailer.js itself) that imports sendMail from mailer.js", () => {
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".js"));
  const importers = files.filter((f) => {
    if (f === "mailer.js") return false;
    const contents = readFileSync(join(srcDir, f), "utf8");
    return SEND_MAIL_IMPORT.test(contents);
  });
  assert.deepEqual(importers, ["outbound.js"]);
});

// Phase 2B: Sam's trust boundary is unchanged by the approval-workflow
// polish. "Use as reply" copies proposed text into the operator's composer
// and nothing more -- it must not create a draft, approve one, or reach the
// send path. These are source checks for the same reason as the ones above:
// they fail at the point the mistake is introduced, for the whole directory,
// rather than only where a runtime test happens to look.
const OUTBOUND_IMPORT = /from\s*["'][^"']*outbound\.js["']/;
const APPROVE_REFERENCE = /\bapproveAndSend\s*\(|\/approve\b/;

test("no file under src/agent/ imports the outbound module or references approval/discard", () => {
  const files = readdirSync(agentDir).filter((f) => f.endsWith(".js"));
  for (const file of files) {
    const contents = readFileSync(join(agentDir, file), "utf8");
    assert.ok(!OUTBOUND_IMPORT.test(contents), `${file} must not import the outbound module`);
    assert.ok(!APPROVE_REFERENCE.test(contents), `${file} must not reference the approval path`);
    assert.ok(!/\bdiscardDraft\s*\(/.test(contents), `${file} must not discard outbound drafts`);
    assert.ok(!/\bcreateReplyDraft\s*\(|\bcreateComposeDraft\s*\(/.test(contents), `${file} must not create outbound drafts`);
    assert.ok(!/\boutbound_drafts\b/.test(contents), `${file} must not write the outbound draft table directly`);
  }
});

const viewsDir = join(__dirname, "..", "views");

test("the UI reaches the approve endpoint from exactly one place", () => {
  const ui = readFileSync(join(viewsDir, "index.html"), "utf8");
  // Matches the interpolated route as it appears in a real call
  // (`/api/outbound/${id}/approve`), so a prose mention in a comment is not
  // mistaken for a call site.
  const approveCalls = ui.match(/\$\{[^}]*\}\/approve/g) || [];
  assert.equal(approveCalls.length, 1, "there must be exactly one call site for the approve endpoint");

  // ...and it is the Review dialog's explicit "Approve & Send" handler.
  const callIndex = ui.indexOf("}/approve");
  const handlerIndex = ui.indexOf("document.getElementById('review-approve').addEventListener");
  assert.ok(handlerIndex !== -1, "expected the review-approve click handler to exist");
  assert.ok(callIndex > handlerIndex, "the approve call must live inside the review dialog's approve handler");
});

test("the Sam 'Use as reply' handler performs no network call of its own", () => {
  const ui = readFileSync(join(viewsDir, "index.html"), "utf8");
  const start = ui.indexOf("const useReplyBtn = analysisEl.querySelector");
  assert.ok(start !== -1, "expected the Use-as-reply handler to exist");
  // Bounded by the end of the message-rendering loop that contains it.
  const end = ui.indexOf("msgsEl.scrollTop", start);
  assert.ok(end > start, "expected to find the end of the message rendering loop");

  const handler = ui.slice(start, end);
  assert.ok(!/\bapi\s*\(/.test(handler), "Use as reply must not call the application API");
  assert.ok(!/\bfetch\s*\(/.test(handler), "Use as reply must not fetch");
  assert.ok(!/\/api\//.test(handler), "Use as reply must not reference any API route");
  assert.ok(/replyText\.value\s*=/.test(handler), "Use as reply should only populate the reply composer");
  assert.match(handler, /confirm\(['"]Replace what you have written/, "existing composer text must keep overwrite protection");
  assert.match(handler, /thread\.mailbox_address/, "using a suggestion must preserve the thread mailbox identity");
});

test("the Sam panel renders every persisted Phase 3A state without provider error details", () => {
  const ui = readFileSync(join(viewsDir, "index.html"), "utf8");
  assert.match(ui, /suggestion\?\.status === 'suggested'/);
  assert.match(ui, /suggestion\?\.status === 'no_reply'/);
  assert.match(ui, /suggestion\?\.status === 'failed'/);
  assert.match(ui, /suggestion\?\.status === 'pending'/);
  assert.match(ui, /No reply needed/);
  assert.match(ui, /Reply suggestion unavailable/);
  assert.ok(!/replySuggestion\.error/i.test(ui), "the browser must not render internal suggestion errors");
});

// Phase 3C.1 (D-015): the operator reply channel. Recognizing an operator email
// grants no send authority, so the modules that classify, store and acknowledge
// operator mail must be structurally unable to reach customer SMTP, the
// outbound approval workflow, or outbound drafts -- and only ever address the
// configured notification recipient.
const OPERATOR_CHANNEL_FILES = ["operator-channel.js", "operator-notifications.js", "message-ids.js", "sam-identity.js", "inbound-mail.js"];

test("the operator channel modules cannot reach customer SMTP, approval, or outbound drafts", () => {
  for (const file of OPERATOR_CHANNEL_FILES) {
    const contents = readFileSync(join(srcDir, file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents), `${file} must not import sendMail`);
    assert.ok(!SEND_MAIL_CALL.test(contents), `${file} must not call sendMail(...)`);
    assert.ok(!OUTBOUND_IMPORT.test(contents), `${file} must not import the outbound module`);
    assert.ok(!APPROVE_REFERENCE.test(contents), `${file} must not reference the approval path`);
    assert.ok(!/\bcreateReplyDraft\b|\bcreateComposeDraft\b|\bdiscardDraft\b/.test(contents), `${file} must not touch drafts`);
    assert.ok(!/\boutbound_drafts\b/.test(contents), `${file} must not read or write outbound drafts`);
  }
  for (const file of ["operator-channel.js", "operator-notifications.js"]) {
    const contents = readFileSync(join(srcDir, file), "utf8");
    const mailerImports = [...contents.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*mailer\.js["']/g)].map((m) => m[1].trim());
    assert.deepEqual(mailerImports, ["sendOperatorNotification"], `${file} may only import the internal notification sender`);
  }
});

test("Telegram channel cannot reach customer SMTP, drafts, approval, or model calls", () => {
  for (const file of ["telegram/channel.js", "telegram/client.js", "telegram/config.js"]) {
    const contents = readFileSync(join(srcDir, file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents), `${file} must not import sendMail`);
    assert.ok(!SEND_MAIL_CALL.test(contents), `${file} must not call customer SMTP`);
    assert.ok(!OUTBOUND_IMPORT.test(contents), `${file} must not import outbound`);
    assert.ok(!APPROVE_REFERENCE.test(contents), `${file} must not reference approval`);
    assert.ok(!/\bcreateReplyDraft\b|\bcreateComposeDraft\b|\bapproveAndSend\b|\boutbound_drafts\b/.test(contents), `${file} must not create, approve or mutate drafts`);
    assert.ok(!/openai|chatJSON|generateReplySuggestion|processPendingReplySuggestion/i.test(contents), `${file} must not invoke an LLM or revise suggestions`);
  }
});

test("revision persistence and generation modules cannot reach customer SMTP, drafts, or approval", () => {
  for (const file of ["revisions.js", "telegram/revision-intake.js", "agent/reply-revisions.js"]) {
    const contents = readFileSync(join(srcDir, file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents), `${file} must not import sendMail`);
    assert.ok(!SEND_MAIL_CALL.test(contents), `${file} must not call customer SMTP`);
    assert.ok(!OUTBOUND_IMPORT.test(contents), `${file} must not import outbound`);
    assert.ok(!APPROVE_REFERENCE.test(contents), `${file} must not reference the approval endpoint`);
    assert.ok(!/\bcreateReplyDraft\b|\bcreateComposeDraft\b|\bapproveAndSend\b|\boutbound_drafts\b/.test(contents), `${file} must not create, approve or mutate drafts`);
  }
});

test("Sam's chat module (D-023) cannot reach customer SMTP, drafts, approval or Telegram send actions", () => {
  const contents = readFileSync(join(srcDir, "agent", "sam-chat.js"), "utf8");
  assert.ok(!SEND_MAIL_IMPORT.test(contents) && !SEND_MAIL_CALL.test(contents), "sam-chat.js must not reach customer SMTP");
  assert.ok(!/mailer\.js/.test(contents), "sam-chat.js must not import the mailer at all");
  assert.ok(!OUTBOUND_IMPORT.test(contents), "sam-chat.js must not import outbound");
  assert.ok(!APPROVE_REFERENCE.test(contents), "sam-chat.js must not reference approval");
  assert.ok(!/\bapproveAndSend\b|\bcreateReplyDraft\b|\bcreateRevisionReplyDraft\b|\bcreateRevisionFollowUpDraft\b|\boutbound_drafts\b/.test(contents));
  assert.ok(!/telegram_send_actions|telegram_send_confirmations|storeTelegramCallback|telegram-approval\.js/.test(contents), "no path to the Telegram approval machinery");
  assert.ok(!/\b(findOrCreateThread|deleteThread)\b/.test(contents), "sam-chat.js never creates or deletes a conversation");
  // Its only write paths are the chat request row, the outbox, the D-017
  // revision intake, the requested-draft store and (D-025/D-026) the new-email
  // and follow-up proposal store. threading.js is imported for the pure
  // replySubjectForThread() only.
  const imports = [...contents.matchAll(/from\s*["']([^"']+)["']/g)].map((m) => m[1]).sort();
  assert.deepEqual(imports, [
    "../compose-proposals.js", "../db.js", "../display-names.js", "../managed-addresses.js", "../revisions.js",
    "../sam-identity.js", "../sanitize-error.js", "../search.js", "../telegram/controls.js",
    "../telegram/outbox.js", "../telegram/revision-intake.js", "../text-normalize.js", "../threading.js", "../typography.js",
    "./compose-email.js", "./config.js", "./context.js", "./openai-client.js", "./reply-context.js", "./reply-revisions.js", "./reply-suggestions.js",
  ]);
});

test("D-025/D-026: new-email and follow-up persistence and generation cannot reach customer SMTP, drafts or approval", () => {
  for (const file of ["compose-proposals.js", "agent/compose-email.js"]) {
    const contents = readFileSync(join(srcDir, file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents) && !SEND_MAIL_CALL.test(contents), `${file} must not reach customer SMTP`);
    assert.ok(!/mailer\.js/.test(contents), `${file} must not import the mailer`);
    assert.ok(!OUTBOUND_IMPORT.test(contents), `${file} must not import outbound`);
    assert.ok(!APPROVE_REFERENCE.test(contents), `${file} must not reference approval`);
    assert.ok(!/\bapproveAndSend\b|\bcreateComposeDraft\b|\bcreateRevisionComposeDraft\b|\bcreateRevisionFollowUpDraft\b|\boutbound_drafts\b/.test(contents), `${file} must not create or read drafts`);
    assert.ok(!/\b(findOrCreateThread|deleteThread)\b/.test(contents), `${file} must not create or delete a conversation`);
    assert.ok(!/INSERT INTO telegram_send_actions|UPDATE telegram_send_actions|telegram-approval\.js/.test(contents), `${file} must not create or change approvals`);
  }
  // The persistence module never calls a model either.
  assert.ok(!MODEL_REFERENCE.test(readFileSync(join(srcDir, "compose-proposals.js"), "utf8")));
});

test("acknowledgements are addressed from configuration only, never from a stored message", () => {
  const channel = readFileSync(join(srcDir, "operator-channel.js"), "utf8");
  assert.match(channel, /notifyTo: NOTIFY_TO,/);
  assert.ok(!/\bto:\s*(message|row|claimed)\./.test(channel), "no recipient may be taken from an operator message");
  const notifications = readFileSync(join(srcDir, "operator-notifications.js"), "utf8");
  assert.match(notifications, /to: record\.notify_to,/, "a notification is only ever sent to the address recorded from configuration");
});

test("the browser has no route that creates, relinks or marks an operator message", () => {
  const server = readFileSync(join(srcDir, "server.js"), "utf8");
  assert.ok(!/app\.(post|put|patch|delete|all)\(\s*["'`]\/api\/operator/.test(server), "operator messages are read-only over the API");
  assert.ok(!/\/api\/[^"'`]*operator[^"'`]*["'`],\s*express\.json/.test(server));
  const routes = [...server.matchAll(/app\.(get|post|put|patch|delete|all)\(\s*["'`](\/api\/operator[^"'`]*)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(routes, ["get /api/operator-messages", "get /api/operator-messages/:id/attachments/:attachmentId"]);
});

test("operator notes render as a separate, read-only internal section, never as transcript messages", () => {
  const ui = readFileSync(join(viewsDir, "index.html"), "utf8");
  const start = ui.indexOf("function renderOperatorNote(");
  const end = ui.indexOf("\n}\n", ui.indexOf("function renderOperatorNotesSection("));
  assert.ok(start !== -1 && end > start, "expected the operator note renderers");
  const renderers = ui.slice(start, end);
  assert.ok(!/\bapi\s*\(|\bfetch\s*\(/.test(renderers), "rendering a note makes no request");
  assert.match(renderers, /escapeHtml\(note\.bodyText\)/);
  assert.ok(!/['"]msg\b/.test(renderers), "a note is never styled as a customer message");

  const operatorCalls = ui.match(/api\(\s*['"`]\/api\/operator[^)]*\)/g) || [];
  assert.deepEqual(operatorCalls, ["api('/api/operator-messages')"], "the UI only ever reads operator messages");
});

// Phase 3C.2C (D-018): Telegram gains exactly one send authority, a validated
// Confirm Send callback, and it must terminate in the existing guarded outbound
// pipeline. These source checks pin that boundary for every file, not only the
// paths a runtime test happens to exercise.
function sourceFiles(dir = srcDir) {
  const files = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) files.push(...sourceFiles(full));
    else if (name.name.endsWith(".js")) files.push(full);
  }
  return files;
}
const relativeSrc = (file) => file.slice(srcDir.length + 1);
const MODEL_REFERENCE = /openai|chatJSON|generateReplySuggestion|processPendingReplySuggestion|generateReplyRevision|processPendingReplyRevision|analyzeMessage|analyze-message|reply-suggestions\.js|reply-revisions\.js/i;

test("only server.js (browser) and telegram-approval.js (Telegram) can reach approveAndSend or create an outbound draft from a revision", () => {
  // Comment lines (JS and SQL) may describe the pipeline; only code counts.
  const code = (file) => readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*|--)/.test(line)).join("\n");
  const callers = (name) => sourceFiles()
    .filter((file) => new RegExp(`\\b${name}\\s*\\(`).test(code(file)))
    .map(relativeSrc)
    .sort();
  assert.deepEqual(callers("approveAndSend"), ["outbound.js", "server.js", "telegram-approval.js"]);
  assert.deepEqual(callers("createRevisionReplyDraft"), ["outbound.js", "telegram-approval.js"]);
  assert.deepEqual(callers("createRevisionComposeDraft"), ["outbound.js", "telegram-approval.js"]);
  assert.deepEqual(callers("createRevisionFollowUpDraft"), ["outbound.js", "telegram-approval.js"]);
  const outboundImporters = sourceFiles().filter((file) => OUTBOUND_IMPORT.test(readFileSync(file, "utf8"))).map(relativeSrc).sort();
  assert.deepEqual(outboundImporters, ["server.js", "telegram-approval.js"]);
});

test("every Telegram module (text, revisions, Revise, Cancel, Send, Confirm) is structurally unable to reach SMTP, drafts or approval", () => {
  const telegramFiles = readdirSync(join(srcDir, "telegram")).filter((file) => file.endsWith(".js"));
  assert.ok(telegramFiles.includes("controls.js") && telegramFiles.includes("callback-data.js") && telegramFiles.includes("outbox.js"));
  for (const file of telegramFiles) {
    const contents = readFileSync(join(srcDir, "telegram", file), "utf8");
    assert.ok(!SEND_MAIL_IMPORT.test(contents) && !SEND_MAIL_CALL.test(contents), `telegram/${file} must not reach customer SMTP`);
    assert.ok(!/mailer\.js/.test(contents), `telegram/${file} must not import the mailer at all`);
    assert.ok(!OUTBOUND_IMPORT.test(contents), `telegram/${file} must not import outbound`);
    assert.ok(!/\bapproveAndSend\b|\bcreateReplyDraft\b|\bcreateRevisionReplyDraft\b|\bcreateRevisionComposeDraft\b|\bcreateRevisionFollowUpDraft\b|\boutbound_drafts\b/.test(contents), `telegram/${file} must not create, approve or read drafts`);
    assert.ok(!/from\s*["'][^"']*telegram-approval\.js["']/.test(contents), `telegram/${file} must not import the approval processor`);
    assert.ok(!MODEL_REFERENCE.test(contents), `telegram/${file} must not invoke a model`);
  }
});

test("the approval processor has no model, prompt or revision-generation dependency, and never calls SMTP directly", () => {
  const contents = readFileSync(join(srcDir, "telegram-approval.js"), "utf8");
  assert.ok(!MODEL_REFERENCE.test(contents), "no LLM may run between Telegram approval and SMTP");
  assert.ok(!/from\s*["'][^"']*agent\//.test(contents), "the processor imports nothing from src/agent/");
  assert.ok(!SEND_MAIL_IMPORT.test(contents) && !/mailer\.js/.test(contents), "SMTP is reached only through approveAndSend()");
  assert.match(contents, /approvalChannel: "telegram"/);
});

test("only the validated Confirm Send handler creates a Telegram approval", () => {
  const writers = sourceFiles().filter((file) => /INSERT INTO telegram_send_actions/.test(readFileSync(file, "utf8"))).map(relativeSrc);
  assert.deepEqual(writers, ["telegram/controls.js"]);
  const controls = readFileSync(join(srcDir, "telegram", "controls.js"), "utf8");
  const insertAt = controls.indexOf("INSERT INTO telegram_send_actions");
  const confirmAt = controls.indexOf("function handleConfirm(");
  const nextFunction = controls.indexOf("\nfunction ", confirmAt + 1);
  assert.ok(confirmAt !== -1 && insertAt > confirmAt && insertAt < nextFunction, "the insert lives inside handleConfirm only");
  const confirmBody = controls.slice(confirmAt, nextFunction);
  assert.ok(confirmBody.indexOf("validateSendContext(control)") < confirmBody.indexOf("INSERT INTO telegram_send_actions"));
  assert.ok(confirmBody.indexOf("expires_at") < confirmBody.indexOf("INSERT INTO telegram_send_actions"));

  // Free-form text intake still has no path to controls or approval.
  const intake = readFileSync(join(srcDir, "telegram", "revision-intake.js"), "utf8");
  assert.ok(!/controls\.js|telegram_send_actions|telegram_send_confirmations/.test(intake));
});

test("the webhook never awaits customer SMTP: a stored Confirm Send only wakes the processor after responding", () => {
  const server = readFileSync(join(srcDir, "server.js"), "utf8");
  const start = server.indexOf('"/integrations/telegram/webhook"');
  const end = server.indexOf("\n);\n", start);
  const route = server.slice(start, end);
  assert.ok(!/approveAndSend|processTelegramSendAction|createRevisionReplyDraft/.test(route));
  assert.ok(route.indexOf("res.status(200)") < route.indexOf("kickTelegramApprovalProcessor"));
});
