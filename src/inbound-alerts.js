// Operator alerts for inbound mail the Cloudflare Worker could not deliver
// (Phase 2C closeout). When a message exhausts its delivery retries, the
// Worker preserves the raw MIME under R2 dead/ and then POSTs a small,
// metadata-only alert to POST /internal/inbound-alert (see src/server.js and
// worker/dead-letter-alert.js). This module validates that alert, records it
// once per delivery id, and sends the operator the existing kind of internal
// notification.
//
// Trust boundary: the notification recipient is ALWAYS config NOTIFY_TO. The
// alert payload has no recipient field (unknown fields are refused), and no
// value from it -- mailbox, envelope sender, anything -- is ever used as an
// address. Only the internal sendOperatorNotification is imported; this
// module cannot reach the customer-facing send path or the outbound approval
// workflow, and it never replays or ingests the dead-lettered message.
import { db } from "./db.js";
import { isValidDeliveryId } from "./inbound-mail.js";
import { isManagedAddress } from "./managed-addresses.js";
import { sendOperatorNotification } from "./mailer.js";
import { NOTIFY_TO, isNotifyConfigured } from "./agent/config.js";
import { NOTIFICATION_KIND, deliverNotification, ensureNotificationRecord } from "./operator-notifications.js";
import { sanitizeError } from "./sanitize-error.js";

export const INBOUND_ALERT_TYPE = "inbound-dead-letter";
export const INBOUND_ALERT_SUBJECT = "MailTandem: inbound message needs attention";

// Optional wording for installations with an R2 expiry rule on dead/ objects.
const configuredRetentionDays = Number(process.env.INBOUND_DEAD_LETTER_RETENTION_DAYS);
const retentionDays = Number.isSafeInteger(configuredRetentionDays) && configuredRetentionDays > 0
  && configuredRetentionDays <= 36500 ? configuredRetentionDays : null;

// A 'sending' claim older than this belongs to a request that died mid-send
// (SMTP timeouts are at most 60 s) and may be reclaimed by a later re-post.
export const SENDING_STALE_MS = 10 * 60 * 1000;

const ALERT_FIELDS = new Set(["type", "deliveryId", "deadKey", "reason", "mailbox", "receivedAt", "deadLetteredAt", "envelopeFrom"]);
const REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EMAIL_RE = /^[^\s<>@"]+@[^\s<>@]+\.[^\s<>@]+$/;
const CONTROL_RE = /[\x00-\x1F\x7F]/;

const REASON_EXPLANATIONS = {
  "retries-exhausted": "the inbox did not acknowledge it before delivery retries ran out (usually a prolonged application or network outage)",
  "http-400": "the inbox refused the delivery payload as invalid",
  "http-422": "the inbox refused the recipient as not managed by this server",
  "sha256-mismatch": "the stored bytes no longer match their recorded checksum",
  "raw-size-mismatch": "the stored bytes no longer match their recorded size",
  "metadata-delivery-id-mismatch": "the spool object's metadata did not match its delivery ID",
  "metadata-missing-recipient": "the spool object's metadata had no recipient",
  "metadata-invalid-received-at": "the spool object's metadata had no valid receipt time",
};

function optionalString(body, field, { maxLength, test }) {
  const value = body[field];
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string" || value.length > maxLength || CONTROL_RE.test(value) || (test && !test(value))) {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * Strict shape check for the Worker's alert. Returns { ok: true, alert } with
 * normalized values, or { ok: false, error } naming the first problem.
 * Unknown fields are refused outright, so there is no way to pass a recipient,
 * subject, body or message content through this endpoint.
 */
export function validateInboundAlert(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "alert must be a JSON object" };
  for (const field of Object.keys(body)) {
    if (!ALERT_FIELDS.has(field)) return { ok: false, error: `unexpected field: ${field.slice(0, 40)}` };
  }
  if (body.type !== INBOUND_ALERT_TYPE) return { ok: false, error: "unsupported alert type" };
  if (!isValidDeliveryId(body.deliveryId)) return { ok: false, error: "invalid deliveryId" };
  const deliveryId = body.deliveryId.toLowerCase();
  if (body.deadKey !== `dead/${deliveryId}.eml`) return { ok: false, error: "deadKey does not match deliveryId" };
  if (typeof body.reason !== "string" || !REASON_RE.test(body.reason)) return { ok: false, error: "invalid reason" };

  const isTimestamp = (v) => !Number.isNaN(Date.parse(v));
  const mailbox = optionalString(body, "mailbox", { maxLength: 254, test: (v) => EMAIL_RE.test(v) });
  const receivedAt = optionalString(body, "receivedAt", { maxLength: 40, test: isTimestamp });
  const deadLetteredAt = optionalString(body, "deadLetteredAt", { maxLength: 40, test: isTimestamp });
  const envelopeFrom = optionalString(body, "envelopeFrom", { maxLength: 512 });
  for (const [field, result] of Object.entries({ mailbox, receivedAt, deadLetteredAt, envelopeFrom })) {
    if (!result.ok) return { ok: false, error: `invalid ${field}` };
  }

  return {
    ok: true,
    alert: {
      deliveryId,
      deadKey: body.deadKey,
      reason: body.reason,
      mailbox: mailbox.value ? mailbox.value.toLowerCase() : null,
      receivedAt: receivedAt.value ? new Date(receivedAt.value).toISOString() : null,
      deadLetteredAt: deadLetteredAt.value ? new Date(deadLetteredAt.value).toISOString() : null,
      envelopeFrom: envelopeFrom.value,
    },
  };
}

/** Plain-text operator notification. Every value was validated above and contains no control characters. */
export function buildInboundAlertText(row) {
  const mailbox = row.mailbox
    ? `${row.mailbox}${isManagedAddress(row.mailbox) ? "" : " (not a managed mailbox on this server)"}`
    : "(unknown)";
  const explanation = REASON_EXPLANATIONS[row.reason];
  const expires = retentionDays && row.dead_lettered_at
    ? `around ${new Date(Date.parse(row.dead_lettered_at) + retentionDays * 86_400_000).toISOString()}`
    : "see the spool bucket lifecycle rules";

  const lines = [
    "An inbound email could not be delivered to the MailTandem inbox after automatic retries. It needs manual attention.",
    "",
    "The Worker moved the raw email to the private Cloudflare R2 spool bucket for manual recovery.",
    "",
    `Delivery ID:       ${row.delivery_id}`,
    `Mailbox:           ${mailbox}`,
    `Received at:       ${row.received_at || "(unknown)"}`,
    `Dead-lettered at:  ${row.dead_lettered_at || "(unknown)"}`,
    `Reason:            ${row.reason}${explanation ? ` -- ${explanation}` : ""}`,
    `Object key:        ${row.dead_key}`,
  ];
  if (row.envelope_from) lines.push(`Envelope sender:   ${row.envelope_from} (SMTP envelope, unverified)`);
  lines.push(
    `Expires:           ${expires} (R2 lifecycle rule)`,
    "",
    "What to do:",
    "1. Find out why delivery failed: application, proxy and Worker logs for this delivery ID.",
    "2. Inspect or recover the message with the dead-letter recovery steps in docs/operations.md.",
    "3. Replaying this delivery ID is safe: the inbox ignores a delivery it has already stored.",
    "",
    "Nothing was sent to the original sender, and this message will not be retried automatically.",
    "",
    "MailTandem",
  );
  return lines.join("\n");
}

/**
 * Records a validated alert (once per delivery id) and, unless the operator
 * was already notified about it, sends the notification. Resolves to one of:
 *   { outcome: "sent" }           -- notified now
 *   { outcome: "duplicate" }      -- this incident was already notified
 *   { outcome: "failed" }         -- recorded; the send failed, retried on re-post
 *   { outcome: "not-configured" } -- recorded; operator notifications are off
 *   { outcome: "in-progress" }    -- recorded; another request is sending it now
 * Only "sent" and "duplicate" are acknowledgements for the Worker. `send`,
 * `notifyConfigured` and `now` are injectable for tests; the recipient is not.
 */
export async function processInboundAlert(
  alert,
  { send = sendOperatorNotification, notifyConfigured = isNotifyConfigured(), now = Date.now } = {},
) {
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const staleBefore = new Date(nowMs - SENDING_STALE_MS).toISOString();

  const recordAndClaim = db.transaction(() => {
    db.prepare(
      `INSERT INTO inbound_alerts (alert_type, delivery_id, mailbox, received_at, dead_lettered_at, reason, dead_key, envelope_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (alert_type, delivery_id) DO NOTHING`,
    ).run(INBOUND_ALERT_TYPE, alert.deliveryId, alert.mailbox, alert.receivedAt, alert.deadLetteredAt, alert.reason, alert.deadKey, alert.envelopeFrom);
    const row = db.prepare(`SELECT * FROM inbound_alerts WHERE alert_type = ? AND delivery_id = ?`).get(INBOUND_ALERT_TYPE, alert.deliveryId);
    if (row.notification_state === "sent") return { status: "duplicate", row };
    if (!notifyConfigured) return { status: "not-configured", row };
    const claimed = db.prepare(
      `UPDATE inbound_alerts
       SET notification_state = 'sending', notification_attempts = notification_attempts + 1,
           last_attempt_at = ?, updated_at = datetime('now')
       WHERE id = ? AND (notification_state = 'pending' OR (notification_state = 'sending' AND last_attempt_at < ?))
       RETURNING *`,
    ).get(nowIso, row.id, staleBefore);
    return claimed ? { status: "claimed", row: claimed } : { status: "in-progress", row };
  });
  const { status, row } = recordAndClaim.immediate();
  if (status !== "claimed") return { outcome: status, alertId: row.id };

  let result;
  try {
    // NOTIFY_TO is a trusted config constant, never derived from the alert.
    // Phase 3C.1: sent from Sam with the Message-ID of this incident's
    // operator_notifications row (one per alert, reused on every re-post).
    const record = ensureNotificationRecord({
      kind: NOTIFICATION_KIND.DEAD_LETTER,
      notifyTo: NOTIFY_TO,
      subject: INBOUND_ALERT_SUBJECT,
      inboundAlertId: row.id,
    });
    result = await deliverNotification(record, { text: buildInboundAlertText(row), send, now });
  } catch (error) {
    result = { outcome: "failed", error };
  }

  if (result?.outcome === "sent") {
    db.prepare(
      `UPDATE inbound_alerts SET notification_state = 'sent', notified_at = ?, notification_error = NULL, updated_at = datetime('now') WHERE id = ?`,
    ).run(new Date(now()).toISOString(), row.id);
    return { outcome: "sent", alertId: row.id };
  }
  const error = sanitizeError(result?.error ?? "unknown send failure");
  db.prepare(
    `UPDATE inbound_alerts SET notification_state = 'pending', notification_error = ?, updated_at = datetime('now')
     WHERE id = ? AND notification_state = 'sending'`,
  ).run(error, row.id);
  return { outcome: "failed", alertId: row.id, error };
}
