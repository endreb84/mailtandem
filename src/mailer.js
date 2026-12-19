import { createTransport } from "nodemailer";
import { sanitizeError } from "./sanitize-error.js";
import { displayNameForSender } from "./display-names.js";
import { SAM_ADDRESS } from "./sam-identity.js";
import { isMailboxAddress } from "./email-address.js";
import { isManagedAddress } from "./managed-addresses.js";
import { isNotificationMessageId, parseMessageIdList } from "./message-ids.js";

let transporter;

function fromIdentity(address, name = displayNameForSender(address)) {
  return name ? { name, address } : address;
}

// RFC 3834. Tells well-behaved auto-responders (vacation replies, out-of-office)
// not to answer a notification, which is what keeps Sam's operator channel from
// ever turning into a mail loop with one.
const AUTO_SUBMITTED_VALUES = new Set(["auto-generated", "auto-replied"]);
const MAX_THREAD_REFERENCES = 20;

export function configureMailer({ host, port, user, password, transport }) {
  // `transport` is an injectable nodemailer-shaped transport (an object with
  // an async sendMail(opts)), used only by tests -- production always omits
  // it and gets the real SMTP transport built below.
  transporter =
    transport ||
    createTransport({
      host,
      port: Number(port),
      secure: Number(port) === 465,
      requireTLS: Number(port) !== 465,
      ...(user ? { auth: { user, pass: password } } : {}),
      disableFileAccess: true,
      disableUrlAccess: true,
      // Wide enough for a multi-MB attachment's DATA phase, not just a text-only send.
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 60_000,
    });
}

export function isMailerConfigured() {
  return transporter !== undefined;
}

/**
 * Sends a plain-text message from the given, caller-validated managed
 * identity. Only plain text and stored attachment bytes are sent.
 *
 * `from` must be an already-validated managed address -- this is the low
 * level transport, not the trust boundary. The only caller is
 * src/outbound.js's approveAndSend(), which validates it against
 * MANAGED_ADDRESSES before every send (see isManagedAddress there).
 *
 * The recipient-visible display name is looked up server-side from `from`
 * via display-names.js -- not accepted as a parameter here, so there is no
 * way for a caller (forged or otherwise) to influence it. Only the address
 * itself is caller-supplied, and only after that upstream validation.
 */
export async function sendMail({ from, to, subject, text, inReplyTo, references, attachments }) {
  if (!transporter) {
    return { outcome: "failed", error: "mail transport is not configured" };
  }
  if (!isManagedAddress(from)) {
    return { outcome: "failed", error: "sender identity is required" };
  }
  if (!isMailboxAddress(to)) return { outcome: "failed", error: "recipient must be a single mailbox address" };
  try {
    const info = await transporter.sendMail({
      from: fromIdentity(from),
      to,
      subject,
      text,
      ...(inReplyTo ? { inReplyTo, references: references || inReplyTo } : {}),
      // Passed straight through as Buffers -- size/count limits are the
      // caller's job, same as text/subject are already trusted from the caller.
      ...(attachments && attachments.length ? { attachments } : {}),
    });
    return { outcome: "sent", messageId: info.messageId };
  } catch (error) {
    return { outcome: "failed", error: sanitizeError(error) };
  }
}

/**
 * Sends an internal notification to the operator (never to a customer):
 * Sam analysis notifications, dead-letter alerts, and operator-channel
 * acknowledgements. Deliberately separate from sendMail() above even though
 * it reuses the same transporter, and it accepts no from, reply-to, cc, bcc,
 * extra headers or attachments at all.
 *
 *   - From and Reply-To use the configured agent mailbox.
 *   - The notification Message-ID is assigned and persisted by the app so
 *     replies can be correlated with the original notification.
 *   - `inReplyTo`/`references` only keep an acknowledgement in the operator's
 *     own mail-client conversation. They are re-parsed here into bare
 *     Message-ID tokens, so no header text passes through.
 *
 * `to` is always the caller's configured MAIL_AGENT_NOTIFY_TO; see callers.
 */
export async function sendOperatorNotification({ to, subject, text, messageId, inReplyTo, references, autoSubmitted = "auto-generated" }) {
  if (!transporter) {
    return { outcome: "failed", error: "mail transport is not configured" };
  }
  if (!SAM_ADDRESS || !isMailboxAddress(to) || isManagedAddress(to)) {
    return { outcome: "failed", error: "operator notification identity is invalid" };
  }
  if (!isNotificationMessageId(messageId)) {
    return { outcome: "failed", error: "an application-generated notification Message-ID is required" };
  }
  const inReplyToId = parseMessageIdList(inReplyTo).at(-1);
  const referenceIds = parseMessageIdList(Array.isArray(references) ? references.join(" ") : references)
    .slice(-MAX_THREAD_REFERENCES);
  try {
    await transporter.sendMail({
      from: fromIdentity(SAM_ADDRESS),
      replyTo: SAM_ADDRESS,
      to,
      subject,
      text,
      messageId,
      ...(inReplyToId ? { inReplyTo: inReplyToId, references: referenceIds.length ? referenceIds : [inReplyToId] } : {}),
      headers: {
        "Auto-Submitted": AUTO_SUBMITTED_VALUES.has(autoSubmitted) ? autoSubmitted : "auto-generated",
        "X-Auto-Response-Suppress": "All",
      },
    });
    // The id we set and persisted, not whatever the transport reports back.
    return { outcome: "sent", messageId };
  } catch (error) {
    return { outcome: "failed", error: sanitizeError(error) };
  }
}
