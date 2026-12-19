// Phase 3C.2C (D-018): the only format Sam puts in Telegram callback_data.
// It holds a version tag, a one-letter action and an opaque random token --
// never a customer, thread, suggestion or revision id, a hash, a recipient or
// an approval state. Anything that does not match exactly is ignored.
import { randomBytes } from "node:crypto";

// 24 random bytes = 192 bits, 32 base64url characters. The whole callback
// string stays well under Telegram's 64-byte callback_data limit.
export const CONTROL_TOKEN_BYTES = 24;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const CALLBACK_RE = /^c1:([srcyb]):([A-Za-z0-9_-]{32})$/;

const ACTION_CODES = Object.freeze({ send: "s", revise: "r", cancel: "c", confirm: "y", back: "b" });
const ACTIONS_BY_CODE = Object.freeze(Object.fromEntries(Object.entries(ACTION_CODES).map(([name, code]) => [code, name])));

export function generateControlToken() {
  return randomBytes(CONTROL_TOKEN_BYTES).toString("base64url");
}

export function callbackData(action, token) {
  const code = ACTION_CODES[action];
  if (!code || !TOKEN_RE.test(token)) throw new Error("invalid Telegram control");
  return `c1:${code}:${token}`;
}

/** { action, token } for a well-formed Sam callback, otherwise null. */
export function parseCallbackData(data) {
  if (typeof data !== "string" || data.length > 64) return null;
  const match = CALLBACK_RE.exec(data);
  return match ? { action: ACTIONS_BY_CODE[match[1]], token: match[2] } : null;
}

export function proposalKeyboard(token) {
  return {
    inline_keyboard: [[
      { text: "Send", callback_data: callbackData("send", token) },
      { text: "Revise", callback_data: callbackData("revise", token) },
      { text: "Cancel", callback_data: callbackData("cancel", token) },
    ]],
  };
}

export function confirmationKeyboard(token) {
  return {
    inline_keyboard: [[
      { text: "Confirm Send", callback_data: callbackData("confirm", token) },
      { text: "Back", callback_data: callbackData("back", token) },
    ]],
  };
}

export function reviseForceReply(version) {
  return { force_reply: true, input_field_placeholder: `Changes for proposal v${version}` };
}
