// RFC 5322 Message-ID handling for the operator channel (Phase 3C.1, D-015).
//
// Internal notifications carry an application-generated Message-ID, persisted
// in operator_notifications before the email is handed to SMTP. An operator's
// reply is correlated back to it only through the In-Reply-To / References
// headers parsed here -- never through the subject line.
//
// Inbound header values arrive as plain strings from the Worker's minimal
// parser, which joins folded header lines with a space. Parsing bounds input
// and rejects whitespace and control characters inside IDs.
import { randomUUID } from "node:crypto";
import { SAM_ADDRESS } from "./sam-identity.js";

// Generate notification IDs under the configured sender domain.
const notificationDomain = SAM_ADDRESS.split("@")[1];
const NOTIFICATION_ID_RE =
  /^<sam-notify-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@[a-z0-9.-]+>$/;

// A References header on a long thread lists every ancestor; far more than
// this is not a real reply chain. Input past the character cap is ignored.
export const MAX_MESSAGE_ID_HEADER_CHARS = 16_000;
const MAX_IDS_PER_HEADER = 100;
const MAX_ID_CHARS = 998; // RFC 5322 line limit

// id-left "@" id-right inside angle brackets; no whitespace, control
// characters, brackets or a second "@" anywhere in it.
const BRACKETED_ID_RE = /<([^<>@\x00-\x20\x7F]+@[^<>@\x00-\x20\x7F]+)>/g;
const BARE_ID_RE = /^[^<>@\x00-\x20\x7F]+@[^<>@\x00-\x20\x7F]+$/;

/** Generate a notification ID in the configured agent mailbox domain. */
export function generateNotificationMessageId() {
  if (!notificationDomain) throw new Error("Agent mailbox is required to generate a notification Message-ID.");
  return `<sam-notify-${randomUUID()}@${notificationDomain}>`;
}

/** True only for the exact canonical shape generateNotificationMessageId() produces. */
export function isNotificationMessageId(value) {
  return typeof value === "string" && NOTIFICATION_ID_RE.test(value) && value.endsWith(`@${notificationDomain}>`);
}

/**
 * Every well-formed Message-ID in a header value, in header order, as
 * canonical `<left@right>` strings. A value with no bracketed id that is
 * itself a single bare `left@right` token (a non-compliant client) is
 * accepted as that one id. Anything else yields an empty list.
 */
export function parseMessageIdList(value) {
  if (typeof value !== "string" || !value || value.length > MAX_MESSAGE_ID_HEADER_CHARS) return [];
  const ids = [];
  for (const match of value.matchAll(BRACKETED_ID_RE)) {
    if (match[0].length > MAX_ID_CHARS) continue;
    ids.push(match[0]);
    if (ids.length >= MAX_IDS_PER_HEADER) break;
  }
  if (ids.length) return ids;
  const bare = value.trim();
  return BARE_ID_RE.test(bare) && bare.length + 2 <= MAX_ID_CHARS ? [`<${bare}>`] : [];
}

/** The single canonical id of a Message-ID header, or null. */
export function normalizeMessageId(value) {
  const ids = parseMessageIdList(value);
  return ids.length === 1 ? ids[0] : null;
}
