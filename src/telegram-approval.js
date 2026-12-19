// Phase 3C.2C (D-018): executes Telegram human approvals through the existing
// guarded outbound pipeline. This is the ONLY module outside server.js that
// may reach approveAndSend(), and it has no model, prompt or revision-generation
// dependency: between a Confirm Send press and customer SMTP there is no LLM
// call anywhere on this path.
//
// The webhook (src/telegram/controls.js) only persists a telegram_send_actions
// row. This processor then, for each action:
//   1. atomically claims it (pending -> processing);
//   2. in one write transaction, re-runs the exact-revision gate
//      (validateSendContext), refuses if another reply was attempted in the
//      conversation meanwhile, and creates an immutable reply draft from the
//      exact persisted revision bytes -- recipient, subject, sender and
//      In-Reply-To from the trusted thread, compared against the approval-time
//      snapshot -- recording draft_id in the same commit;
//   3. re-validates once more and calls approveAndSend() in the same
//      synchronous turn, so Phase 2A's integrity checks, content hash, atomic
//      draft -> sending claim, SMTP boundary, audit and conservative failure
//      handling all apply unchanged;
//   4. derives the action outcome from the draft row (sent / failed / sending)
//      and schedules one Telegram result message per outcome.
// Crash recovery reconciles from the draft row too: an action whose draft is
// 'sending' after a restart is 'uncertain' and is never retried; a draft that
// is 'sent' is never sent again.
//
// D-025: an action can instead carry a new email from Sam (compose_id). Step 2
// then creates a compose draft from the exact persisted version (subject and
// body, from Sam's mailbox to the proposal's fixed recipient) instead of a
// reply; everything else, including approveAndSend(), is the same.
//
// D-026: a follow-up is such an action tied to a conversation. Step 2 creates a
// reply draft in that conversation (createRevisionFollowUpDraft) and, like a
// reply, is refused when any send was attempted there after the follow-up was
// drafted.
import { db } from "./db.js";
import {
  approveAndSend,
  createRevisionComposeDraft,
  createRevisionFollowUpDraft,
  createRevisionReplyDraft,
  discardDraft,
  DraftError,
} from "./outbound.js";
import { sanitizeError } from "./sanitize-error.js";
import { deliverTelegramNotification, clearInactiveTelegramMarkup } from "./telegram/channel.js";
import { isTelegramConfigured } from "./telegram/config.js";
import { rejectionText, validateSendContext } from "./telegram/controls.js";
import { scheduleTelegramNotification } from "./telegram/outbox.js";

export const TELEGRAM_APPROVED_BY = "telegram-operator";
export const SEND_ACTION_STALE_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 15 * 1000;
const MAX_ACTIONS_PER_SWEEP = 5;

// A follow-up is the only kind of new-email action tied to a conversation.
const isFollowUp = (action) => action.compose_id != null && action.source_thread_id != null;
const what = (action) => (!action.compose_id
  ? `proposal v${action.revision_version}`
  : `the ${isFollowUp(action) ? "follow-up" : "new email"} (v${action.revision_version})`);

export const SEND_RESULT_TEXT = Object.freeze({
  sent: (action) => (!action.compose_id
    ? `Sent proposal v${action.revision_version} to ${action.recipient_email}.`
    : isFollowUp(action)
      ? `Sent the follow-up (v${action.revision_version}) to ${action.recipient_email} from ${action.mailbox_address}.`
      : `Sent the new email (v${action.revision_version}) to ${action.recipient_email} from ${action.mailbox_address}. Replies will show up here like any other email.`),
  failed: (action) => `Sending ${what(action)} to ${action.recipient_email} failed: the mail provider reported an error. I will not retry it automatically. Check the inbox before trying again.`,
  uncertain: (action) => `I could not confirm that ${what(action)} was sent to ${action.recipient_email}. I will not retry it automatically. Check the inbox before trying again.`,
});

class ApprovalRejected extends Error {
  constructor(validation) {
    super(validation.reason);
    this.validation = validation;
  }
}

function recordEvent(action, eventType, data = {}) {
  const suggestion = action.suggestion_id
    ? db.prepare(`SELECT agent_task_id FROM sam_reply_suggestions WHERE id = ?`).get(action.suggestion_id)
    : null;
  if (!suggestion) return;
  db.prepare(`INSERT INTO agent_events (agent_task_id, event_type, event_data) VALUES (?, ?, ?)`).run(
    suggestion.agent_task_id,
    eventType,
    JSON.stringify({
      telegram_send_action_id: action.id,
      approval_channel: "telegram",
      revision_id: action.revision_id,
      revision_version: action.revision_version,
      revision_hash: action.revision_hash,
      draft_id: action.draft_id,
      ...data,
    }),
  );
}

/** Moves a processing action to its terminal state and schedules its one result message, atomically. */
function finishAction(actionId, status, { rejectReason = null, error = null, text }) {
  const finish = db.transaction(() => {
    const action = db.prepare(
      `UPDATE telegram_send_actions
       SET status = ?, reject_reason = ?, last_error = ?, completed_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND status IN ('pending','processing')
       RETURNING *`,
    ).get(status, rejectReason, error, actionId);
    if (!action) return null;
    // A sent new email now has a conversation; link the result to it so a
    // reply to the result message is about that conversation.
    const composeThreadId = action.compose_id && action.draft_id
      ? db.prepare(`SELECT thread_id FROM outbound_drafts WHERE id = ?`).get(action.draft_id)?.thread_id ?? null
      : null;
    scheduleTelegramNotification({
      purpose: `send-${status}`,
      text: text(action),
      sendActionId: action.id,
      sourceThreadId: action.source_thread_id ?? composeThreadId,
      sourceMessageId: action.source_message_id,
    });
    recordEvent(action, `telegram_send_${status}`, rejectReason ? { reason: rejectReason } : {});
    return action;
  });
  return finish.immediate();
}

function rejectAction(actionId, validation) {
  if (validation.reason === "integrity") {
    console.error(`Telegram approval: send action #${actionId} failed revision integrity verification; nothing was sent.`);
  }
  return finishAction(actionId, "rejected", {
    rejectReason: validation.reason,
    text: (action) => rejectionText(validation.reason, { version: action.revision_version, latestVersion: validation.latestVersion }),
  });
}

function claimAction(actionId, now) {
  const idClause = actionId == null ? "" : "AND id = ?";
  return db.prepare(
    `UPDATE telegram_send_actions
     SET status = 'processing', attempt_count = attempt_count + 1, claimed_at = ?, updated_at = datetime('now')
     WHERE id = (SELECT id FROM telegram_send_actions WHERE status = 'pending' ${idClause} ORDER BY id ASC LIMIT 1)
     RETURNING *`,
  ).get(new Date(now()).toISOString(), ...(actionId == null ? [] : [actionId])) || null;
}

/**
 * A reply attempted in this conversation by any channel after the proposal's
 * suggestion was created (other than this action's own draft). Includes
 * uncertain and failed attempts, which are not in `messages`.
 */
function laterAttemptedReply(action, ownDraftId) {
  return db.prepare(
    `SELECT 1 FROM outbound_drafts d, sam_reply_suggestions s
     WHERE s.id = ? AND d.thread_id = ? AND d.status IN ('sending','sent','failed')
       AND d.id <> ? AND datetime(d.created_at) >= datetime(s.created_at)
     LIMIT 1`,
  ).get(action.suggestion_id, action.source_thread_id, ownDraftId ?? 0);
}

/**
 * The same check for a follow-up (D-026): any send attempted in its
 * conversation since it was drafted, by when the attempt was made (a browser
 * draft written earlier but approved afterwards counts). A delivered one is
 * also a newer message, which validateSendContext already refuses; this catches
 * failed and uncertain attempts, which never become messages.
 */
function laterAttemptedFollowUp(proposal, ownDraftId) {
  return db.prepare(
    `SELECT 1 FROM outbound_drafts
     WHERE thread_id = ? AND status IN ('sending','sent','failed') AND id <> ?
       AND datetime(COALESCE(send_attempted_at, created_at)) >= datetime(?)
     LIMIT 1`,
  ).get(proposal.thread_id, ownDraftId ?? 0, proposal.created_at);
}

/**
 * Step 2. Returns the draft id to approve, or null when the action was
 * rejected. A draft is created at most once per action (draft_id is written
 * in the same commit), and any drift from the approval-time snapshot rolls the
 * draft back and rejects instead of adapting.
 */
function ensureDraft(actionId) {
  const create = db.transaction(() => {
    const action = db.prepare(`SELECT * FROM telegram_send_actions WHERE id = ? AND status = 'processing'`).get(actionId);
    if (!action) return { skip: true };
    if (action.draft_id) return { draftId: action.draft_id };
    // A draft was created but no longer exists: its conversation was deleted
    // before the SMTP claim (only never-attempted drafts are deletable).
    if (action.draft_created_at) throw new ApprovalRejected({ reason: "unavailable" });

    const validation = validateSendContext(action);
    if (!validation.ok) throw new ApprovalRejected(validation);
    if (action.compose_id != null) return { draftId: createComposeDraftFor(action, validation) };
    if (laterAttemptedReply(action, null)) throw new ApprovalRejected({ reason: "already-replied" });

    let draft;
    try {
      draft = createRevisionReplyDraft({
        threadId: validation.thread.id,
        fromEmail: action.mailbox_address,
        revisionId: validation.revision.id,
        revisionHash: action.revision_hash,
        bodyText: validation.revision.body_text,
        createdBy: TELEGRAM_APPROVED_BY,
      });
    } catch (error) {
      if (error instanceof DraftError) {
        throw new ApprovalRejected({ reason: error.status === 409 ? "integrity" : "routing-changed" });
      }
      throw error;
    }
    const stored = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
    if (stored.kind !== "reply"
        || stored.thread_id !== action.source_thread_id
        || stored.from_email !== action.mailbox_address
        || stored.to_email !== action.recipient_email
        || stored.subject !== action.subject
        || (stored.in_reply_to || null) !== (action.in_reply_to || null)
        || stored.body_text !== validation.revision.body_text
        || stored.source_revision_hash !== action.revision_hash) {
      throw new ApprovalRejected({ reason: "routing-changed" });
    }
    db.prepare(
      `UPDATE telegram_send_actions SET draft_id = ?, draft_created_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND draft_id IS NULL`,
    ).run(stored.id, action.id);
    return { draftId: stored.id };
  });

  try {
    return create.immediate();
  } catch (error) {
    if (error instanceof ApprovalRejected) {
      rejectAction(actionId, error.validation);
      return { rejected: true };
    }
    throw error;
  }
}

/**
 * D-025 step 2 for a new email, and D-026 for a follow-up (a reply draft in its
 * conversation); runs inside ensureDraft's transaction.
 */
function createComposeDraftFor(action, validation) {
  const followUp = validation.proposal.kind === "follow_up";
  if (followUp && laterAttemptedFollowUp(validation.proposal, null)) throw new ApprovalRejected({ reason: "already-replied" });
  const content = {
    fromEmail: action.mailbox_address,
    subject: validation.revision.subject,
    bodyText: validation.revision.body_text,
    composeRevisionId: validation.revision.id,
    revisionHash: action.revision_hash,
    createdBy: TELEGRAM_APPROVED_BY,
  };
  let draft;
  try {
    draft = followUp
      ? createRevisionFollowUpDraft({ threadId: action.source_thread_id, ...content })
      : createRevisionComposeDraft({ toEmail: action.recipient_email, ...content });
  } catch (error) {
    if (error instanceof DraftError) {
      throw new ApprovalRejected({ reason: error.status === 409 ? "integrity" : "routing-changed" });
    }
    throw error;
  }
  const stored = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(draft.id);
  if (stored.kind !== (followUp ? "reply" : "compose")
      || stored.thread_id !== (followUp ? action.source_thread_id : null)
      || stored.from_email !== action.mailbox_address
      || stored.to_email !== action.recipient_email
      || stored.subject !== action.subject
      || stored.subject !== validation.revision.subject
      || stored.in_reply_to !== (followUp ? action.in_reply_to : null)
      || stored.body_text !== validation.revision.body_text
      || stored.source_revision_hash !== action.revision_hash
      || stored.source_compose_revision_id !== action.compose_revision_id) {
    throw new ApprovalRejected({ reason: "routing-changed" });
  }
  db.prepare(
    `UPDATE telegram_send_actions SET draft_id = ?, draft_created_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ? AND draft_id IS NULL`,
  ).run(stored.id, action.id);
  return stored.id;
}

/**
 * Derives a processing action's outcome from its draft. `interrupted` means no
 * SMTP call of this process can still be in flight for it (startup, or a claim
 * older than SEND_ACTION_STALE_MS): an unfinished 'sending' draft is then
 * uncertain, exactly as Phase 2A treats it, and is never retried.
 */
function reconcileAction(action, { interrupted = false } = {}) {
  const draft = action.draft_id
    ? db.prepare(`SELECT status, send_error FROM outbound_drafts WHERE id = ?`).get(action.draft_id)
    : null;
  if (!draft) return { status: "processing" };
  if (draft.status === "sent") return finishAction(action.id, "sent", { text: SEND_RESULT_TEXT.sent }) || action;
  if (draft.status === "failed") {
    return finishAction(action.id, "failed", { error: sanitizeError(draft.send_error || "send failed"), text: SEND_RESULT_TEXT.failed }) || action;
  }
  if (draft.status === "sending" && interrupted) {
    return finishAction(action.id, "uncertain", { error: "send outcome unknown after interruption", text: SEND_RESULT_TEXT.uncertain }) || action;
  }
  return { status: "processing" };
}

async function runClaimedAction(actionId, { sendMailFn } = {}) {
  const prepared = ensureDraft(actionId);
  if (prepared.skip || prepared.rejected) return { outcome: prepared.rejected ? "rejected" : "skipped" };

  let action = db.prepare(`SELECT * FROM telegram_send_actions WHERE id = ?`).get(actionId);
  const draft = db.prepare(`SELECT * FROM outbound_drafts WHERE id = ?`).get(prepared.draftId);
  if (draft?.status === "draft") {
    // Final gate immediately before the SMTP claim. Everything from here to
    // approveAndSend()'s draft -> sending claim runs synchronously, so no other
    // callback, revision or inbound write can interleave with it.
    const validation = validateSendContext(action);
    const replied = validation.ok && (action.compose_id == null
      ? laterAttemptedReply(action, draft.id)
      : validation.proposal.kind === "follow_up" && laterAttemptedFollowUp(validation.proposal, draft.id));
    if (!validation.ok || replied) {
      discardDraft(draft.id);
      rejectAction(actionId, validation.ok ? { reason: "already-replied" } : validation);
      return { outcome: "rejected" };
    }
    try {
      await approveAndSend(draft.id, {
        approvedBy: TELEGRAM_APPROVED_BY,
        approvalChannel: "telegram",
        expectedContentHash: draft.content_hash,
        ...(sendMailFn ? { sendMailFn } : {}),
      });
    } catch (error) {
      // The draft row is the authority on what happened; see reconcileAction.
      if (!(error instanceof DraftError)) console.error(`Telegram approval: send action #${actionId}: ${sanitizeError(error)}`);
    }
  }
  action = db.prepare(`SELECT * FROM telegram_send_actions WHERE id = ?`).get(actionId);
  if (action.status !== "processing") return { outcome: action.status };
  return { outcome: reconcileAction(action).status };
}

/**
 * Claims and executes one pending action (a specific one when `actionId` is
 * given). A concurrent or repeated call for the same action finds nothing to
 * claim and returns { outcome: "skipped" }.
 */
export async function processTelegramSendAction(actionId = null, { sendMailFn, now = Date.now } = {}) {
  const claimed = claimAction(actionId, now);
  if (!claimed) return { outcome: "skipped" };
  return { actionId: claimed.id, ...(await runClaimedAction(claimed.id, { sendMailFn })) };
}

/**
 * Startup recovery. Nothing can be in flight in a freshly started process, so
 * every 'processing' action is reconciled: before its draft reached SMTP it is
 * returned to 'pending' and resumes exactly once; a 'sending' draft becomes
 * 'uncertain'; a 'sent' or 'failed' draft settles the action without another
 * attempt. Never sends anything itself.
 */
export function recoverInterruptedTelegramSends() {
  const rows = db.prepare(`SELECT * FROM telegram_send_actions WHERE status = 'processing' ORDER BY id ASC`).all();
  let recovered = 0;
  for (const action of rows) {
    const draft = action.draft_id ? db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(action.draft_id) : null;
    if (!draft || draft.status === "draft") {
      if (!draft && action.draft_created_at) {
        rejectAction(action.id, { reason: "unavailable" });
      } else {
        db.prepare(`UPDATE telegram_send_actions SET status = 'pending', updated_at = datetime('now') WHERE id = ? AND status = 'processing'`)
          .run(action.id);
      }
    } else {
      reconcileAction(action, { interrupted: true });
    }
    recovered += 1;
  }
  if (recovered) console.log(`Telegram approval: reconciled ${recovered} interrupted send action(s).`);
  return recovered;
}

/**
 * One bounded sweep: settle stale in-flight actions, execute pending ones, then
 * deliver their Telegram result messages and remove used buttons.
 */
export async function processPendingTelegramSendActions({ limit = MAX_ACTIONS_PER_SWEEP, sendMailFn, client, now = Date.now } = {}) {
  const staleBefore = new Date(now() - SEND_ACTION_STALE_MS).toISOString();
  for (const action of db.prepare(
    `SELECT * FROM telegram_send_actions WHERE status = 'processing' AND claimed_at < ? ORDER BY id ASC LIMIT ?`,
  ).all(staleBefore, limit)) {
    const draft = action.draft_id ? db.prepare(`SELECT status FROM outbound_drafts WHERE id = ?`).get(action.draft_id) : null;
    // Before the SMTP claim every step is synchronous and idempotent, so a
    // stale action whose draft was never claimed simply resumes.
    if (!draft || draft.status === "draft") await runClaimedAction(action.id, { sendMailFn });
    else reconcileAction(action, { interrupted: true });
  }

  let processed = 0;
  for (; processed < limit; processed += 1) {
    const result = await processTelegramSendAction(null, { sendMailFn, now });
    if (result.outcome === "skipped") break;
  }

  const results = db.prepare(
    `SELECT id FROM telegram_notifications WHERE send_action_id IS NOT NULL AND status = 'pending' ORDER BY id ASC LIMIT ?`,
  ).all(limit);
  for (const row of results) await deliverTelegramNotification(row.id, { ...(client ? { client } : {}), now });
  if (processed || results.length) await clearInactiveTelegramMarkup({ ...(client ? { client } : {}), now });
  return { processed, delivered: results.length };
}

let sweeping = false;
async function sweep() {
  if (sweeping) return;
  sweeping = true;
  try {
    await processPendingTelegramSendActions();
  } catch (error) {
    console.error(`Telegram approval: sweep failed: ${sanitizeError(error)}`);
  } finally {
    sweeping = false;
  }
}

/** Runs a sweep soon, e.g. right after the webhook stored a Confirm Send. */
export function kickTelegramApprovalProcessor() {
  if (!isTelegramConfigured()) return;
  setImmediate(sweep);
}

export function startTelegramApprovalProcessor() {
  recoverInterruptedTelegramSends();
  if (!isTelegramConfigured()) return;
  setImmediate(sweep);
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();
}
