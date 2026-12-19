// Pure config tests -- no DB. Covers "invalid" as distinct from "missing"
// (test/notify-missing-address.test.js covers missing), and confirms a
// CRLF-laden address is rejected at the configuration layer itself, not just
// relied on to be caught later when building the notification.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = "not-an-email\r\nBcc: attacker@example.com";

const { NOTIFY_TO, isNotifyConfigured } = await import("../src/agent/config.js");

test("a malformed/CRLF-laden MAIL_AGENT_NOTIFY_TO is rejected even when enabled=true", () => {
  assert.equal(NOTIFY_TO, "");
  assert.equal(isNotifyConfigured(), false);
});
