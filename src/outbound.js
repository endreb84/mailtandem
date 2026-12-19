// Outbound approval boundary: the ONLY place in this codebase (besides
// mailer.js itself) that may call sendMail(). Manual reply/compose content
// is captured here as an immutable draft row, reviewed by the operator, and
// only ever sent through approveAndSend() below -- which persists the send
// attempt before contacting SMTP and can never re-send an already-claimed
// draft. See docs/architecture.md for the product requirement
// this implements: no external message leaves the system without an
// explicit human approval action on the exact final content and sender
// identity.
import { isMailboxAddress } from "./email-address.js";
import { displayNameForSender, formatSender } from "./display-names.js";
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { isManagedAddress } from "./managed-addresses.js";
import { findOrCreateThread, normalizeEmail, replySubjectForThread } from "./threading.js";
import { insertAttachments } from "./attachments.js";
import { sendMail } from "./mailer.js";
import { sanitizeError } from "./sanitize-error.js";
import { proposalContentHash } from "./revisions.js";
import { composeContentHash, followUpReference } from "./compose-proposals.js";

export class DraftError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "DraftError";
    this.status = status;
  }
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Stable fingerprint of exactly what would be sent. Attachment bytes
 * themselves are represented by their own hash rather than re-hashed here --
 * cheap, and the per-attachment hash is also stored for its own sake (audit,
 * dedup diagnostics) on outbound_draft_attachments.
 */
function computeContentHash({ fromEmail, fromName, toEmail, subject, bodyText, inReplyTo, attachments }) {
  const canonical = JSON.stringify({
    fromEmail,
    fromName,
    toEmail,
    subject,
    bodyText,
    inReplyTo,
    attachments: attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function withHashes(attachments) {
  return attachments.map((a) => ({ ...a, sha256: sha256Hex(a.content) }));
}

function insertDraftAttachments(draftId, attachments) {
  if (!attachments.length) return;
  const insert = db.prepare(
    `INSERT INTO outbound_draft_attachments (draft_id, filename, content_type, size_bytes, content, content_sha256)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const a of attachments) {
    insert.run(draftId, a.filename, a.contentType, a.sizeBytes, a.content, a.sha256);
  }
}

/** Persists the immutable draft row and all of its attachment bytes atomically. */
function insertDraft(draft, attachments) {
  if (!isMailboxAddress(draft.toEmail)) throw new DraftError("a valid recipient address is required", 400);
  if (/[\r\n]/.test(draft.subject)) throw new DraftError("subject must be a single line", 400);
  const fromName = displayNameForSender(draft.fromEmail);
  const contentHash = computeContentHash({ ...draft, fromName, attachments });
  const insert = db.transaction(() => {
    const { lastInsertRowid: draftId } = db
      .prepare(
        `INSERT INTO outbound_drafts
           (kind, thread_id, from_email, to_email, subject, body_text, in_reply_to, content_hash, created_by,
            source_revision_id, source_revision_hash, source_compose_revision_id, from_display_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        draft.kind,
        draft.threadId,
        draft.fromEmail,
        draft.toEmail,
        draft.subject,
        draft.bodyText,
        draft.inReplyTo,
        contentHash,
        draft.createdBy,
        draft.sourceRevisionId ?? null,
        draft.sourceRevisionHash ?? null,
        draft.sourceComposeRevisionId ?? null,
        fromName,
      );

    insertDraftAttachments(draftId, attachments);
    return draftId;
  });

  return insert();
}

/**
 * Full detail needed to render a review screen and to drive approve-and-send
 * -- everything the operator must see before approving (From/To/Subject/
 * Body/attachments/thread context), plus the content_hash the client echoes
 * back on approval.
 */
export function getDraftForReview(draftId) {
  const draft = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draftId);
  if (!draft) return null;

  const attachments = db
    .prepare(
      `SELECT id, filename, content_type, size_bytes FROM outbound_draft_attachments WHERE draft_id = ? ORDER BY id ASC`,
    )
    .all(draftId);

  let threadContext = null;
  if (draft.thread_id) {
    const thread = db
      .prepare(`SELECT subject_display, counterpart_email, mailbox_address FROM threads WHERE id = ?`)
      .get(draft.thread_id);
    const lastInbound = db
      .prepare(
        `SELECT body_text, created_at FROM messages WHERE thread_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(draft.thread_id);
    threadContext = thread
      ? {
          subjectDisplay: thread.subject_display,
          counterpartEmail: thread.counterpart_email,
          mailboxAddress: thread.mailbox_address,
          lastInboundSnippet: lastInbound ? lastInbound.body_text.slice(0, 500) : null,
        }
      : null;
  }

  return {
    id: draft.id,
    kind: draft.kind,
    threadId: draft.thread_id,
    fromEmail: draft.from_email,
    fromLabel: formatSender(draft.from_email, draft.from_display_name || ""),
    toEmail: draft.to_email,
    subject: draft.subject,
    bodyText: draft.body_text,
    contentHash: draft.content_hash,
    status: draft.status,
    approvalChannel: draft.approval_channel,
    sourceRevisionId: draft.source_revision_id,
    // Operator-facing wording lives on the server (see OUTBOUND_STATUS_LABELS)
    // so the review screen and the activity list can never disagree about what
    // a status means -- particularly that an attempted send is not retryable.
    statusLabel: OUTBOUND_STATUS_LABELS[draft.status] || draft.status,
    createdAt: draft.created_at,
    sentAt: draft.sent_at,
    sendError: draft.send_error,
    attachments: attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      contentType: a.content_type,
      sizeBytes: a.size_bytes,
    })),
    threadContext,
  };
}

/**
 * Creates a reply draft for an existing thread. Sender identity defaults to
 * the thread's own mailbox_address (never MANAGED_ADDRESSES[0]) when the
 * caller doesn't supply one, but either way is re-validated against
 * MANAGED_ADDRESSES here -- a browser-supplied fromEmail is never trusted
 * without this check. Recipient/subject/in-reply-to are derived from the
 * trusted thread row, not taken from the caller.
 */
export function createReplyDraft({ threadId, fromEmail, bodyText, attachments = [], createdBy }) {
  const text = typeof bodyText === "string" ? bodyText.trim() : "";
  return insertReplyDraft({ threadId, fromEmail, bodyText: text, attachments, createdBy });
}

function insertReplyDraft({ threadId, fromEmail, bodyText, attachments = [], createdBy, sourceRevision = null }) {
  const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(threadId);
  if (!thread) throw new DraftError("thread not found", 404);

  const from = normalizeEmail(fromEmail || thread.mailbox_address || "");
  if (!isManagedAddress(from)) {
    throw new DraftError("sender identity is not an allowed managed address", 422);
  }

  if (typeof bodyText !== "string" || !bodyText.trim()) throw new DraftError("message text is required", 400);

  const subject = replySubjectForThread(thread.subject_display);

  const lastInbound = db
    .prepare(
      `SELECT message_id FROM messages WHERE thread_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1`,
    )
    .get(threadId);

  const hashedAttachments = withHashes(attachments);

  const draftId = insertDraft(
    {
      kind: "reply",
      threadId,
      fromEmail: from,
      toEmail: thread.counterpart_email,
      subject,
      bodyText,
      inReplyTo: lastInbound?.message_id || null,
      createdBy: createdBy || null,
      sourceRevisionId: sourceRevision?.id ?? null,
      sourceRevisionHash: sourceRevision?.contentHash ?? null,
    },
    hashedAttachments,
  );

  return getDraftForReview(draftId);
}

/**
 * Phase 3C.2C (D-018): the reply draft for a Telegram-approved proposal. The
 * body is the exact persisted revision text -- not trimmed, reformatted or
 * normalized -- and must still hash to the revision hash the operator approved.
 * Recipient, subject, sender and In-Reply-To are derived from the trusted
 * thread row exactly as for a browser reply draft; the caller then compares
 * them with its approval-time snapshot and rejects any drift. Creating the
 * draft grants nothing: it still has to pass approveAndSend().
 */
export function createRevisionReplyDraft({ threadId, fromEmail, revisionId, revisionHash, bodyText, createdBy }) {
  if (typeof bodyText !== "string" || proposalContentHash(bodyText) !== revisionHash) {
    throw new DraftError("proposal content does not match the approved revision hash", 409);
  }
  const draft = insertReplyDraft({
    threadId,
    fromEmail,
    bodyText,
    createdBy,
    sourceRevision: { id: revisionId, contentHash: revisionHash },
  });
  if (draft.bodyText !== bodyText) {
    throw new DraftError("outbound draft body does not match the approved revision", 409);
  }
  return draft;
}

/**
 * Creates a compose draft for a brand-new outbound message. Unlike a reply,
 * there is no thread yet and no implicit default sender -- the caller must
 * supply an explicit managed identity, which is validated the same way.
 */
export function createComposeDraft({ fromEmail, toEmail, subject, bodyText, attachments = [], createdBy }) {
  const from = normalizeEmail(fromEmail || "");
  if (!isManagedAddress(from)) {
    throw new DraftError("sender identity is not an allowed managed address", 422);
  }

  const to = normalizeEmail(toEmail || "");
  if (!to || !isMailboxAddress(to)) {
    throw new DraftError("a valid recipient address is required", 400);
  }

  const subj = typeof subject === "string" ? subject.trim() : "";
  if (!subj) throw new DraftError("subject is required", 400);

  const text = typeof bodyText === "string" ? bodyText.trim() : "";
  if (!text) throw new DraftError("message text is required", 400);

  const hashedAttachments = withHashes(attachments);

  const draftId = insertDraft(
    {
      kind: "compose",
      threadId: null,
      fromEmail: from,
      toEmail: to,
      subject: subj,
      bodyText: text,
      inReplyTo: null,
      createdBy: createdBy || null,
    },
    hashedAttachments,
  );

  return getDraftForReview(draftId);
}

/**
 * D-025: the compose draft for a Telegram-approved new email from Sam. Subject
 * and body are the exact persisted version -- not trimmed, reformatted or
 * normalized -- and must still hash to the version hash the operator approved.
 * Sender and recipient are re-validated exactly as for a browser compose; the
 * caller then compares the stored row with its approval-time snapshot and
 * rejects any drift. Creating the draft grants nothing: it still has to pass
 * approveAndSend(), which creates the thread on the first successful send.
 */
export function createRevisionComposeDraft({ fromEmail, toEmail, subject, bodyText, composeRevisionId, revisionHash, createdBy }) {
  if (typeof subject !== "string" || typeof bodyText !== "string"
      || composeContentHash({ subject, bodyText }) !== revisionHash) {
    throw new DraftError("new email content does not match the approved version hash", 409);
  }
  const from = normalizeEmail(fromEmail || "");
  if (!isManagedAddress(from)) throw new DraftError("sender identity is not an allowed managed address", 422);
  const to = normalizeEmail(toEmail || "");
  if (!to || !isMailboxAddress(to) || isManagedAddress(to)) throw new DraftError("a valid recipient address is required", 400);
  if (!subject.trim() || /[\r\n]/.test(subject)) throw new DraftError("subject is required", 400);
  if (!bodyText.trim()) throw new DraftError("message text is required", 400);

  const draftId = insertDraft(
    {
      kind: "compose",
      threadId: null,
      fromEmail: from,
      toEmail: to,
      subject,
      bodyText,
      inReplyTo: null,
      createdBy: createdBy || null,
      sourceRevisionHash: revisionHash,
      sourceComposeRevisionId: composeRevisionId ?? null,
    },
    [],
  );
  const draft = getDraftForReview(draftId);
  if (draft.subject !== subject || draft.bodyText !== bodyText) {
    throw new DraftError("outbound draft does not match the approved new email", 409);
  }
  return draft;
}

/**
 * D-026: the reply draft for a Telegram-approved follow-up in an existing
 * conversation. Subject and body are the exact persisted version and must
 * still hash to the version hash the operator approved. Sender, recipient,
 * subject and In-Reply-To are derived from the trusted thread row here (the
 * reference is the conversation's newest delivered Message-ID, see
 * followUpReference); the caller then compares the stored row with its
 * approval-time snapshot and rejects any drift. Creating the draft grants
 * nothing: it still has to pass approveAndSend().
 */
export function createRevisionFollowUpDraft({ threadId, fromEmail, subject, bodyText, composeRevisionId, revisionHash, createdBy }) {
  if (typeof subject !== "string" || typeof bodyText !== "string"
      || composeContentHash({ subject, bodyText }) !== revisionHash) {
    throw new DraftError("follow-up content does not match the approved version hash", 409);
  }
  const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(threadId);
  if (!thread) throw new DraftError("thread not found", 404);
  const from = normalizeEmail(fromEmail || "");
  if (!isManagedAddress(from) || from !== thread.mailbox_address) {
    throw new DraftError("sender identity is not this conversation's managed mailbox", 422);
  }
  const to = thread.counterpart_email;
  if (!to || !isMailboxAddress(to) || isManagedAddress(to)) throw new DraftError("a valid recipient address is required", 400);
  if (subject !== replySubjectForThread(thread.subject_display)) {
    throw new DraftError("subject no longer matches the conversation", 422);
  }
  if (!bodyText.trim()) throw new DraftError("message text is required", 400);

  const draftId = insertDraft(
    {
      kind: "reply",
      threadId: thread.id,
      fromEmail: from,
      toEmail: to,
      subject,
      bodyText,
      inReplyTo: followUpReference(thread.id),
      createdBy: createdBy || null,
      sourceRevisionHash: revisionHash,
      sourceComposeRevisionId: composeRevisionId ?? null,
    },
    [],
  );
  const draft = getDraftForReview(draftId);
  if (draft.subject !== subject || draft.bodyText !== bodyText) {
    throw new DraftError("outbound draft does not match the approved follow-up", 409);
  }
  return draft;
}

// Authenticated human approval channels that may claim a draft (D-018). Both
// run the identical checks below; the channel is recorded for audit only.
const APPROVAL_CHANNELS = new Set(["browser", "telegram"]);

/**
 * The single external-send path. Validates the draft is still exactly what
 * was approved, atomically claims it (persisting the approving operator,
 * timestamp, and send-attempt state BEFORE any SMTP call -- see the
 * UPDATE ... WHERE status = 'draft' below), sends it, and records the
 * outcome. `sendMailFn` is injectable for tests, same pattern as
 * analyze/notify in src/agent/runner.js.
 */
export async function approveAndSend(
  draftId,
  { approvedBy, expectedContentHash, approvalChannel = "browser", sendMailFn = sendMail } = {},
) {
  if (!APPROVAL_CHANNELS.has(approvalChannel)) throw new DraftError("unknown approval channel", 400);
  // Read, integrity-check, and claim in one SQLite transaction. The attachment
  // Buffers returned from this snapshot are the exact bytes later handed to
  // SMTP, so no second read can drift from what was verified and claimed.
  const claimDraft = db.transaction(() => {
    const draft = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draftId);
    if (!draft) throw new DraftError("draft not found", 404);

    if (typeof expectedContentHash !== "string" || !expectedContentHash) {
      throw new DraftError("content hash is required -- review the draft before approving", 400);
    }
    if (expectedContentHash !== draft.content_hash) {
      throw new DraftError("draft content has changed since it was reviewed -- re-review before approving", 409);
    }

    // Defense in depth: re-validate the sender identity at approval time too,
    // in case managed-address configuration changed since the draft was made.
    if (!isManagedAddress(draft.from_email)) {
      throw new DraftError("sender identity is no longer an allowed managed address", 422);
    }

    if (draft.from_display_name !== displayNameForSender(draft.from_email)) {
      throw new DraftError("sender display name has changed -- create and review a new draft", 409);
    }
    if (!isMailboxAddress(draft.to_email)) throw new DraftError("recipient is not a single mailbox address", 422);

    const attachmentRows = db
      .prepare(
        `SELECT filename, content_type, size_bytes, content, content_sha256
         FROM outbound_draft_attachments WHERE draft_id = ? ORDER BY id ASC`,
      )
      .all(draftId);

    const verifiedAttachments = attachmentRows.map((attachment) => {
      const actualHash = sha256Hex(attachment.content);
      if (attachment.size_bytes !== attachment.content.length || attachment.content_sha256 !== actualHash) {
        throw new DraftError("draft attachment integrity check failed -- create and review a new draft", 409);
      }
      return {
        filename: attachment.filename,
        contentType: attachment.content_type,
        sizeBytes: attachment.size_bytes,
        sha256: actualHash,
      };
    });

    const actualContentHash = computeContentHash({
      fromEmail: draft.from_email,
      fromName: draft.from_display_name,
      toEmail: draft.to_email,
      subject: draft.subject,
      bodyText: draft.body_text,
      inReplyTo: draft.in_reply_to,
      attachments: verifiedAttachments,
    });
    if (actualContentHash !== draft.content_hash) {
      throw new DraftError("draft content has changed since it was reviewed -- re-review before approving", 409);
    }

    // Atomic claim: only the caller that flips status draft -> sending ever
    // proceeds to send. A double click, HTTP retry, or a second concurrent
    // request for the same draft id gets `changes === 0` here and never
    // touches SMTP.
    const claim = db
      .prepare(
        `UPDATE outbound_drafts
         SET status = 'sending', approved_by = ?, approved_at = datetime('now'), approval_channel = ?,
             approved_content_hash = ?, send_attempted_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status = 'draft'`,
      )
      .run(approvedBy || null, approvalChannel, draft.content_hash, draftId);

    if (claim.changes !== 1) {
      const current = db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(draftId);
      throw new DraftError(`draft is not awaiting approval (current status: ${current?.status || "unknown"})`, 409);
    }

    return { draft, attachmentRows };
  });

  const { draft, attachmentRows } = claimDraft();

  let result;
  try {
    result = await sendMailFn({
      from: draft.from_email,
      to: draft.to_email,
      subject: draft.subject,
      text: draft.body_text,
      inReplyTo: draft.in_reply_to || undefined,
      attachments: attachmentRows.map((a) => ({ filename: a.filename, content: a.content, contentType: a.content_type })),
    });
  } catch (err) {
    // Treated identically to a returned "failed" outcome below -- the
    // 'sending' claim above already persisted before this call, so either
    // path lands on the same conservative, non-retrying failure handling.
    result = { outcome: "failed", error: sanitizeError(err) };
  }

  const now = new Date().toISOString();

  if (result.outcome === "sent") {
    // Re-read the link after SMTP: conversation deletion may have detached
    // this audit row while the network call was in flight. A compose draft has
    // no thread until its first successful send and still creates one; a reply
    // detached by deletion records the successful outcome without recreating
    // the conversation the operator deliberately removed.
    const currentDraft = db.prepare(`SELECT thread_id FROM outbound_drafts WHERE id = ?`).get(draftId);
    let threadId = currentDraft?.thread_id || null;
    if (!threadId && draft.kind === "compose") {
      threadId = findOrCreateThread({
        mailboxAddress: draft.from_email,
        counterpartEmail: draft.to_email,
        subject: draft.subject,
        occurredAt: now,
        markUnread: false,
      });
    }

    if (!threadId) {
      db.prepare(
        `UPDATE outbound_drafts
         SET status = 'sent', sent_at = ?, provider_message_id = ?, updated_at = ?
         WHERE id = ? AND status = 'sending'`,
      ).run(now, result.messageId || null, now, draftId);

      return { outcome: "sent", draftId, threadId: null, messageId: null, providerMessageId: result.messageId || null };
    }

    const insertSent = db.transaction(() => {
      const { lastInsertRowid: messageId } = db
        .prepare(
          `INSERT INTO messages (thread_id, direction, from_email, to_email, subject, body_text, message_id, provider_reference, created_at)
           VALUES (?, 'outbound', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(threadId, draft.from_email, draft.to_email, draft.subject, draft.body_text, result.messageId || null, result.messageId || null, now);

      insertAttachments(
        messageId,
        attachmentRows.map((a) => ({ filename: a.filename, contentType: a.content_type, sizeBytes: a.size_bytes, content: a.content })),
      );

      db.prepare(`UPDATE threads SET last_message_at = ? WHERE id = ?`).run(now, threadId);

      db.prepare(
        `UPDATE outbound_drafts SET status = 'sent', sent_at = ?, provider_message_id = ?, message_id = ?, thread_id = ?, updated_at = ? WHERE id = ?`,
      ).run(now, result.messageId || null, messageId, threadId, now, draftId);

      return messageId;
    });
    const messageId = insertSent();

    return { outcome: "sent", draftId, threadId, messageId, providerMessageId: result.messageId || null };
  }

  // Conservative on failure: mark 'failed' but this draft can never be
  // auto-retried (see the status='draft' claim above) -- attempting again
  // requires a new, explicit draft creation + approval, a fresh operator
  // action rather than an automatic resend of a send whose outcome we
  // could not confirm.
  db.prepare(`UPDATE outbound_drafts SET status = 'failed', send_error = ?, updated_at = ? WHERE id = ?`).run(
    result.error || "send failed",
    now,
    draftId,
  );

  throw new DraftError(result.error || "send failed", 502);
}

// ---------------------------------------------------------------------------
// Operator-facing outbound activity, discard, and stored-attachment access.
//
// These are the state-transition/read rules for the pending-draft workflow,
// kept here rather than in server.js so the HTTP layer stays a thin, dumb
// adapter: the browser never decides what is discardable, what is approvable,
// or which attachment belongs to which draft. See docs/architecture.md.
// ---------------------------------------------------------------------------

/**
 * Operator-facing wording for each status. Deliberately explicit that a
 * failed or uncertain attempt is NOT automatically retried -- the UI must
 * never imply an attempted send can simply be re-fired (see D-007).
 */
export const OUTBOUND_STATUS_LABELS = {
  draft: "Draft: awaiting approval",
  sending: "Sending: delivery outcome uncertain",
  failed: "Failed: not automatically retried",
  sent: "Sent",
};

/**
 * A 'sending' row older than this is *displayed* as stale (its process most
 * likely died mid-SMTP-call). This is presentation only: there is deliberately
 * no timeout that transitions the row to another status, because this app
 * cannot tell whether delivery actually happened. See D-007.
 */
export const STALE_SENDING_AFTER = "-10 minutes";

const BODY_PREVIEW_CHARS = 200;

// Timestamps are written in two shapes in this table -- SQLite's
// datetime('now') ("YYYY-MM-DD HH:MM:SS", UTC) from column defaults and the
// approval claim, and new Date().toISOString() from the post-SMTP updates.
// strftime() parses both and emits one explicit UTC form, so the browser's
// Date parsing can never read a UTC timestamp as local time.
const ISO = (column) => `strftime('%Y-%m-%dT%H:%M:%SZ', ${column})`;

const ACTIVITY_COLUMNS = `
  d.id, d.kind, d.status, d.thread_id, d.from_email, d.to_email, d.subject,
  substr(d.body_text, 1, ${BODY_PREVIEW_CHARS + 1}) AS body_preview,
  length(d.body_text) AS body_length,
  ${ISO("d.created_at")} AS created_at,
  ${ISO("d.updated_at")} AS updated_at,
  ${ISO("d.send_attempted_at")} AS send_attempted_at,
  ${ISO("d.sent_at")} AS sent_at,
  d.send_error, d.approved_by, d.approval_channel,
  (SELECT COUNT(*) FROM outbound_draft_attachments a WHERE a.draft_id = d.id) AS attachment_count,
  (d.status = 'sending' AND d.send_attempted_at IS NOT NULL
     AND d.send_attempted_at <= datetime('now', @staleAfter)) AS stale
`;

function shapeActivityRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    statusLabel: OUTBOUND_STATUS_LABELS[row.status] || row.status,
    threadId: row.thread_id,
    fromEmail: row.from_email,
    toEmail: row.to_email,
    subject: row.subject,
    bodyPreview:
      row.body_length > BODY_PREVIEW_CHARS ? `${row.body_preview.slice(0, BODY_PREVIEW_CHARS)}…` : row.body_preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sendAttemptedAt: row.send_attempted_at,
    sentAt: row.sent_at,
    // Already sanitized by sanitizeError() before it was ever stored (see the
    // failure handling in approveAndSend), so this is safe to show an operator.
    sendError: row.send_error,
    approvedBy: row.approved_by,
    approvalChannel: row.approval_channel,
    attachmentCount: row.attachment_count,
    stale: Boolean(row.stale),
  };
}

/**
 * Everything the outbound activity panel shows, in one round trip:
 *
 *   pending        -- status 'draft': never attempted, still discardable.
 *   needsAttention -- status 'sending' or 'failed': an attempt WAS made. These
 *                     are audit evidence, are never auto-retried, and are not
 *                     discardable.
 *   recentlySent   -- a small read-only tail of delivered mail for context,
 *                     not a full sent-mail archive.
 *
 * Bodies are truncated to a preview here rather than shipped in full for
 * every row -- the authoritative full content comes from getDraftForReview().
 */
export function listOutboundActivity({ pendingLimit = 100, attentionLimit = 50, recentLimit = 10 } = {}) {
  const query = (where, order, limit) =>
    db
      .prepare(`SELECT ${ACTIVITY_COLUMNS} FROM outbound_drafts d WHERE ${where} ORDER BY ${order} LIMIT @limit`)
      .all({ staleAfter: STALE_SENDING_AFTER, limit })
      .map(shapeActivityRow);

  return {
    pending: query("d.status = 'draft'", "d.created_at DESC, d.id DESC", pendingLimit),
    needsAttention: query("d.status IN ('sending','failed')", "d.updated_at DESC, d.id DESC", attentionLimit),
    recentlySent: query("d.status = 'sent'", "d.sent_at DESC, d.id DESC", recentLimit),
  };
}

/**
 * Discards a never-attempted draft, removing its row and (by ON DELETE
 * CASCADE) its stored attachment bytes.
 *
 * Only `status = 'draft'` is disposable. A row in 'sending', 'failed' or
 * 'sent' represents an attempt that actually reached -- or may have reached --
 * the outside world, and is retained as audit evidence exactly as conversation
 * deletion retains it (see D-009 and threading.js's deleteThread).
 *
 * The `AND status = 'draft'` on the DELETE, not the SELECT above it, is what
 * makes this race-safe: if approveAndSend() has already claimed this draft for
 * sending, the DELETE matches no row and nothing is removed. The SELECT only
 * exists to report *why* the discard was refused.
 */
export function discardDraft(draftId) {
  const discard = db.transaction(() => {
    const draft = db.prepare(`SELECT id, status FROM outbound_drafts WHERE id = ?`).get(draftId);
    if (!draft) throw new DraftError("draft not found", 404);
    if (draft.status !== "draft") {
      throw new DraftError(
        `only a draft awaiting approval can be discarded -- an attempted send is kept as audit evidence (current status: ${draft.status})`,
        409,
      );
    }

    const attachmentCount = db
      .prepare(`SELECT COUNT(*) count FROM outbound_draft_attachments WHERE draft_id = ?`)
      .get(draftId).count;

    const result = db.prepare(`DELETE FROM outbound_drafts WHERE id = ? AND status = 'draft'`).run(draftId);
    if (result.changes !== 1) {
      throw new DraftError("draft is no longer awaiting approval -- it was claimed for sending", 409);
    }

    return { draftId, attachmentsRemoved: attachmentCount };
  });

  return discard();
}

/**
 * One stored draft attachment, addressed by BOTH ids so an attachment can
 * never be read through a draft it does not belong to. Returns the persisted
 * bytes captured at draft-creation time -- never a filesystem path, and never
 * the browser's original upload.
 */
export function getDraftAttachment(draftId, attachmentId) {
  return (
    db
      .prepare(
        `SELECT id, draft_id, filename, content_type, size_bytes, content
         FROM outbound_draft_attachments WHERE id = ? AND draft_id = ?`,
      )
      .get(attachmentId, draftId) || null
  );
}
