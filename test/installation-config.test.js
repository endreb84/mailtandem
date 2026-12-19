import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hashPassword } from "../src/password.js";

const configured = {
  ...process.env,
  MANAGED_ADDRESSES: "frontdesk@workshop.example.test,quill@workshop.example.test",
  MAIL_AGENT_ADDRESS: "quill@workshop.example.test",
  MAIL_AGENT_NAME: "Quill",
  MAIL_AGENT_OPERATOR_NAME: "Robin",
  MAIL_AGENT_ORGANIZATION: "Cedar Kite Studio",
  MAIL_AGENT_OPERATOR_EMAIL: "robin@example.test",
  MAILBOX_DISPLAY_NAMES: '{"quill@workshop.example.test":"Quill | Customer Support"}',
  OPERATOR_USERNAME: "inbox-operator",
  OPERATOR_PASSWORD_HASH: hashPassword("fictional configuration test password"),
  INBOUND_API_TOKEN: "i".repeat(40),
};

function run(env, program = 'await import("./src/server.js");') {
  return spawnSync(process.execPath, ["--input-type=module", "-e", program], { env, encoding: "utf8" });
}

test("startup rejects missing login credentials and an unmanaged assistant mailbox", () => {
  for (const [changes, error] of [
    [{ OPERATOR_USERNAME: "" }, /OPERATOR_USERNAME/],
    [{ OPERATOR_PASSWORD_HASH: "invalid" }, /OPERATOR_PASSWORD_HASH/],
    [{ MANAGED_ADDRESSES: "", MAILBOX_DISPLAY_NAMES: "{}" }, /MANAGED_ADDRESSES/],
    [{ MAIL_AGENT_ADDRESS: "outside@example.test" }, /MAIL_AGENT_ADDRESS/],
    [{ MAILBOX_DISPLAY_NAMES: '{"outside@example.test":"Unmanaged"}' }, /MAILBOX_DISPLAY_NAMES/],
  ]) {
    const result = run({ ...configured, ...changes });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
});

test("configured identity drives prompts, the notification sender and the inbound operator channel", () => {
  const result = run(configured, `
    import assert from "node:assert/strict";
    import { classifyInbound } from "./src/operator-channel.js";
    import { SYSTEM_INSTRUCTIONS } from "./src/agent/analyze-message.js";
    import { SAM_SIGNATURE } from "./src/agent/compose-email.js";
    import { configureMailer, sendOperatorNotification } from "./src/mailer.js";
    import { generateNotificationMessageId } from "./src/message-ids.js";

    assert.match(SYSTEM_INSTRUCTIONS, /Your name is Quill/);
    assert.match(SYSTEM_INSTRUCTIONS, /help Robin manage/);
    assert.equal(SAM_SIGNATURE, "Best,\\nQuill\\nCedar Kite Studio");
    const id = generateNotificationMessageId();
    assert.ok(id.endsWith("@workshop.example.test>"));
    const from = "robin@example.test";
    assert.equal(classifyInbound({ from, to: "quill@workshop.example.test" }).classification, "operator-unlinked");
    assert.equal(classifyInbound({ from, to: "frontdesk@workshop.example.test" }).classification, "external");
    let mail;
    configureMailer({ transport: { sendMail: async (value) => { mail = value; } } });
    const result = await sendOperatorNotification({ to: from, messageId: id, subject: "Fictional alert", text: "Content" });
    assert.equal(result.outcome, "sent");
    assert.deepEqual(mail.from, { name: "Quill | Customer Support", address: "quill@workshop.example.test" });
    assert.equal(mail.replyTo, "quill@workshop.example.test");
  `);
  assert.equal(result.status, 0, result.stderr);
});
