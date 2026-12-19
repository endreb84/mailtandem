import { isMailboxAddress } from "../email-address.js";
export { AGENT_NAME, OPERATOR_NAME } from "../sam-identity.js";
import { isManagedAddress } from "../managed-addresses.js";

// Phase 1 operating mode. Only "off" and "observe" exist right now -- there is
// no send mode yet, deliberately: the agent may read, reason and draft, but
// it must never be able to dispatch anything on its own. Anything unset or
// unrecognized falls back to "off" rather than guessing.
const VALID_MODES = new Set(["off", "observe"]);
const rawMode = (process.env.MAIL_AGENT_MODE || "off").trim().toLowerCase();

export const AGENT_MODE = VALID_MODES.has(rawMode) ? rawMode : "off";
if (rawMode && !VALID_MODES.has(rawMode)) {
  console.warn(
    `mail agent: MAIL_AGENT_MODE is not a recognized mode (off|observe) -- defaulting to off.`,
  );
}

export function isObserveMode() {
  return AGENT_MODE === "observe";
}

export const AGENT_MODEL = process.env.MAIL_AGENT_MODEL || "";

export const AGENT_POLL_SECONDS = (() => {
  const v = Number(process.env.MAIL_AGENT_POLL_SECONDS);
  return Number.isFinite(v) && v > 0 ? v : 30;
})();

export const AGENT_MAX_ATTEMPTS = (() => {
  const v = Number(process.env.MAIL_AGENT_MAX_ATTEMPTS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 3;
})();

/** True only when there's enough configuration to actually call the model. */
export function isAgentConfigured() {
  return Boolean(process.env.OPENAI_API_KEY) && Boolean(AGENT_MODEL);
}

function isPlausibleEmail(value) {
  return typeof value === "string" && isMailboxAddress(value.trim());
}

// Phase 1.5: internal notifications to the operator only -- never to the
// original sender. Off by default; both the explicit boolean AND a
// plausible-looking address are required, so a half-configured environment
// (one set, not the other) fails closed instead of guessing which was meant.
export const NOTIFY_ENABLED = (process.env.MAIL_AGENT_NOTIFY_ENABLED || "").trim().toLowerCase() === "true";

const rawNotifyTo = process.env.MAIL_AGENT_NOTIFY_TO || "";
export const NOTIFY_TO = isPlausibleEmail(rawNotifyTo) && !isManagedAddress(rawNotifyTo) ? rawNotifyTo.trim() : "";

// Phase 3C.2C: routine new-message operator email (the per-customer-message
// Sam analysis / suggestion notification) can be turned off now that Telegram
// is the primary operator channel. Deliberately narrow: it does NOT affect
// dead-letter or other operational alerts, operator-channel acknowledgements,
// Phase 3C.1 correlation of replies to earlier notifications, or customer
// mail. Anything other than an explicit "false" keeps the backward-compatible
// default (enabled). There is no automatic email fallback when Telegram fails.
export function parseNewMessageEmailEnabled(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "false") return { enabled: false, problem: null };
  if (value === "" || value === "true") return { enabled: true, problem: null };
  return { enabled: true, problem: "must be true or false" };
}
const newMessageEmailConfig = parseNewMessageEmailEnabled(process.env.MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED);
export const NEW_MESSAGE_EMAIL_ENABLED = newMessageEmailConfig.enabled;
if (newMessageEmailConfig.problem) {
  console.warn(`mail agent: MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED ${newMessageEmailConfig.problem} -- keeping routine new-message email enabled.`);
}

export const NOTIFY_MAX_ATTEMPTS = (() => {
  const v = Number(process.env.MAIL_AGENT_NOTIFY_MAX_ATTEMPTS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 3;
})();

/** True only when notifications are explicitly enabled AND a valid recipient is configured. */
export function isNotifyConfigured() {
  return NOTIFY_ENABLED && Boolean(NOTIFY_TO);
}

/**
 * Phase 3C.1 (D-015): which inbound sender may be recognized as the operator
 * on Sam's operator channel. Deliberately its own setting, never inferred from
 * MAIL_AGENT_NOTIFY_TO -- that one is only where notifications are delivered.
 * Normalized (trimmed, lowercased) for comparison. Unset disables recognition;
 * an invalid value, or one of this instance's own managed mailboxes (which
 * would let Sam's own mail be read as operator mail), also disables it, with a
 * warning, rather than stopping the service.
 */
export function parseOperatorEmail(raw, { isManaged = isManagedAddress } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { email: "", problem: null };
  if (!isPlausibleEmail(raw)) return { email: "", problem: "is not a valid email address" };
  const email = raw.trim().toLowerCase();
  if (isManaged(email)) return { email: "", problem: "must not be a mailbox managed by this instance" };
  return { email, problem: null };
}

const operatorEmailConfig = parseOperatorEmail(process.env.MAIL_AGENT_OPERATOR_EMAIL);
// Never logged or returned by any API -- it is the operator's personal address.
export const OPERATOR_EMAIL = operatorEmailConfig.email;
if (operatorEmailConfig.problem) {
  console.warn(`mail agent: MAIL_AGENT_OPERATOR_EMAIL ${operatorEmailConfig.problem} -- operator mail recognition is disabled.`);
}

/** True when inbound mail to Sam can be recognized as coming from the operator. */
export function isOperatorChannelConfigured() {
  return Boolean(OPERATOR_EMAIL);
}

/**
 * Phase 4A (D-023): the operator's own personal addresses. Customer-path mail
 * from one of them (for example a copy of the operator's own reply) is
 * analyzed as operator-authored: no reply suggestion and no notification.
 * Comma-separated; invalid entries and managed mailboxes are ignored with a
 * warning. The configured operator address is always included. The From
 * address is not authenticated (D-015), so this only ever reduces Sam's work.
 */
export function parseOwnAddresses(raw, { operatorEmail = OPERATOR_EMAIL, isManaged = isManagedAddress } = {}) {
  const addresses = new Set(operatorEmail ? [operatorEmail] : []);
  const problems = [];
  for (const entry of String(raw ?? "").split(",")) {
    const value = entry.trim();
    if (!value) continue;
    if (!isPlausibleEmail(value)) {
      problems.push("an entry is not a valid email address");
      continue;
    }
    const email = value.toLowerCase();
    if (isManaged(email)) {
      problems.push("an entry is a mailbox managed by this instance");
      continue;
    }
    addresses.add(email);
  }
  return { addresses, problems };
}

const ownAddressConfig = parseOwnAddresses(process.env.MAIL_AGENT_OWN_ADDRESSES);
for (const problem of new Set(ownAddressConfig.problems)) {
  console.warn(`mail agent: MAIL_AGENT_OWN_ADDRESSES: ${problem} -- ignoring it.`);
}
// Never logged or returned by any API.
export const OWN_ADDRESSES = ownAddressConfig.addresses;

export function isOwnAddress(address) {
  return OWN_ADDRESSES.has(String(address ?? "").trim().toLowerCase());
}
