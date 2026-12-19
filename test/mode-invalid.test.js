// The core safety invariant for Phase 1: there is no send mode, and anything
// unrecognized (a typo, a stale/future value) must fail safe to "off" rather
// than being silently honored.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.MAIL_AGENT_MODE = "send"; // not a real Phase 1 mode -- must not be honored

const { AGENT_MODE, isObserveMode } = await import("../src/agent/config.js");

test("an unrecognized MAIL_AGENT_MODE value falls back to off, never to a send-capable mode", () => {
  assert.equal(AGENT_MODE, "off");
  assert.equal(isObserveMode(), false);
});
