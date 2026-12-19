// The trusted server-side sender-address -> display-name mapping (see
// src/display-names.js). Deliberately separate from unmanaged-address
// rejection, which is enforced upstream in src/outbound.js (isManagedAddress)
// -- this module is presentation only and is tested purely on its lookup
// behavior, not on authorization.
import { test } from "node:test";
import assert from "node:assert/strict";
import { displayNameForSender } from "../src/display-names.js";

test("info@studio.example.test maps to the required display name", () => {
  assert.equal(displayNameForSender("info@studio.example.test"), "Cedar Kite Studio");
});

test("sam@studio.example.test maps to the required display name", () => {
  assert.equal(displayNameForSender("sam@studio.example.test"), "Sam | Cedar Kite Studio");
});

test("lookup is case-insensitive and trims whitespace, like isManagedAddress", () => {
  assert.equal(displayNameForSender("  Sam@studio.example.test  "), "Sam | Cedar Kite Studio");
});

test("an address with no explicit mapping falls back to the bare address", () => {
  assert.equal(displayNameForSender("future-identity@studio.example.test"), "");
});

test("empty/missing address has no display name", () => {
  assert.equal(displayNameForSender(""), "");
  assert.equal(displayNameForSender(undefined), "");
});
