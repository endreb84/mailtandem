// Direct unit tests of src/mailer.js's sendMail()/sendOperatorNotification()
// header construction and their independence from each other. The full
// pipeline (outbound.js draft -> approveAndSend -> real sendMail) is covered
// separately in test/outbound-display-names.test.js; this file isolates
// mailer.js's own contract using an injected fake transport (configureMailer's
// `transport` param), never a real SMTP connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { configureMailer, sendMail, sendOperatorNotification } from "../src/mailer.js";

function fakeTransport() {
  const calls = [];
  return {
    calls,
    sendMail: async (opts) => {
      calls.push(opts);
      return { messageId: `fake-${calls.length}` };
    },
  };
}

test("sendMail() builds the required From header for the Info identity", async () => {
  const transport = fakeTransport();
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio", transport });

  const result = await sendMail({ from: "info@studio.example.test", to: "customer@example.com", subject: "s", text: "t" });

  assert.equal(result.outcome, "sent");
  assert.deepEqual(transport.calls[0].from, { name: "Cedar Kite Studio", address: "info@studio.example.test" });
});

test("sendMail() builds the required From header for the Sam identity", async () => {
  const transport = fakeTransport();
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio", transport });

  const result = await sendMail({ from: "sam@studio.example.test", to: "customer@example.com", subject: "s", text: "t" });

  assert.equal(result.outcome, "sent");
  assert.deepEqual(transport.calls[0].from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" });
});

test("a forged/extraneous caller-supplied display name cannot influence the SMTP From header", async () => {
  const transport = fakeTransport();
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Cedar Kite Studio", transport });

  await sendMail({
    from: "sam@studio.example.test",
    to: "customer@example.com",
    subject: "s",
    text: "t",
    // Neither of these is a real parameter sendMail() accepts -- if a future
    // caller (or a compromised client) ever tried to smuggle a name through
    // an extra field, it must still be silently dropped, never used.
    fromName: "Totally Fake Corp",
    displayName: "Totally Fake Corp",
  });

  assert.deepEqual(transport.calls[0].from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" });
});

// --- Phase 3C.1 (D-015): internal notifications come from Sam ---------------

const NOTIFICATION_ID = "<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>";

test("sendOperatorNotification() always sends as Sam, replyable to Sam, with the caller's persisted Message-ID", async () => {
  const transport = fakeTransport();
  // Legacy notification settings, and an Info-looking fromAddress, must have no effect any more.
  configureMailer({ fromAddress: "info@studio.example.test", fromName: "Internal Ops Name", transport });

  const result = await sendOperatorNotification({ to: "operator@example.test", subject: "s", text: "t", messageId: NOTIFICATION_ID });

  assert.deepEqual(result, { outcome: "sent", messageId: NOTIFICATION_ID });
  const [mail] = transport.calls;
  assert.deepEqual(mail.from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" });
  assert.equal(mail.replyTo, "sam@studio.example.test");
  assert.equal(mail.messageId, NOTIFICATION_ID);
  assert.equal(mail.headers["Auto-Submitted"], "auto-generated");
  assert.equal(mail.headers["X-Auto-Response-Suppress"], "All");
  assert.equal(mail.inReplyTo, undefined);
  assert.equal(mail.references, undefined);
});

test("sendOperatorNotification() ignores any caller attempt to choose the sender, reply-to, copies, headers or attachments", async () => {
  const transport = fakeTransport();
  configureMailer({ transport });

  await sendOperatorNotification({
    to: "operator@example.test",
    subject: "s",
    text: "t",
    messageId: NOTIFICATION_ID,
    // None of these are parameters of sendOperatorNotification().
    from: "info@studio.example.test",
    fromName: "Totally Fake Corp",
    replyTo: "attacker@example.test",
    cc: "attacker@example.test",
    bcc: "attacker@example.test",
    headers: { Bcc: "attacker@example.test" },
    attachments: [{ filename: "x.txt", content: Buffer.from("x") }],
    autoSubmitted: "no",
  });

  const [mail] = transport.calls;
  assert.deepEqual(mail.from, { name: "Sam | Cedar Kite Studio", address: "sam@studio.example.test" });
  assert.equal(mail.replyTo, "sam@studio.example.test");
  assert.deepEqual(Object.keys(mail).sort(), ["from", "headers", "messageId", "replyTo", "subject", "text", "to"]);
  assert.deepEqual(mail.headers, { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" });
});

test("sendOperatorNotification() refuses to send without an application-generated notification Message-ID", async () => {
  const transport = fakeTransport();
  configureMailer({ transport });

  for (const messageId of [undefined, "", "<customer-id@example.com>", "<sam-notify-not-a-uuid@studio.example.test>", `${NOTIFICATION_ID}\r\nBcc: x@example.test`]) {
    const result = await sendOperatorNotification({ to: "operator@example.test", subject: "s", text: "t", messageId });
    assert.equal(result.outcome, "failed");
  }
  assert.equal(transport.calls.length, 0);
});

test("acknowledgement threading headers are reduced to bare Message-ID tokens", async () => {
  const transport = fakeTransport();
  configureMailer({ transport });

  await sendOperatorNotification({
    to: "operator@example.test",
    subject: "Re: s",
    text: "t",
    messageId: NOTIFICATION_ID,
    inReplyTo: " <reply-1@mail.example.test>\r\nBcc: attacker@example.test",
    references: ["<sam-notify-root@studio.example.test>", "junk\r\nX-Evil: 1", "<reply-1@mail.example.test>"],
    autoSubmitted: "auto-replied",
  });

  const [mail] = transport.calls;
  assert.equal(mail.inReplyTo, "<reply-1@mail.example.test>");
  assert.deepEqual(mail.references, ["<sam-notify-root@studio.example.test>", "<reply-1@mail.example.test>"]);
  assert.equal(mail.headers["Auto-Submitted"], "auto-replied");
});
