import { isMailboxAddress } from "./email-address.js";
// New emails from Sam (D-025): immutable persistence for a brand-new email the
// operator asked Sam for in Telegram. Like revisions.js, this module knows
// nothing about providers, Telegram transport, outbound drafts, approval or
// SMTP. The sender is always Sam's own mailbox; the recipient is fixed per
// proposal; subject and body are versioned together.
//
// Follow-ups (D-026) use the same proposals and versions for a new message in
// an existing conversation. Sender, recipient, subject ("Re: ...") and the
// In-Reply-To reference all come from the thread when the proposal is created
// and never change; only the body is revised. The proposal remembers the
// thread's newest message (the anchor), so anything that arrives or is sent
// in the conversation afterwards makes it stale instead of sendable.
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { isManagedAddress } from "./managed-addresses.js";
import { SAM_ADDRESS } from "./sam-identity.js";
import { normalizeEmail, replySubjectForThread } from "./threading.js";

export const MAX_COMPOSE_SUBJECT_CHARS = 200;
export const MAX_COMPOSE_BODY_CHARS = 5000;
export const MAX_COMPOSE_INSTRUCTION_CHARS = 2000;
// A direct Telegram message (not a reply) is about the newest still-open new
// email from roughly the same stretch of conversation, never an old one.
export const OPEN_COMPOSE_WINDOW_HOURS = 48;


export class ComposeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ComposeError";
    this.code = code;
  }
}

/** Hash of exactly what a version would send: its subject and its body. */
export function composeContentHash({ subject, bodyText }) {
  return createHash("sha256").update(JSON.stringify([String(subject), String(bodyText)]), "utf8").digest("hex");
}

/** A usable recipient address, or null. Sam never emails a mailbox this app manages. */
export function composeRecipient(address) {
  const email = normalizeEmail(String(address || ""));
  if (!isMailboxAddress(email)) return null;
  return email;
}

function checkContent({ subject, bodyText }) {
  if (typeof subject !== "string" || !subject.trim() || subject.length > MAX_COMPOSE_SUBJECT_CHARS || /[\r\n]/.test(subject)) {
    throw new ComposeError("new email subject is invalid", "subject");
  }
  if (typeof bodyText !== "string" || !bodyText.trim() || bodyText.length > MAX_COMPOSE_BODY_CHARS) {
    throw new ComposeError("new email body is invalid", "body");
  }
}

export function getComposeProposal(composeId) {
  return composeId ? db.prepare(`SELECT * FROM sam_compose_proposals WHERE id = ?`).get(composeId) || null : null;
}

export function getComposeRevision(revisionId) {
  return revisionId ? db.prepare(`SELECT * FROM sam_compose_revisions WHERE id = ?`).get(revisionId) || null : null;
}

export function getLatestComposeRevision(composeId) {
  return db.prepare(
    `SELECT * FROM sam_compose_revisions WHERE compose_id = ? ORDER BY version DESC LIMIT 1`,
  ).get(composeId) || null;
}

/** True once a Telegram approval exists for the proposal (whatever its outcome). */
export function isComposeApproved(composeId) {
  return Boolean(db.prepare(
    `SELECT 1 FROM telegram_send_actions WHERE compose_id = ? AND status <> 'rejected' LIMIT 1`,
  ).get(composeId));
}

/** Creates a proposal and its immutable v1 atomically. Returns { proposal, revision }. */
export function insertComposeProposal({ recipientEmail, subject, bodyText, chatRequestId = null, instruction = null, provider = null, model = null, promptVersion = null }) {
  if (!SAM_ADDRESS) throw new ComposeError("agent mailbox is not configured", "sender");
  const recipient = composeRecipient(recipientEmail);
  if (!recipient) throw new ComposeError("new email recipient is invalid", "recipient");
  if (isManagedAddress(recipient)) throw new ComposeError("new email recipient is a managed mailbox", "own-inbox");
  checkContent({ subject, bodyText });
  const insert = db.transaction(() => {
    const { lastInsertRowid: composeId } = db.prepare(
      `INSERT INTO sam_compose_proposals (chat_request_id, mailbox_address, recipient_email) VALUES (?, ?, ?)`,
    ).run(chatRequestId, SAM_ADDRESS, recipient);
    const { lastInsertRowid: revisionId } = db.prepare(
      `INSERT INTO sam_compose_revisions
         (compose_id, version, parent_revision_id, source_type, subject, body_text, content_hash,
          chat_request_id, instruction_text, provider, model, prompt_version)
       VALUES (?, 1, NULL, 'initial', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      composeId,
      subject,
      bodyText,
      composeContentHash({ subject, bodyText }),
      chatRequestId,
      instruction ? String(instruction).slice(0, MAX_COMPOSE_INSTRUCTION_CHARS) : null,
      provider,
      model,
      promptVersion,
    );
    return { proposal: getComposeProposal(composeId), revision: getComposeRevision(revisionId) };
  });
  return insert.immediate();
}

/** The conversation's newest message in arrival order (row id), or null. */
export function followUpAnchor(threadId) {
  return db.prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1`).get(threadId) || null;
}

/**
 * The Message-ID a follow-up answers: the newest message in the conversation
 * that reached the other side (a failed legacy send never did) and has one.
 * Our own sent Message-IDs are stored as sent, so a nudge after our last email
 * threads under that email.
 */
export function followUpReference(threadId) {
  const row = db.prepare(
    `SELECT message_id FROM messages
     WHERE thread_id = ? AND message_id IS NOT NULL AND message_id <> ''
       AND NOT (direction = 'outbound' AND send_error IS NOT NULL)
     ORDER BY id DESC LIMIT 1`,
  ).get(threadId);
  return row && row.message_id.length <= 998 ? row.message_id : null;
}

/**
 * Creates a follow-up in conversation `threadId` and its immutable v1,
 * atomically. Everything except the body comes from the thread as it is now:
 * its mailbox, its counterpart, "Re:" + its subject, and its newest message.
 */
export function insertFollowUpProposal({ threadId, bodyText, chatRequestId = null, instruction = null, provider = null, model = null, promptVersion = null }) {
  const insert = db.transaction(() => {
    const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(threadId);
    if (!thread) throw new ComposeError("the conversation no longer exists", "gone");
    if (!isManagedAddress(thread.mailbox_address)) throw new ComposeError("the conversation's mailbox is not managed", "mailbox");
    if (!composeRecipient(thread.counterpart_email)) throw new ComposeError("the conversation's counterpart is not a usable address", "recipient");
    if (isManagedAddress(thread.counterpart_email)) throw new ComposeError("the conversation is with a managed mailbox", "own-inbox");
    const anchor = followUpAnchor(thread.id);
    if (!anchor) throw new ComposeError("the conversation has no messages", "gone");
    const subject = replySubjectForThread(thread.subject_display);
    checkContent({ subject, bodyText });

    const { lastInsertRowid: composeId } = db.prepare(
      `INSERT INTO sam_compose_proposals
         (chat_request_id, kind, mailbox_address, recipient_email, thread_id, anchor_message_id, in_reply_to)
       VALUES (?, 'follow_up', ?, ?, ?, ?, ?)`,
    ).run(chatRequestId, thread.mailbox_address, thread.counterpart_email, thread.id, anchor.id, followUpReference(thread.id));
    const { lastInsertRowid: revisionId } = db.prepare(
      `INSERT INTO sam_compose_revisions
         (compose_id, version, parent_revision_id, source_type, subject, body_text, content_hash,
          chat_request_id, instruction_text, provider, model, prompt_version)
       VALUES (?, 1, NULL, 'initial', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      composeId,
      subject,
      bodyText,
      composeContentHash({ subject, bodyText }),
      chatRequestId,
      instruction ? String(instruction).slice(0, MAX_COMPOSE_INSTRUCTION_CHARS) : null,
      provider,
      model,
      promptVersion,
    );
    return { proposal: getComposeProposal(composeId), revision: getComposeRevision(revisionId) };
  });
  return insert.immediate();
}

/**
 * Why a follow-up can no longer go out as written, or null. Reads only the
 * conversation; a send that was attempted but never became a message is
 * checked by the approval processor.
 *   unavailable            the conversation or its anchor message is gone
 *   conversation-advanced  they wrote since the follow-up was drafted
 *   already-replied        we wrote since
 *   routing-changed        the thread's mailbox, counterpart or reference changed
 */
export function followUpProblem(proposal) {
  const thread = proposal?.thread_id ? db.prepare(`SELECT * FROM threads WHERE id = ?`).get(proposal.thread_id) : null;
  const anchor = thread ? db.prepare(`SELECT id, thread_id FROM messages WHERE id = ?`).get(proposal.anchor_message_id) : null;
  if (!thread || !anchor || anchor.thread_id !== thread.id) return "unavailable";
  // Row ids follow arrival order, unlike created_at (the sender's Date header).
  const newer = db.prepare(`SELECT direction FROM messages WHERE thread_id = ? AND id > ?`).all(thread.id, anchor.id);
  if (newer.some((m) => m.direction === "inbound")) return "conversation-advanced";
  if (newer.length) return "already-replied";
  if (thread.mailbox_address !== proposal.mailbox_address || !isManagedAddress(proposal.mailbox_address)
      || thread.counterpart_email !== proposal.recipient_email || isManagedAddress(proposal.recipient_email)
      || followUpReference(thread.id) !== (proposal.in_reply_to ?? null)) {
    return "routing-changed";
  }
  return null;
}

/**
 * Appends the next version on top of `parentRevisionId`, which must still be
 * the head (a concurrent change makes this throw rather than fork).
 */
export function appendComposeRevision({ composeId, parentRevisionId, subject, bodyText, chatRequestId = null, instruction = null, provider = null, model = null, promptVersion = null }) {
  checkContent({ subject, bodyText });
  const append = db.transaction(() => {
    const head = getLatestComposeRevision(composeId);
    if (!head || head.id !== parentRevisionId) throw new ComposeError("the new email changed while it was being revised", "stale");
    if (isComposeApproved(composeId)) throw new ComposeError("the new email was already approved for sending", "approved");
    if (getComposeProposal(composeId).kind === "follow_up" && subject !== head.subject) {
      throw new ComposeError("a follow-up keeps its conversation's subject", "subject");
    }
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO sam_compose_revisions
         (compose_id, version, parent_revision_id, source_type, subject, body_text, content_hash,
          chat_request_id, instruction_text, provider, model, prompt_version)
       VALUES (?, ?, ?, 'operator_revision', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      composeId,
      head.version + 1,
      head.id,
      subject,
      bodyText,
      composeContentHash({ subject, bodyText }),
      chatRequestId,
      instruction ? String(instruction).slice(0, MAX_COMPOSE_INSTRUCTION_CHARS) : null,
      provider,
      model,
      promptVersion,
    );
    return getComposeRevision(lastInsertRowid);
  });
  return append.immediate();
}

/**
 * The new email or follow-up a direct (unlinked) Telegram message is about: the
 * newest proposal whose current version still has live Send / Revise / Cancel buttons,
 * written within the window. Null when there is none.
 */
export function openComposeForDirectChat({ withinHours = OPEN_COMPOSE_WINDOW_HOURS } = {}) {
  const row = db.prepare(
    `SELECT p.id FROM sam_compose_proposals p
     JOIN sam_compose_revisions r ON r.compose_id = p.id
       AND r.version = (SELECT MAX(version) FROM sam_compose_revisions WHERE compose_id = p.id)
     WHERE r.created_at >= datetime('now', ?)
       AND EXISTS (SELECT 1 FROM telegram_revision_controls c WHERE c.compose_revision_id = r.id AND c.status = 'active')
       AND NOT EXISTS (SELECT 1 FROM telegram_send_actions a WHERE a.compose_id = p.id AND a.status <> 'rejected')
     ORDER BY r.created_at DESC, p.id DESC LIMIT 1`,
  ).get(`-${Number(withinHours)} hours`);
  return row ? row.id : null;
}
