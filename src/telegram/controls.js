// Phase 3C.2C (D-018): Telegram proposal controls -- Send, Revise, Cancel and
// the two-step Send confirmation.
//
// Authority model. Free-form Telegram text never approves anything (see
// revision-intake.js). The only approval is a Confirm Send press that:
//   - arrives through the authenticated webhook (secret header, checked in
//     server.js) from the exact configured numeric operator user, in the exact
//     configured private chat, from a non-bot sender;
//   - carries a well-formed opaque token (callback-data.js) that resolves to a
//     persisted confirmation, pressed on the very Telegram message that
//     confirmation was delivered as, before it expired;
//   - belongs to a still-active control whose revision is still the current
//     head, still hashes to the approved hash, whose customer conversation has
//     not advanced, and whose recipient / mailbox / subject / reply headers
//     still match authoritative server-side state.
// Then, and only then, one durable telegram_send_actions row is inserted. This
// module never creates or approves a draft and cannot reach SMTP or a model:
// src/telegram-approval.js executes the action through the existing outbound
// pipeline, re-validating everything first.
//
// Everything here runs inside the webhook's single write transaction, so a
// repeated or concurrent callback is serialized and deduplicated before it can
// have any effect.
//
// D-025: a control can instead carry a new email from Sam (compose_id /
// compose_revision_id, with suggestion_id and revision_id NULL). It goes
// through the same Send -> Confirm Send steps, with its own exact-version gate
// (validateComposeSendContext) in place of the conversation checks.
//
// D-026: a follow-up is such a proposal tied to an existing conversation. Its
// control also carries the conversation (source_thread_id, the anchor message
// and In-Reply-To), supersedes other active controls in that conversation
// like a reply proposal does, and its gate adds the conversation checks: stale
// as soon as anything arrives or is sent there after the anchor.
import {
  composeContentHash,
  followUpProblem,
  getComposeProposal,
  getComposeRevision,
  getLatestComposeRevision,
} from "../compose-proposals.js";
import { db } from "../db.js";
import { displayNameForSender, formatSender } from "../display-names.js";
import { isManagedAddress } from "../managed-addresses.js";
import { SAM_ADDRESS } from "../sam-identity.js";
import { getLatestRevision, proposalContentHash } from "../revisions.js";
import { replySubjectForThread } from "../threading.js";
import { confirmationKeyboard, generateControlToken, parseCallbackData, reviseForceReply } from "./callback-data.js";
import { TELEGRAM_CONFIG } from "./config.js";
import { scheduleTelegramNotification } from "./outbox.js";

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const MAX_CALLBACK_QUERY_ID_CHARS = 128;

// Rejections that can never become valid again. The control is retired (and
// its buttons removed best-effort) instead of being left tappable.
const PERMANENT_REJECTIONS = new Set([
  "unavailable",
  "integrity",
  "stale",
  "conversation-advanced",
  "already-replied",
  "routing-changed",
  "already-approved-other",
  "compose-approved",
]);

export const CONTROL_TEXT = Object.freeze({
  invalid: "That button is no longer valid. Nothing was sent.",
  cancelled: "Cancelled. Nothing was sent.",
  alreadyCancelled: "Already cancelled. Nothing was sent.",
  cancelledControl: "That proposal was cancelled. Nothing was sent.",
  alreadyApproved: "That proposal was already approved for sending.",
  approved: "Approved. Sending now.",
  back: "Not sent.",
  confirmationInactive: "That confirmation is no longer active. Nothing was sent.",
  confirmationExpired: "That confirmation expired. Nothing was sent. Tap Send again if you still want to send it.",
  conversationAdvanced: "The customer conversation has changed since this proposal was created. Nothing was sent. Review the latest message first.",
  alreadyReplied: "A reply has already been sent in this conversation since this proposal was created. Nothing was sent.",
  alreadyApprovedOther: "A reply for this conversation was already approved in Telegram. Nothing new was sent.",
  revisionInProgress: "I'm still revising that proposal. Nothing was sent. Wait for the next version.",
  routingChanged: "The recipient or mailbox for this conversation has changed. Nothing was sent.",
  unavailable: "That proposal is no longer available. Nothing was sent.",
  composeBusy: "I'm still working on your last message about this email. Nothing was sent. Tap Send again once I've answered.",
  composeApproved: "That email was already approved for sending. Nothing new was sent.",
});

export function rejectionText(reason, { version, latestVersion } = {}) {
  switch (reason) {
    case "stale":
    case "superseded":
      return latestVersion
        ? `That proposal is no longer current. The latest proposal is v${latestVersion}. Nothing was sent.`
        : "That proposal is no longer current. Nothing was sent.";
    case "integrity":
      return `I couldn't verify proposal v${version || "?"}, so nothing was sent.`;
    case "conversation-advanced": return CONTROL_TEXT.conversationAdvanced;
    case "already-replied": return CONTROL_TEXT.alreadyReplied;
    case "already-approved-other": return CONTROL_TEXT.alreadyApprovedOther;
    case "revision-in-progress": return CONTROL_TEXT.revisionInProgress;
    case "routing-changed": return CONTROL_TEXT.routingChanged;
    case "sender-display-changed": return "The sender display name changed. Review the current sender before approving.";
    case "operator-changed": return "The configured Telegram operator changed. Request a new proposal before approving.";
    case "cancelled": return CONTROL_TEXT.cancelledControl;
    case "compose-busy": return CONTROL_TEXT.composeBusy;
    case "compose-approved": return CONTROL_TEXT.composeApproved;
    default: return CONTROL_TEXT.unavailable;
  }
}

export function sendConfirmationText({ revision_version: version, recipient_email: recipient, mailbox_address: mailbox, compose_id: composeId, source_thread_id: threadId, subject }) {
  const target = composeId
    ? `this ${threadId != null ? "follow-up" : "new email"} (v${version})`
    : `proposal v${version}`;
  return `Send ${target} to ${recipient}?\nFrom: ${formatSender(mailbox)}\nSubject: ${subject}`;
}

export function revisePromptText(version, { compose = false, followUp = false } = {}) {
  if (followUp) return `Tell me what you'd like changed in the follow-up (v${version}).`;
  return compose
    ? `Tell me what you'd like changed in the new email (v${version}).`
    : `Tell me what you'd like changed in proposal v${version}.`;
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

/** Retires a control and any confirmation still waiting on it. */
function retireControl(controlId, status) {
  const column = status === "cancelled" ? "cancelled_at" : status === "approved" ? "approved_at" : "superseded_at";
  const changed = db.prepare(
    `UPDATE telegram_revision_controls SET status = ?, ${column} = datetime('now'), updated_at = datetime('now')
     WHERE id = ? AND status = 'active'`,
  ).run(status, controlId).changes;
  db.prepare(
    `UPDATE telegram_send_confirmations SET status = 'stale', resolved_at = datetime('now')
     WHERE control_id = ? AND status = 'pending'`,
  ).run(controlId);
  return changed === 1;
}

/**
 * Creates the Send / Revise / Cancel control for one proposal notification,
 * snapshotting routing from authoritative rows: recipient and subject from the
 * thread, mailbox from the suggestion, In-Reply-To from the customer message
 * the proposal answers. Offered only for a current, intact `suggested`
 * revision; returns null otherwise (no buttons). Idempotent per notification.
 * Any other still-active control in the same conversation is superseded, so
 * only the newest proposal is ever actionable.
 */
export function createRevisionControl({ notificationId, suggestionId, revisionId }) {
  if (!TELEGRAM_CONFIG.operatorChatId || !notificationId || !suggestionId || !revisionId) return null;
  const create = db.transaction(() => {
    const existing = db.prepare(`SELECT * FROM telegram_revision_controls WHERE notification_id = ?`).get(notificationId);
    if (existing) return existing;
    const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ? AND status = 'suggested'`).get(suggestionId);
    const revision = db.prepare(`SELECT * FROM sam_reply_revisions WHERE id = ? AND suggestion_id = ?`).get(revisionId, suggestionId);
    if (!suggestion || !revision) return null;
    if (proposalContentHash(revision.body_text) !== revision.content_hash) return null;
    if (getLatestRevision(suggestion.id)?.id !== revision.id) return null;
    const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(suggestion.thread_id);
    const message = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(suggestion.message_id);
    if (!thread || !message || message.thread_id !== thread.id || message.direction !== "inbound") return null;

    const { lastInsertRowid } = db.prepare(
      `INSERT INTO telegram_revision_controls
         (token, notification_id, chat_id, suggestion_id, revision_id, revision_version, revision_hash,
          source_thread_id, source_message_id, mailbox_address, recipient_email, subject, in_reply_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      generateControlToken(),
      notificationId,
      TELEGRAM_CONFIG.operatorChatId,
      suggestion.id,
      revision.id,
      revision.version,
      revision.content_hash,
      thread.id,
      message.id,
      suggestion.mailbox_address,
      thread.counterpart_email,
      replySubjectForThread(thread.subject_display),
      message.message_id || null,
    );
    const older = db.prepare(
      `SELECT id FROM telegram_revision_controls WHERE source_thread_id = ? AND status = 'active' AND id <> ?`,
    ).all(thread.id, lastInsertRowid);
    for (const row of older) retireControl(row.id, "superseded");
    return db.prepare(`SELECT * FROM telegram_revision_controls WHERE id = ?`).get(lastInsertRowid);
  });
  return create.immediate();
}

/**
 * D-025: the Send / Revise / Cancel control for a new email from Sam. Routing
 * is snapshotted from the persisted proposal and version: Sam's mailbox, the
 * proposal's fixed recipient and the version's subject; no thread and no
 * In-Reply-To. Offered only for the intact current head of a proposal that has
 * not been approved; returns null otherwise. Idempotent per notification, and
 * any older active control of the same proposal is superseded.
 *
 * D-026: for a follow-up the snapshot also carries its conversation, anchor
 * message and In-Reply-To. It is offered only while the conversation has not
 * moved on, and it supersedes every other active control in that conversation
 * too, so only the newest proposal there is actionable.
 */
export function createComposeControl({ notificationId, composeId, composeRevisionId }) {
  if (!TELEGRAM_CONFIG.operatorChatId || !notificationId || !composeId || !composeRevisionId) return null;
  const create = db.transaction(() => {
    const existing = db.prepare(`SELECT * FROM telegram_revision_controls WHERE notification_id = ?`).get(notificationId);
    if (existing) return existing;
    const proposal = getComposeProposal(composeId);
    const revision = getComposeRevision(composeRevisionId);
    if (!proposal || !revision || revision.compose_id !== proposal.id) return null;
    const followUp = proposal.kind === "follow_up";
    if (followUp ? followUpProblem(proposal) : proposal.mailbox_address !== SAM_ADDRESS) return null;
    if (!isManagedAddress(proposal.mailbox_address)) return null;
    if (composeContentHash({ subject: revision.subject, bodyText: revision.body_text }) !== revision.content_hash) return null;
    if (getLatestComposeRevision(proposal.id)?.id !== revision.id) return null;
    if (composeApprovalFor(proposal.id)) return null;

    const { lastInsertRowid } = db.prepare(
      `INSERT INTO telegram_revision_controls
         (token, notification_id, chat_id, compose_id, compose_revision_id, revision_version, revision_hash,
          source_thread_id, source_message_id, mailbox_address, recipient_email, subject, in_reply_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      generateControlToken(),
      notificationId,
      TELEGRAM_CONFIG.operatorChatId,
      proposal.id,
      revision.id,
      revision.version,
      revision.content_hash,
      followUp ? proposal.thread_id : null,
      followUp ? proposal.anchor_message_id : null,
      proposal.mailbox_address,
      proposal.recipient_email,
      revision.subject,
      followUp ? proposal.in_reply_to : null,
    );
    const older = db.prepare(
      `SELECT id FROM telegram_revision_controls
       WHERE (compose_id = ? OR (? IS NOT NULL AND source_thread_id = ?)) AND status = 'active' AND id <> ?`,
    ).all(proposal.id, proposal.thread_id, proposal.thread_id, lastInsertRowid);
    for (const row of older) retireControl(row.id, "superseded");
    return db.prepare(`SELECT * FROM telegram_revision_controls WHERE id = ?`).get(lastInsertRowid);
  });
  return create.immediate();
}

/**
 * The shared exact-revision send gate, used at Send, at Confirm Send, and again
 * by the approval processor right before the outbound draft is created. `row`
 * is a control or send-action snapshot (same column names). Returns
 * { ok: true, revision, suggestion, thread, message } or { ok: false, reason }.
 * Every check reads authoritative persisted rows; nothing comes from Telegram.
 */
export function validateSendContext(row) {
  if (row.confirmation_id != null) {
    const confirmation = db.prepare("SELECT from_display_name, chat_id FROM telegram_send_confirmations WHERE id = ?").get(row.confirmation_id);
    if (row.approved_by_user_id != null && (row.approved_by_user_id !== TELEGRAM_CONFIG.operatorUserId
        || confirmation?.chat_id !== TELEGRAM_CONFIG.operatorChatId)) {
      return { ok: false, reason: "operator-changed", version: row.revision_version };
    }
    if (confirmation?.from_display_name !== displayNameForSender(row.mailbox_address)) {
      return { ok: false, reason: "sender-display-changed", version: row.revision_version };
    }
  }
  if (row.compose_id != null || row.compose_revision_id != null) return validateComposeSendContext(row);
  const fail = (reason, extra = {}) => ({ ok: false, reason, version: row.revision_version, ...extra });
  const revision = row.revision_id ? db.prepare(`SELECT * FROM sam_reply_revisions WHERE id = ?`).get(row.revision_id) : null;
  const suggestion = row.suggestion_id ? db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ?`).get(row.suggestion_id) : null;
  if (!revision || !suggestion || revision.suggestion_id !== suggestion.id
      || suggestion.status !== "suggested" || revision.version !== row.revision_version) {
    return fail("unavailable");
  }

  // No revision mutation: recomputed bytes hash == stored hash == approved hash.
  if (proposalContentHash(revision.body_text) !== revision.content_hash || revision.content_hash !== row.revision_hash) {
    return fail("integrity");
  }

  const latest = getLatestRevision(suggestion.id);
  if (!latest || latest.id !== revision.id) return fail("stale", { latestVersion: latest?.version });
  const revising = db.prepare(
    `SELECT 1 FROM sam_reply_revision_requests WHERE suggestion_id = ? AND status IN ('pending','processing') LIMIT 1`,
  ).get(suggestion.id);
  if (revising) return fail("revision-in-progress");

  const thread = row.source_thread_id ? db.prepare(`SELECT * FROM threads WHERE id = ?`).get(row.source_thread_id) : null;
  const message = row.source_message_id ? db.prepare(`SELECT * FROM messages WHERE id = ?`).get(row.source_message_id) : null;
  if (!thread || !message || thread.id !== suggestion.thread_id || message.id !== suggestion.message_id
      || message.thread_id !== thread.id || message.direction !== "inbound") {
    return fail("unavailable");
  }

  // Conversation-advanced gate. Message row ids are assigned in arrival order
  // (unlike created_at, which is the sender's own Date header), so any later
  // customer message, or any reply already recorded as sent, is authoritative.
  const newerInbound = db.prepare(
    `SELECT 1 FROM messages WHERE thread_id = ? AND direction = 'inbound' AND id > ? LIMIT 1`,
  ).get(thread.id, message.id);
  if (newerInbound) return fail("conversation-advanced");
  const laterOutbound = db.prepare(
    `SELECT 1 FROM messages WHERE thread_id = ? AND direction = 'outbound' AND id > ? LIMIT 1`,
  ).get(thread.id, message.id);
  if (laterOutbound) return fail("already-replied");

  // Routing binding: the exact customer, mailbox and conversation approved.
  if (thread.mailbox_address !== row.mailbox_address
      || suggestion.mailbox_address !== row.mailbox_address
      || message.to_email !== row.mailbox_address
      || !isManagedAddress(row.mailbox_address)
      || thread.counterpart_email !== row.recipient_email
      || replySubjectForThread(thread.subject_display) !== row.subject
      || (message.message_id || null) !== (row.in_reply_to || null)) {
    return fail("routing-changed");
  }

  return { ok: true, revision, suggestion, thread, message };
}

/**
 * D-025: the exact-version gate for a new email from Sam, used at the same
 * three points as validateSendContext. Returns { ok: true, revision, proposal }
 * or { ok: false, reason }. There is no conversation to advance; instead the
 * proposal must not already be approved, and no chat message about it may be
 * waiting for an answer (it could be about to change the text).
 *
 * D-026: a follow-up must additionally match its conversation snapshot, and
 * the conversation must not have moved on since its anchor message
 * (followUpProblem). The approval processor also refuses it when a send was
 * attempted in the conversation meanwhile, as it does for a reply.
 */
function validateComposeSendContext(row) {
  const fail = (reason, extra = {}) => ({ ok: false, reason, version: row.revision_version, ...extra });
  const proposal = getComposeProposal(row.compose_id);
  const revision = getComposeRevision(row.compose_revision_id);
  if (row.suggestion_id != null || row.revision_id != null
      || !proposal || !revision || revision.compose_id !== proposal.id || revision.version !== row.revision_version) {
    return fail("unavailable");
  }
  const followUp = proposal.kind === "follow_up";
  const conversationMatches = followUp
    ? row.source_thread_id === proposal.thread_id && row.source_message_id === proposal.anchor_message_id
      && (row.in_reply_to ?? null) === (proposal.in_reply_to ?? null)
    : row.source_thread_id == null && row.source_message_id == null && row.in_reply_to == null;
  if (!conversationMatches) return fail("unavailable");

  const hash = composeContentHash({ subject: revision.subject, bodyText: revision.body_text });
  if (hash !== revision.content_hash || revision.content_hash !== row.revision_hash) return fail("integrity");

  const latest = getLatestComposeRevision(proposal.id);
  if (!latest || latest.id !== revision.id) return fail("stale", { latestVersion: latest?.version });

  // `row` is either a control (at Send / Confirm Send) or the send action the
  // processor is executing, which must not count as its own competing approval.
  const isSendAction = row.control_id != null;
  const approval = isSendAction
    ? db.prepare(`SELECT id FROM telegram_send_actions WHERE compose_id = ? AND status <> 'rejected' AND id <> ? LIMIT 1`).get(proposal.id, row.id)
    : composeApprovalFor(proposal.id);
  if (approval) return fail("compose-approved");

  // Only at the button presses: once Confirm Send has retired the control, the
  // operator approved these exact bytes, and a later question must not strand
  // the approval without buttons. A new version landing first is still "stale".
  if (!isSendAction && db.prepare(
    `SELECT 1 FROM sam_chat_requests WHERE compose_id = ? AND status IN ('pending','processing') LIMIT 1`,
  ).get(proposal.id)) {
    return fail("compose-busy");
  }

  if (followUp) {
    const problem = followUpProblem(proposal);
    if (problem) return fail(problem);
  }
  const thread = followUp ? db.prepare(`SELECT subject_display FROM threads WHERE id = ?`).get(proposal.thread_id) : null;
  if ((followUp ? revision.subject !== replySubjectForThread(thread.subject_display) : proposal.mailbox_address !== SAM_ADDRESS)
      || row.mailbox_address !== proposal.mailbox_address
      || !isManagedAddress(row.mailbox_address)
      || row.recipient_email !== proposal.recipient_email
      || isManagedAddress(row.recipient_email)
      || row.subject !== revision.subject) {
    return fail("routing-changed");
  }
  return { ok: true, revision, proposal };
}

function composeApprovalFor(composeId) {
  return db.prepare(
    `SELECT id FROM telegram_send_actions WHERE compose_id = ? AND status <> 'rejected' LIMIT 1`,
  ).get(composeId);
}

function otherTelegramApproval(control) {
  if (control.compose_id != null) return composeApprovalFor(control.compose_id);
  return db.prepare(
    `SELECT id FROM telegram_send_actions WHERE suggestion_id = ? AND status <> 'rejected' LIMIT 1`,
  ).get(control.suggestion_id);
}

function idString(value) {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return value;
  return Number.isSafeInteger(value) ? String(value) : null;
}

function callbackQueryIdOf(value) {
  return typeof value === "string" && value.length <= MAX_CALLBACK_QUERY_ID_CHARS && /^[\x21-\x7e]+$/.test(value)
    ? value
    : null;
}

function contextOf(row) {
  return {
    sourceThreadId: row.source_thread_id,
    sourceMessageId: row.source_message_id,
    suggestionId: row.suggestion_id,
    revisionId: row.revision_id,
    composeId: row.compose_id ?? null,
    composeRevisionId: row.compose_revision_id ?? null,
  };
}

/**
 * Reply to a pressed button with a persisted chat message (keyed by the
 * callback, so it is scheduled at most once). Context links let a reply to it
 * attach as a note to the same conversation, but carry no suggestion: it can
 * never be used as a revision or approval target.
 */
function reply(callback, control, purpose, text) {
  scheduleTelegramNotification({
    purpose,
    text,
    callbackQueryId: callback.id,
    sourceThreadId: control?.source_thread_id ?? null,
    sourceMessageId: control?.source_message_id ?? null,
  });
}

function reject(callback, control, validation) {
  if (control && PERMANENT_REJECTIONS.has(validation.reason)) retireControl(control.id, "superseded");
  if (validation.reason === "integrity") {
    console.error(`Telegram approval: control #${control?.id} failed revision integrity verification; nothing was sent.`);
  }
  reply(callback, control, "control-rejected", rejectionText(validation.reason, validation));
  return { outcome: `rejected-${validation.reason}`, answerText: "Nothing was sent." };
}

function resolveControl(token, callback) {
  const control = db.prepare(`SELECT * FROM telegram_revision_controls WHERE token = ?`).get(token);
  if (!control || control.chat_id !== callback.chat_id || !control.telegram_message_id
      || control.telegram_message_id !== callback.telegram_message_id) {
    return null;
  }
  return control;
}

function resolveConfirmation(token, callback) {
  const confirmation = db.prepare(`SELECT * FROM telegram_send_confirmations WHERE token = ?`).get(token);
  if (!confirmation || confirmation.chat_id !== callback.chat_id || !confirmation.telegram_message_id
      || confirmation.telegram_message_id !== callback.telegram_message_id) {
    return null;
  }
  const control = db.prepare(`SELECT * FROM telegram_revision_controls WHERE id = ?`).get(confirmation.control_id);
  return control ? { confirmation, control } : null;
}

function inactiveControl(callback, control) {
  if (control.status === "cancelled") return { outcome: "control-cancelled", answerText: CONTROL_TEXT.cancelledControl };
  if (control.status === "approved") return { outcome: "control-approved", answerText: CONTROL_TEXT.alreadyApproved };
  const validation = validateSendContext(control);
  return reject(callback, control, validation.ok ? { reason: "superseded" } : validation);
}

function handleSend(callback, control, now) {
  if (control.status !== "active") return inactiveControl(callback, control);
  const validation = validateSendContext(control);
  if (!validation.ok) return reject(callback, control, validation);
  if (otherTelegramApproval(control)) return reject(callback, control, { reason: "already-approved-other" });

  // Only the newest confirmation of a control is ever confirmable.
  db.prepare(
    `UPDATE telegram_send_confirmations SET status = 'stale', resolved_at = datetime('now')
     WHERE control_id = ? AND status = 'pending'`,
  ).run(control.id);
  const token = generateControlToken();
  const { lastInsertRowid: confirmationId } = db.prepare(
    `INSERT INTO telegram_send_confirmations (token, control_id, requested_by_callback_id, chat_id, expires_at, from_display_name)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(token, control.id, callback.id, control.chat_id, new Date(now() + CONFIRMATION_TTL_MS).toISOString(), displayNameForSender(control.mailbox_address));
  const notification = scheduleTelegramNotification({
    purpose: "send-confirmation",
    text: sendConfirmationText(control),
    replyMarkup: confirmationKeyboard(token),
    callbackQueryId: callback.id,
    confirmationId,
    sourceThreadId: control.source_thread_id,
    sourceMessageId: control.source_message_id,
  });
  db.prepare(`UPDATE telegram_send_confirmations SET notification_id = ? WHERE id = ?`).run(notification.id, confirmationId);
  return { outcome: "confirmation-requested", answerText: "", confirmationId };
}

function handleConfirm(callback, { confirmation, control }, now) {
  if (confirmation.status === "confirmed") return { outcome: "confirmation-used", answerText: CONTROL_TEXT.alreadyApproved };
  if (confirmation.status !== "pending") return { outcome: "confirmation-inactive", answerText: CONTROL_TEXT.confirmationInactive };
  const stale = () => db.prepare(
    `UPDATE telegram_send_confirmations SET status = 'stale', resolved_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(confirmation.id);
  if (Date.parse(confirmation.expires_at) <= now()) {
    stale();
    reply(callback, control, "control-rejected", CONTROL_TEXT.confirmationExpired);
    return { outcome: "confirmation-expired", answerText: "Nothing was sent." };
  }
  if (control.status !== "active") {
    stale();
    return inactiveControl(callback, control);
  }
  const validation = validateSendContext({ ...control, confirmation_id: confirmation.id });
  if (!validation.ok) {
    stale();
    return reject(callback, control, validation);
  }
  if (otherTelegramApproval(control)) {
    stale();
    return reject(callback, control, { reason: "already-approved-other" });
  }

  // The human approval. Each guard below is a conditional single-row update or
  // a unique constraint, so this can only ever succeed once per control,
  // confirmation, callback and suggestion.
  const confirmed = db.prepare(
    `UPDATE telegram_send_confirmations SET status = 'confirmed', resolved_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(confirmation.id).changes;
  if (confirmed !== 1 || !retireControl(control.id, "approved")) {
    throw new Error("Telegram approval state changed during confirmation");
  }
  const { lastInsertRowid: sendActionId } = db.prepare(
    `INSERT INTO telegram_send_actions
       (control_id, confirmation_id, callback_query_id, approved_by_user_id, approved_at,
        suggestion_id, revision_id, compose_id, compose_revision_id, revision_version, revision_hash,
        source_thread_id, source_message_id, mailbox_address, recipient_email, subject, in_reply_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    control.id,
    confirmation.id,
    callback.id,
    callback.sender_user_id,
    nowIso(now),
    control.suggestion_id,
    control.revision_id,
    control.compose_id ?? null,
    control.compose_revision_id ?? null,
    control.revision_version,
    control.revision_hash,
    control.source_thread_id,
    control.source_message_id,
    control.mailbox_address,
    control.recipient_email,
    control.subject,
    control.in_reply_to,
  );
  return { outcome: "approved", answerText: CONTROL_TEXT.approved, sendActionId: Number(sendActionId) };
}

function handleBack(callback, { confirmation }) {
  const backed = db.prepare(
    `UPDATE telegram_send_confirmations SET status = 'backed', resolved_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(confirmation.id).changes;
  return backed
    ? { outcome: "backed", answerText: CONTROL_TEXT.back }
    : { outcome: "confirmation-inactive", answerText: CONTROL_TEXT.confirmationInactive };
}

function handleRevise(callback, control) {
  if (control.status === "cancelled") {
    return { outcome: "control-cancelled", answerText: "Those buttons were cancelled. Reply to the proposal to request changes." };
  }
  if (control.status === "approved") return { outcome: "control-approved", answerText: CONTROL_TEXT.alreadyApproved };
  if (control.compose_id != null) return handleComposeRevise(callback, control);
  const suggestion = db.prepare(`SELECT * FROM sam_reply_suggestions WHERE id = ? AND status = 'suggested'`).get(control.suggestion_id);
  const latest = suggestion ? getLatestRevision(suggestion.id) : null;
  if (!suggestion || !latest) return reject(callback, control, { reason: "unavailable" });
  if (latest.id !== control.revision_id) {
    if (control.status === "active") retireControl(control.id, "superseded");
    reply(
      callback,
      control,
      "control-rejected",
      `That proposal is no longer current. The latest proposal is v${latest.version}. Reply to the latest proposal to request changes.`,
    );
    return { outcome: "rejected-stale", answerText: "" };
  }
  // The prompt carries the exact revision link, so the operator's reply to it
  // enters the unchanged Phase 3C.2B revision pipeline for this version only.
  scheduleTelegramNotification({
    purpose: "revise-prompt",
    text: revisePromptText(control.revision_version),
    replyMarkup: reviseForceReply(control.revision_version),
    callbackQueryId: callback.id,
    ...contextOf(control),
  });
  return { outcome: "revise-prompted", answerText: "" };
}

/**
 * D-025: Revise on a new email. The ForceReply prompt carries the proposal
 * link, so the operator's answer becomes a chat request that Sam applies to
 * this email (see src/telegram/channel.js and src/agent/sam-chat.js).
 */
function handleComposeRevise(callback, control) {
  const proposal = getComposeProposal(control.compose_id);
  const latest = proposal ? getLatestComposeRevision(proposal.id) : null;
  if (!proposal || !latest) return reject(callback, control, { reason: "unavailable" });
  if (composeApprovalFor(proposal.id)) return reject(callback, control, { reason: "compose-approved" });
  if (latest.id !== control.compose_revision_id) {
    if (control.status === "active") retireControl(control.id, "superseded");
    reply(
      callback,
      control,
      "control-rejected",
      `That draft is no longer current. The latest is v${latest.version}. Reply to it with anything to change.`,
    );
    return { outcome: "rejected-stale", answerText: "" };
  }
  scheduleTelegramNotification({
    purpose: "revise-prompt",
    text: revisePromptText(control.revision_version, { compose: true, followUp: proposal.kind === "follow_up" }),
    replyMarkup: reviseForceReply(control.revision_version),
    callbackQueryId: callback.id,
    ...contextOf(control),
  });
  return { outcome: "revise-prompted", answerText: "" };
}

function handleCancel(callback, control) {
  if (control.status === "cancelled") return { outcome: "already-cancelled", answerText: CONTROL_TEXT.alreadyCancelled };
  if (control.status === "approved") {
    return { outcome: "control-approved", answerText: "That proposal was already approved for sending. It can't be cancelled here." };
  }
  if (control.status !== "active") return inactiveControl(callback, control);
  retireControl(control.id, "cancelled");
  reply(callback, control, "control-cancelled", CONTROL_TEXT.cancelled);
  return { outcome: "cancelled", answerText: "" };
}

/**
 * Stores one Telegram callback_query update exactly once and applies its
 * effect in the same write transaction. Returns
 *   { accepted: false }                             malformed update
 *   { accepted: true, duplicate, callback, sendActionId? }
 * The caller answers the callback and delivers any scheduled message after
 * responding to Telegram; SMTP never happens in the webhook.
 */
export function storeTelegramCallback(update, { now = Date.now } = {}) {
  const updateId = idString(update?.update_id);
  const query = update?.callback_query;
  const callbackQueryId = callbackQueryIdOf(query?.id);
  if (!updateId || !callbackQueryId || !query || typeof query !== "object") return { accepted: false };

  const senderUserId = idString(query.from?.id);
  const chatId = idString(query.message?.chat?.id);
  const chatType = typeof query.message?.chat?.type === "string" ? query.message.chat.type.slice(0, 32) : null;
  const messageId = idString(query.message?.message_id);
  const operator = Boolean(
    messageId
    && senderUserId === TELEGRAM_CONFIG.operatorUserId
    && chatId === TELEGRAM_CONFIG.operatorChatId
    && chatType === "private"
    && query.from?.is_bot !== true,
  );
  const data = typeof query.data === "string" ? query.data.slice(0, 64) : null;
  const parsed = operator ? parseCallbackData(data) : null;

  const store = db.transaction(() => {
    const existing = db.prepare(
      `SELECT * FROM telegram_callback_queries WHERE update_id = ? OR callback_query_id = ?`,
    ).get(updateId, callbackQueryId);
    if (existing) return { duplicate: true, callback: existing };

    const { lastInsertRowid } = db.prepare(
      `INSERT INTO telegram_callback_queries
         (update_id, callback_query_id, sender_user_id, sender_is_bot, chat_id, chat_type, telegram_message_id,
          data, is_operator, action, outcome, answer_state, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`,
    ).run(
      updateId,
      callbackQueryId,
      senderUserId,
      query.from?.is_bot === true ? 1 : 0,
      chatId,
      chatType,
      messageId,
      data,
      operator ? 1 : 0,
      parsed?.action ?? null,
      operator ? "pending" : "not-applicable",
      nowIso(now),
    );
    const callback = db.prepare(`SELECT * FROM telegram_callback_queries WHERE id = ?`).get(lastInsertRowid);

    let result;
    let controlId = null;
    let confirmationId = null;
    if (!operator) {
      result = { outcome: "non-operator", answerText: null };
    } else if (!parsed) {
      result = { outcome: "invalid", answerText: CONTROL_TEXT.invalid };
    } else if (parsed.action === "confirm" || parsed.action === "back") {
      const resolved = resolveConfirmation(parsed.token, callback);
      if (!resolved) {
        result = { outcome: "invalid", answerText: CONTROL_TEXT.invalid };
      } else {
        controlId = resolved.control.id;
        confirmationId = resolved.confirmation.id;
        result = parsed.action === "confirm" ? handleConfirm(callback, resolved, now) : handleBack(callback, resolved);
      }
    } else {
      const control = resolveControl(parsed.token, callback);
      if (!control) {
        result = { outcome: "invalid", answerText: CONTROL_TEXT.invalid };
      } else {
        controlId = control.id;
        result = parsed.action === "send"
          ? handleSend(callback, control, now)
          : parsed.action === "revise"
            ? handleRevise(callback, control)
            : handleCancel(callback, control);
        confirmationId = result.confirmationId ?? null;
      }
    }

    db.prepare(
      `UPDATE telegram_callback_queries SET outcome = ?, answer_text = ?, control_id = ?, confirmation_id = ? WHERE id = ?`,
    ).run(result.outcome, result.answerText ?? null, controlId, confirmationId, callback.id);
    return {
      duplicate: false,
      callback: db.prepare(`SELECT * FROM telegram_callback_queries WHERE id = ?`).get(callback.id),
      sendActionId: result.sendActionId ?? null,
    };
  });
  return { accepted: true, ...store.immediate() };
}

/**
 * Compact, operator-facing state of a suggestion's latest proposal for the
 * inbox. Labels only: never tokens, hashes, ids or Telegram identities.
 */
export function describeProposalState(suggestionId) {
  const action = db.prepare(
    `SELECT status FROM telegram_send_actions WHERE suggestion_id = ? AND status <> 'rejected' ORDER BY id DESC LIMIT 1`,
  ).get(suggestionId);
  if (action) {
    return {
      pending: "Approved in Telegram, sending",
      processing: "Approved in Telegram, sending",
      sent: "Sent from Telegram",
      failed: "Send failed, not retried",
      uncertain: "Send outcome uncertain, not retried",
    }[action.status];
  }
  if (db.prepare(
    `SELECT 1 FROM sam_reply_revision_requests WHERE suggestion_id = ? AND status IN ('pending','processing') LIMIT 1`,
  ).get(suggestionId)) {
    return "Revision requested";
  }
  const latest = getLatestRevision(suggestionId);
  const control = latest
    ? db.prepare(`SELECT id, status FROM telegram_revision_controls WHERE revision_id = ? ORDER BY id DESC LIMIT 1`).get(latest.id)
    : null;
  if (control?.status === "cancelled") return "Cancelled";
  if (control?.status === "active") {
    const confirming = db.prepare(
      `SELECT 1 FROM telegram_send_confirmations WHERE control_id = ? AND status = 'pending' AND expires_at > ?`,
    ).get(control.id, new Date().toISOString());
    return confirming ? "Awaiting send confirmation" : "Awaiting decision";
  }
  return "Not sent";
}

/**
 * D-025: compact state of a new email's current version, for Sam's chat
 * context. Labels only, like describeProposalState.
 */
export function describeComposeState(composeId) {
  const action = db.prepare(
    `SELECT status FROM telegram_send_actions WHERE compose_id = ? AND status <> 'rejected' ORDER BY id DESC LIMIT 1`,
  ).get(composeId);
  if (action) {
    return {
      pending: "Approved in Telegram, sending",
      processing: "Approved in Telegram, sending",
      sent: "Sent from Telegram",
      failed: "Send failed, not retried",
      uncertain: "Send outcome uncertain, not retried",
    }[action.status];
  }
  const latest = getLatestComposeRevision(composeId);
  const control = latest
    ? db.prepare(`SELECT status FROM telegram_revision_controls WHERE compose_revision_id = ? ORDER BY id DESC LIMIT 1`).get(latest.id)
    : null;
  if (control?.status === "cancelled") return "Cancelled";
  if (control?.status === "active") return "Awaiting decision";
  return "Not sent";
}
