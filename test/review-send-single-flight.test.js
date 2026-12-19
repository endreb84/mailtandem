// Phase 3B: repeated rapid "Review & Send" clicks must not create several
// immutable outbound drafts. The guard lives in views/index.html, so these
// tests execute the real shipped block (between the @review-request markers)
// in a vm with fake DOM objects rather than asserting on its source alone.
// The fake button deliberately still dispatches while "disabled": the claim,
// not the DOM flag, is what has to stop a second request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiPath = join(__dirname, "..", "views", "index.html");
const ui = readFileSync(uiPath, "utf8");

function loadGuard(api) {
  const start = ui.indexOf("// @review-request:start");
  const end = ui.indexOf("// @review-request:end");
  assert.ok(start >= 0 && end > start, "expected the review-request block in views/index.html");

  const calls = { requests: [], alerts: [], reviews: [] };
  const context = {
    FormData,
    console,
    alert: (message) => calls.alerts.push(message),
    openReviewDialog: (draft, options) => calls.reviews.push({ draft, options }),
    api: (path, options) => {
      calls.requests.push({ path, options });
      return api(path, options);
    },
  };
  vm.createContext(context);
  vm.runInContext(ui.slice(start, end), context, { filename: "views/index.html" });
  return { context, calls };
}

function fakeButton() {
  const attributes = new Map();
  return {
    dataset: {},
    disabled: false,
    innerHTML: 'Review &amp; Send <svg></svg>',
    get textContent() {
      return this.innerHTML;
    },
    set textContent(value) {
      this.innerHTML = value;
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
  };
}

const noAttachments = { getFiles: () => [], reset() {} };

function replyArgs(overrides = {}) {
  return {
    threadId: 7,
    button: fakeButton(),
    textEl: { value: "A reply the operator typed." },
    fromEl: { value: "info@studio.example.test" },
    attachments: noAttachments,
    onSent: async () => {},
    ...overrides,
  };
}

function deferredApi() {
  let settle;
  const gate = new Promise((resolve) => {
    settle = resolve;
  });
  const api = async () => {
    await gate;
    return { ok: true, json: async () => ({ draft: { id: 101, contentHash: "hash-1" } }) };
  };
  return { api, release: () => settle() };
}

test("the first Review & Send click starts one draft request and marks the button in flight", async () => {
  const { api, release } = deferredApi();
  const { context, calls } = loadGuard(api);
  const args = replyArgs();

  const pending = context.prepareReplyReview(args);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.requests[0].path, "/api/threads/7/reply");
  assert.equal(calls.requests[0].options.method, "POST");
  assert.equal(args.button.disabled, true);
  assert.equal(args.button.dataset.reviewRequest, "in-flight");
  assert.equal(args.button.getAttribute("aria-busy"), "true");
  assert.match(args.button.textContent, /Preparing/);

  release();
  assert.equal(await pending, true);
});

test("a second rapid click while the request is in flight creates no second draft request", async () => {
  const { api, release } = deferredApi();
  const { context, calls } = loadGuard(api);
  const button = fakeButton();
  const textEl = { value: "Only one draft, please." };

  const first = context.prepareReplyReview(replyArgs({ button, textEl }));
  const second = context.prepareReplyReview(replyArgs({ button, textEl }));
  const third = context.prepareReplyReview(replyArgs({ button, textEl }));

  assert.equal(await second, false, "the repeated click is ignored");
  assert.equal(await third, false);
  assert.equal(calls.requests.length, 1, "exactly one draft request reached the server");

  release();
  assert.equal(await first, true);
  assert.equal(calls.reviews.length, 1, "exactly one review dialog opened");
});

test("a successful request opens one review dialog and then releases the button", async () => {
  const { api, release } = deferredApi();
  const { context, calls } = loadGuard(api);
  const args = replyArgs();

  const pending = context.prepareReplyReview(args);
  release();
  await pending;

  assert.equal(calls.reviews.length, 1);
  assert.deepEqual(calls.reviews[0].draft, { id: 101, contentHash: "hash-1" });
  assert.equal(calls.reviews[0].options.onSent, args.onSent, "the caller's onSent survives the guard");
  assert.equal(args.button.disabled, false);
  assert.equal(args.button.dataset.reviewRequest, undefined);
  assert.equal(args.button.getAttribute("aria-busy"), null);
  assert.match(args.button.innerHTML, /Review &amp; Send/, "the original button label is restored");
  assert.deepEqual(calls.alerts, []);
});

test("a rejected draft request re-enables the button, reports the error and keeps the composer intact", async () => {
  const { context, calls } = loadGuard(async () => ({
    ok: false,
    json: async () => ({ error: "message text is required" }),
  }));
  const args = replyArgs({ textEl: { value: "Text the operator must not lose." } });

  assert.equal(await context.prepareReplyReview(args), false);
  assert.equal(args.button.disabled, false, "the operator can try again");
  assert.equal(args.button.dataset.reviewRequest, undefined);
  assert.equal(args.textEl.value, "Text the operator must not lose.", "composer content survives a failure");
  assert.equal(calls.reviews.length, 0, "no fake success state");
  assert.deepEqual(calls.alerts, ["Could not prepare reply: message text is required"]);
});

test("a network failure behaves the same way, and an expired session stays silent", async () => {
  const offline = loadGuard(async () => {
    throw new Error("network down");
  });
  const args = replyArgs({ textEl: { value: "Still here." } });
  assert.equal(await offline.context.prepareReplyReview(args), false);
  assert.equal(args.button.disabled, false);
  assert.equal(args.textEl.value, "Still here.");
  assert.equal(offline.calls.alerts.length, 1);
  assert.match(offline.calls.alerts[0], /Could not prepare reply\. Please check your connection/);

  const loggedOut = loadGuard(async () => {
    throw new Error("unauthorized");
  });
  const other = replyArgs();
  assert.equal(await loggedOut.context.prepareReplyReview(other), false);
  assert.deepEqual(loggedOut.calls.alerts, [], "the login redirect must not also alert");
  assert.equal(other.button.disabled, false);
});

test("a later deliberate Review & Send after editing creates a new draft request", async () => {
  const { context, calls } = loadGuard(async () => ({
    ok: true,
    json: async () => ({ draft: { id: calls.requests.length, contentHash: `hash-${calls.requests.length}` } }),
  }));
  const button = fakeButton();
  const textEl = { value: "First version." };

  assert.equal(await context.prepareReplyReview(replyArgs({ button, textEl })), true);
  textEl.value = "Second, revised version.";
  assert.equal(await context.prepareReplyReview(replyArgs({ button, textEl })), true);

  assert.equal(calls.requests.length, 2, "debounce must not become permanent deduplication");
  assert.equal(calls.reviews.length, 2);
  assert.notEqual(calls.reviews[0].draft.id, calls.reviews[1].draft.id);
  assert.equal(await calls.requests[1].options.body.get("text"), "Second, revised version.");
});

test("an empty composer never reaches the network", async () => {
  const { context, calls } = loadGuard(async () => {
    throw new Error("must not be called");
  });
  assert.equal(await context.prepareReplyReview(replyArgs({ textEl: { value: "   " } })), false);
  assert.equal(calls.requests.length, 0);
  assert.deepEqual(calls.alerts, []);
});

test("both composers go through the shared guard, and only onSent may clear the composer", () => {
  const replyStart = ui.indexOf("document.getElementById('reply-send').addEventListener");
  const replyEnd = ui.indexOf("await loadThreads();", replyStart);
  assert.ok(replyStart !== -1 && replyEnd > replyStart, "expected the reply-send click handler");
  const replyHandler = ui.slice(replyStart, replyEnd);
  assert.match(replyHandler, /prepareReplyReview\(/, "the reply button must use the guarded request");
  assert.ok(!/\bapi\s*\(/.test(replyHandler), "the reply handler must not call the API directly");

  const composeStart = ui.indexOf("document.getElementById('compose-form').addEventListener");
  const composeEnd = ui.indexOf("// ---", composeStart);
  assert.ok(composeStart !== -1 && composeEnd > composeStart, "expected the compose submit handler");
  const composeHandler = ui.slice(composeStart, composeEnd);
  assert.match(composeHandler, /requestDraftReview\(/, "compose must use the same guard");
  assert.ok(!/\bapi\s*\(/.test(composeHandler), "the compose handler must not call the API directly");

  // The composer is emptied only after a send actually happened.
  for (const [handler, reset] of [[replyHandler, "textEl.value = ''"], [composeHandler, "form.reset()"]]) {
    const resetIndex = handler.indexOf(reset);
    const onSentIndex = handler.indexOf("onSent:");
    assert.ok(resetIndex > onSentIndex && onSentIndex !== -1, `${reset} must live inside onSent`);
  }
});
