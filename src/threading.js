import { db } from "./db.js";
import { isManagedAddress } from "./managed-addresses.js";

/** Strips reply/forward prefixes and collapses whitespace/case for grouping. */
export function normalizeSubject(subject) {
  return subject
    .replace(/^\s*(re|fwd?|sv|aw)\s*:\s*/gi, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ") || "(no subject)";
}

export function normalizeEmail(address) {
  return address.trim().toLowerCase();
}

/**
 * The Subject a reply in a thread is sent with. Shared by the browser reply
 * draft (src/outbound.js) and the Telegram approval routing snapshot, so both
 * human approval channels always agree on it.
 */
export function replySubjectForThread(subjectDisplay) {
  const subject = String(subjectDisplay ?? "");
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

/**
 * Finds or creates the thread for a mailbox + counterpart + subject, and
 * bumps its metadata. mailboxAddress must be trusted, normalized metadata
 * from the caller -- the managed recipient (to_email) for inbound mail, or
 * the fixed outbound sending address for compose -- never derived from the
 * LLM or from parsing the email content itself. Validated here against the
 * application's trusted managed-address configuration rather than trusting
 * the caller blindly, same stance as the rest of this app's boundary checks.
 */
export function findOrCreateThread({ mailboxAddress, counterpartEmail, subject, occurredAt, markUnread }) {
  const mailbox = normalizeEmail(mailboxAddress || "");
  if (!isManagedAddress(mailbox)) {
    throw new Error(`findOrCreateThread: "${mailboxAddress}" is not a managed mailbox address`);
  }
  const email = normalizeEmail(counterpartEmail);
  const normalizedSubject = normalizeSubject(subject);

  const existing = db
    .prepare(`SELECT * FROM threads WHERE mailbox_address = ? AND counterpart_email = ? AND subject_normalized = ?`)
    .get(mailbox, email, normalizedSubject);

  if (existing) {
    db.prepare(
      `UPDATE threads SET last_message_at = ?, unread = ? WHERE id = ?`,
    ).run(occurredAt, markUnread ? 1 : existing.unread, existing.id);
    return existing.id;
  }

  const result = db
    .prepare(
      `INSERT INTO threads (mailbox_address, counterpart_email, subject_normalized, subject_display, last_message_at, unread)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(mailbox, email, normalizedSubject, subject.trim() || "(no subject)", occurredAt, markUnread ? 1 : 0);

  return result.lastInsertRowid;
}

/**
 * Deletes a conversation and its thread-local data. Never-attempted drafts are
 * disposable; attempted outbound rows are detached so their approval/send
 * audit evidence survives after the messages and thread are removed.
 */
export function deleteThread(threadId) {
  const remove = db.transaction(() => {
    // agent_events cascade from agent_tasks. Attachments for disposable drafts
    // cascade too; attachments on retained attempted rows remain as evidence of
    // the exact bytes reviewed/sent.
    db.prepare(`DELETE FROM agent_tasks WHERE thread_id = ?`).run(threadId);
    db.prepare(`DELETE FROM outbound_drafts WHERE thread_id = ? AND status = 'draft'`).run(threadId);
    db.prepare(
      `UPDATE outbound_drafts
       SET thread_id = NULL, message_id = NULL, updated_at = datetime('now')
       WHERE thread_id = ? AND status <> 'draft'`,
    ).run(threadId);
    db.prepare(`DELETE FROM messages WHERE thread_id = ?`).run(threadId);
    return db.prepare(`DELETE FROM threads WHERE id = ?`).run(threadId);
  });

  return remove();
}
