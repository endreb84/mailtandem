// Phase 3C.1 (D-015): MAIL_AGENT_OPERATOR_EMAIL is its own server-side setting,
// normalized, validated, and never inferred from MAIL_AGENT_NOTIFY_TO.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_NOTIFY_ENABLED = "true";
process.env.MAIL_AGENT_NOTIFY_TO = "notifications@example.test";
process.env.MAIL_AGENT_OPERATOR_EMAIL = "  Operator@Example.TEST \t";

const { OPERATOR_EMAIL, NOTIFY_TO, parseOperatorEmail, isOperatorChannelConfigured } = await import("../src/agent/config.js");

test("the configured operator address is trimmed and lowercased", () => {
  assert.equal(OPERATOR_EMAIL, "operator@example.test");
  assert.equal(isOperatorChannelConfigured(), true);
});

test("operator identity and notification delivery are separate settings", () => {
  assert.equal(NOTIFY_TO, "notifications@example.test");
  assert.notEqual(OPERATOR_EMAIL, NOTIFY_TO.toLowerCase());
  // No operator address at all: the notification address grants nothing.
  assert.deepEqual(parseOperatorEmail(undefined), { email: "", problem: null });
  assert.deepEqual(parseOperatorEmail("   "), { email: "", problem: null });
});

test("an invalid or header-injecting value disables recognition instead of stopping startup", () => {
  for (const raw of ["not-an-email", "operator@example.test\r\nBcc: attacker@example.test", "a b@example.test", "@example.test"]) {
    const parsed = parseOperatorEmail(raw);
    assert.equal(parsed.email, "", raw);
    assert.match(parsed.problem, /not a valid email address/);
  }
});

test("a managed mailbox can never be the operator address", () => {
  for (const raw of ["sam@studio.example.test", " INFO@studio.example.test "]) {
    const parsed = parseOperatorEmail(raw);
    assert.equal(parsed.email, "");
    assert.match(parsed.problem, /managed by this instance/);
  }
});
