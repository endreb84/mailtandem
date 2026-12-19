// Builds and sends the operator's internal notification email for one
// analyzed task. Recipient is ALWAYS config.NOTIFY_TO -- nothing in this file
// accepts a recipient from a caller, a message, or the LLM output, so there
// is no parameter to smuggle a different address through even by mistake.
//
// Phase 3C.1 (D-015): the email comes from Sam and carries the Message-ID of
// this task's operator_notifications row, created before the first send and
// reused on every retry, so an operator reply can be linked back to this task
// and conversation.
import { db } from "../db.js";
import { NOTIFY_TO, OPERATOR_NAME, AGENT_NAME, NEW_MESSAGE_EMAIL_ENABLED, isNotifyConfigured } from "./config.js";
import { sendOperatorNotification } from "../mailer.js";
import { NOTIFICATION_KIND, deliverNotification, ensureNotificationRecord } from "../operator-notifications.js";
import { markNotificationSent, markNotificationFailed } from "./tasks.js";
import { getReplySuggestionForTask } from "./reply-suggestions.js";
import { buildOperatorBriefing } from "./briefing.js";

/** Strips control characters (in particular CR/LF) before a value can reach a mail header. */
function sanitizeHeaderPiece(value, maxLen = 150) {
  return String(value ?? "")
    .replace(/[\x00-\x1F\x7F]/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Body content is plain text, not a header -- CRLF is harmless there, but length is still bounded. */
function sanitizeBodyPiece(value, maxLen = 2000) {
  return String(value ?? "").slice(0, maxLen);
}

function replyView(task, suggestion) {
  if (suggestion?.status === "suggested") {
    return { status: "suggested", bodyText: suggestion.body_text };
  }
  if (suggestion?.status === "no_reply") return { status: "no_reply", bodyText: null };
  if (suggestion?.status === "failed") return { status: "failed", bodyText: null };
  if (suggestion?.status === "pending") return { status: "pending", bodyText: null };

  // Historical pre-Phase-3A tasks were never backfilled. Preserve their
  // existing notification behavior without creating a suggestion record or
  // incurring new model usage.
  if (task.response_recommended && task.proposed_reply) {
    return { status: "suggested", bodyText: task.proposed_reply };
  }
  return { status: "no_reply", bodyText: null };
}

function buildSubject(task, { threadSubject, reply }) {
  const sender = sanitizeHeaderPiece(task.sender_name, 60) || "someone";
  // The thread's own subject line reads far more naturally here than a
  // truncated mid-sentence slice of intent_summary would.
  const gist = sanitizeHeaderPiece(threadSubject, 70) || sanitizeHeaderPiece(task.intent_summary || task.message_summary, 70) || "New message";
  const verdict = reply.status === "suggested"
    ? "reply suggested"
    : reply.status === "failed"
      ? "reply suggestion unavailable"
      : "no reply needed";
  return sanitizeHeaderPiece(`[${AGENT_NAME}] ${gist} from ${sender}: ${verdict}`, 200);
}

/**
 * Reads like a colleague's briefing, not a field dump: a warm greeting, the
 * model's own one-line take, what the sender is saying, and Sam's short
 * assessment (all from the shared briefing model in briefing.js, generated once
 * alongside the rest of the analysis and persisted by tasks.js's markAnalyzed,
 * so a later notification retry reuses the exact same wording rather than
 * asking the model again), a compact decision line, the draft reply
 * (untouched, still professional/external-register), and a plain safety note.
 * Telegram renders the same summary and assessment with explicit labels.
 */
function buildBody(task, reply) {
  const greeting = OPERATOR_NAME ? `Hi ${sanitizeBodyPiece(OPERATOR_NAME, 60)},` : "Hi,";
  const shared = buildOperatorBriefing(task);
  // The fallback only covers an analysis with no take at all; an opening
  // dropped as a repeat of the assessment is not replaced.
  const opening = shared.opening || (shared.assessment ? "" : "This one's worth a look.");
  const summary = shared.summary;
  const briefing = shared.assessment;
  const decision = reply.status === "suggested"
    ? "Reply suggested"
    : reply.status === "failed"
      ? "Reply suggestion unavailable"
      : "No reply needed";
  const decisionLine = `${task.relevance_score == null ? "Relevance: not scored" : `Relevance: ${task.relevance_score}/100`} · ${decision}`;
  const hasReply = reply.status === "suggested" && Boolean(reply.bodyText);

  const lines = [greeting];
  if (opening) lines.push("", opening);
  if (summary) lines.push("", summary);
  if (briefing) lines.push("", briefing);
  lines.push("", decisionLine, "");

  if (hasReply) {
    lines.push("Here's how I'd reply:", "", "---", "", sanitizeBodyPiece(reply.bodyText, 3000), "", "---", "");
  }

  lines.push(
    `Task #${task.id}`,
    "",
    hasReply
      ? "I haven't sent anything. This is just my suggested reply for now."
      : "I haven't taken any action.",
    "",
    sanitizeBodyPiece(AGENT_NAME, 60),
  );
  return lines.join("\n");
}

/**
 * Phase 3C.2C: routine new-message email is switched off, so Telegram carries
 * this task's operator notification. The task is stamped as suppressed (it
 * leaves the email retry queue for good) and no operator_notifications row or
 * email is created. Operational alerts and acknowledgements do not come
 * through here and are unaffected.
 */
function suppressRoutineEmail(taskId, reason = "routine new-message email disabled") {
  const { changes } = db.prepare(
    `UPDATE agent_tasks SET notification_suppressed_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ? AND state = 'analyzed' AND notification_state = 'pending' AND notification_suppressed_at IS NULL`,
  ).run(taskId);
  if (changes) {
    db.prepare(`INSERT INTO agent_events (agent_task_id, event_type, event_data) VALUES (?, 'notification_suppressed', ?)`)
      .run(taskId, JSON.stringify({ channel: "email", reason }));
  }
  return { sent: false, skipped: true, suppressed: changes === 1 };
}

/**
 * Sends (or retries) the operator notification for one already-analyzed
 * task. Self-contained by design: reloads the task, its message, and its
 * thread fresh from SQLite rather than trusting values passed in, so this
 * behaves identically whether called right after analysis or later during a
 * retry sweep after a restart. Never throws -- a notification problem is
 * recorded on the task and must never propagate up into the analysis path.
 */
export async function sendNotificationForTask(
  taskId,
  { send = sendOperatorNotification, newMessageEmailEnabled = NEW_MESSAGE_EMAIL_ENABLED } = {},
) {
  try {
    if (!newMessageEmailEnabled) return suppressRoutineEmail(taskId);
    // The operator wrote this one (D-023): nothing to tell them about.
    if (db.prepare(`SELECT operator_authored FROM agent_tasks WHERE id = ?`).get(taskId)?.operator_authored) {
      return suppressRoutineEmail(taskId, "operator-authored message");
    }
    if (!isNotifyConfigured()) return { sent: false, skipped: true };

    const task = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(taskId);
    if (!task || task.state !== "analyzed" || task.notification_state === "sent" || task.notification_suppressed_at) {
      return { sent: false, skipped: true };
    }

    const suggestion = getReplySuggestionForTask(task.id);
    const reply = replyView(task, suggestion);
    if (reply.status === "pending") return { sent: false, skipped: true };

    const thread = db.prepare(`SELECT subject_display FROM threads WHERE id = ?`).get(task.thread_id);

    const threadSubject = thread?.subject_display || "(no subject)";
    const text = buildBody(task, reply);

    // NOTIFY_TO is a trusted config constant -- never derived from the
    // message, the thread, or the LLM output above. Every link on the record
    // comes from the stored task row.
    const record = ensureNotificationRecord({
      kind: NOTIFICATION_KIND.SAM_ANALYSIS,
      notifyTo: NOTIFY_TO,
      subject: buildSubject(task, { threadSubject, reply }),
      sourceThreadId: task.thread_id,
      sourceMessageId: task.message_id,
      agentTaskId: task.id,
    });
    const result = await deliverNotification(record, { text, send });

    if (result.outcome === "sent") {
      markNotificationSent(task.id);
      return { sent: true };
    }
    markNotificationFailed(task.id, result.error);
    return { sent: false, error: result.error };
  } catch (err) {
    try {
      markNotificationFailed(taskId, err);
    } catch {
      // best-effort -- if even this fails, the error below is still logged.
    }
    console.error(`mail agent: notification for task #${taskId} failed unexpectedly: ${err.message || err}`);
    return { sent: false, error: String(err?.message || err) };
  }
}
