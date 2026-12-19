// Phase 3C.1 (D-015): Message-ID generation and header parsing used to
// correlate operator replies with persisted notifications. Pure functions, no DB.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MESSAGE_ID_HEADER_CHARS,
  generateNotificationMessageId,
  isNotificationMessageId,
  normalizeMessageId,
  parseMessageIdList,
} from "../src/message-ids.js";

test("generated notification Message-IDs are standards-shaped, under our domain, and unique", () => {
  const ids = new Set();
  for (let i = 0; i < 2000; i++) {
    const id = generateNotificationMessageId();
    assert.match(id, /^<sam-notify-[0-9a-f-]{36}@studio\.example\.test>$/);
    assert.ok(isNotificationMessageId(id));
    assert.equal(normalizeMessageId(id), id, "a generated id is already canonical");
    ids.add(id);
  }
  assert.equal(ids.size, 2000);
});

test("only the exact generated shape counts as one of our notification ids", () => {
  const valid = "<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>";
  assert.ok(isNotificationMessageId(valid));
  for (const other of [
    "sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test",
    "<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test.evil.test>",
    "<sam-notify-11111111-2222-4333-8444-555555555555@example.com>",
    "<sam-notify-guess@studio.example.test>",
    "<SAM-NOTIFY-11111111-2222-4333-8444-555555555555@STUDIO.EXAMPLE.TEST>",
    `${valid} `,
    undefined,
    null,
    42,
  ]) {
    assert.equal(isNotificationMessageId(other), false, String(other));
  }
});

test("a References header yields every id in order; folded whitespace is tolerated", () => {
  const header = " <root@mail.example.test>\t<sam-notify-a@studio.example.test>\n <reply@mail.example.test>";
  assert.deepEqual(parseMessageIdList(header), ["<root@mail.example.test>", "<sam-notify-a@studio.example.test>", "<reply@mail.example.test>"]);
});

test("the leading space a folded Message-ID header leaves behind is normalized away", () => {
  assert.equal(normalizeMessageId(" <CAabc123@mail.gmail.example>"), "<CAabc123@mail.gmail.example>");
  assert.equal(normalizeMessageId("CAbare@mail.example.test"), "<CAbare@mail.example.test>");
});

test("malformed or hostile header values produce no ids", () => {
  for (const value of [
    "",
    "no ids here",
    "<no-at-sign>",
    "<a@b@c>",
    "<has space@example.test>",
    "<ctl\0@example.test>",
    "two bare@one.test tokens@two.test",
    "x".repeat(MAX_MESSAGE_ID_HEADER_CHARS + 1),
    undefined,
    null,
    { toString: () => "<a@b.test>" },
  ]) {
    assert.deepEqual(parseMessageIdList(value), [], JSON.stringify(String(value)).slice(0, 40));
  }
});

test("a header naming more than one id is not a single Message-ID", () => {
  assert.equal(normalizeMessageId("<a@x.test> <b@x.test>"), null);
});

test("a very long References header is capped rather than parsed without bound", () => {
  const header = Array.from({ length: 300 }, (_, i) => `<id${i}@x.test>`).join(" ");
  assert.equal(parseMessageIdList(header).length, 100);
});
