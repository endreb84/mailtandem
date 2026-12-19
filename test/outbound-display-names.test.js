// End-to-end confirmation that the real outbound pipeline -- createReplyDraft
// (src/outbound.js) followed by approveAndSend() using the REAL sendMail
// from src/mailer.js, not an injected stub -- produces the exact
// recipient-visible From header required for each managed identity. See
// src/display-names.js.
import { execFileSync } from "node:child_process";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbDir = mkdtempSync(join(tmpdir(), "mailtandem-test-display-names-"));
process.env.DB_PATH = join(dbDir, "test.sqlite3");
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_MODE = "off";

const { db } = await import("../src/db.js");
const { insertInboundMessage } = await import("../src/inbound-mail.js");
const { createReplyDraft, approveAndSend } = await import("../src/outbound.js");
const { configureMailer } = await import("../src/mailer.js");

function fakeTransport() {
  const calls = [];
  return {
    calls,
    sendMail: async (opts) => {
      calls.push(opts);
      return { messageId: `test-${calls.length}` };
    },
  };
}

let seq = 0;
function seedThread(to) {
  seq += 1;
  const result = insertInboundMessage({
    from: `counterpart${seq}@example.com`,
    to,
    subject: `Display name test ${seq}`,
    text: "Hello, can you help?",
    messageId: `display-name-test-${seq}@example.com`,
    occurredAt: new Date().toISOString(),
  });
  return result.threadId;
}

test("real end-to-end send for the Info identity renders the required From header", async () => {
  const transport = fakeTransport();
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio", transport });

  const threadId = seedThread("info@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Reply body", createdBy: "operator" });
  assert.equal(draft.fromEmail, "info@studio.example.test");

  const result = await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash });
  assert.equal(result.outcome, "sent");

  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0].from, { name: "Cedar Kite Studio", address: "info@studio.example.test" });
});

test("real end-to-end send for the Sam identity renders the required From header", async () => {
  const transport = fakeTransport();
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio", transport });

  const threadId = seedThread("sam@studio.example.test");
  const draft = createReplyDraft({ threadId, bodyText: "Reply body", createdBy: "operator" });
  assert.equal(draft.fromEmail, "sam@studio.example.test");

  const result = await approveAndSend(draft.id, { approvedBy: "operator", expectedContentHash: draft.contentHash });
  assert.equal(result.outcome, "sent");

  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0].from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" });
});

after(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});


test("a persisted draft rejects approval after the configured display name changes", () => {
  const draft = createReplyDraft({ threadId: seedThread("info@studio.example.test"), bodyText: "Reviewed copy." });
  assert.equal(draft.fromLabel, "Cedar Kite Studio <info@studio.example.test>");
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { approveAndSend } from "./src/outbound.js";
    await assert.rejects(approveAndSend(${draft.id}, {
      approvedBy: "operator",
      expectedContentHash: ${JSON.stringify(draft.contentHash)},
      sendMailFn: () => assert.fail("stale draft reached SMTP"),
    }), (error) => error.status === 409 && /sender display name has changed/.test(error.message));
  `], { env: { ...process.env, MAILBOX_DISPLAY_NAMES: '{"info@studio.example.test":"Garden Equipment"}' } });
  assert.equal(db.prepare("SELECT status FROM outbound_drafts WHERE id = ?").get(draft.id).status, "draft");
});
