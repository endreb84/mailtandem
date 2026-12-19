// Pure unit tests for the model-output validator -- no DB, no network. This
// is the piece responsible for "don't let arbitrary model prose drive
// application state" (Phase 1 spec, Step 7/8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateAnalysis } from "../src/agent/analyze-message.js";

test("non-object model output throws, so the caller can mark the task failed instead of storing garbage", () => {
  assert.throws(() => validateAnalysis(null));
  assert.throws(() => validateAnalysis(undefined));
  assert.throws(() => validateAnalysis("just a string"));
  assert.throws(() => validateAnalysis(42));
});

test("unknown category/urgency values fall back to safe defaults instead of propagating arbitrary strings", () => {
  const result = validateAnalysis({ category: "made_up_thing", urgency: "extremely urgent!!" });
  assert.equal(result.category, "other");
  assert.equal(result.urgency, "normal");
});

test("known category/urgency values pass through unchanged", () => {
  const result = validateAnalysis({ category: "partnership", urgency: "high" });
  assert.equal(result.category, "partnership");
  assert.equal(result.urgency, "high");
});

test("relevance_score is clamped to 0-100 and rounded, defaulting to 0 when unparsable", () => {
  assert.equal(validateAnalysis({ relevance_score: 500 }).relevance_score, 100);
  assert.equal(validateAnalysis({ relevance_score: -20 }).relevance_score, 0);
  assert.equal(validateAnalysis({ relevance_score: 42.6 }).relevance_score, 43);
  assert.equal(validateAnalysis({ relevance_score: "not a number" }).relevance_score, 0);
});

test("missing sender info yields an explicit not-enough-information description rather than a guess", () => {
  const result = validateAnalysis({});
  assert.equal(result.sender_description, "Not enough information to describe the sender.");
});

test("reply-decision fields are not part of stored analysis output", () => {
  const result = validateAnalysis({ response_recommended: true, proposed_reply: "Should not be stored here." });
  assert.equal("response_recommended" in result, false);
  assert.equal("proposed_reply" in result, false);
});

test("the model's own notification_opening/notification_briefing pass through when provided", () => {
  const result = validateAnalysis({
    notification_opening: "This one looks worth a reply.",
    notification_briefing: "Jane wants to review Field Ledger and it fits our distribution goals.",
  });
  assert.equal(result.notification_opening, "This one looks worth a reply.");
  assert.equal(result.notification_briefing, "Jane wants to review Field Ledger and it fits our distribution goals.");
});

test("a missing notification_opening/notification_briefing still yields a non-empty, sensible notification", () => {
  const relevant = validateAnalysis({ relevance_score: 90 });
  assert.ok(relevant.notification_opening.length > 0);
  assert.ok(relevant.notification_briefing.length > 0);

  const skip = validateAnalysis({ relevance_score: 5 });
  assert.ok(skip.notification_opening.length > 0);
  assert.notEqual(skip.notification_opening, relevant.notification_opening);
});
