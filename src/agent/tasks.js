import { db } from "../db.js";
import { isObserveMode, AGENT_MAX_ATTEMPTS, NOTIFY_MAX_ATTEMPTS } from "./config.js";
import { sanitizeError } from "../sanitize-error.js";
import { normalizeSamTypography } from "../typography.js";

function recordEvent(agentTaskId, eventType, eventData) {
  db.prepare(
    `INSERT INTO agent_events (agent_task_id, event_type, event_data) VALUES (?, ?, ?)`,
  ).run(agentTaskId, eventType, eventData ? JSON.stringify(eventData) : null);
}

/**
 * Queues one agent task for a message, if the agent is turned on. Called
 * right after a NEW inbound message commits (see POST /inbound) -- never for
 * historical mail, and never when mode is "off". The message_id unique index
 * on agent_tasks makes a second call for the same message a safe no-op.
 */
export function queueAgentTask(messageId, threadId) {
  if (!isObserveMode()) return null;

  const existing = db.prepare(`SELECT id FROM agent_tasks WHERE message_id = ?`).get(messageId);
  if (existing) return existing.id;

  const { lastInsertRowid } = db
    .prepare(`INSERT INTO agent_tasks (message_id, thread_id, state) VALUES (?, ?, 'pending')`)
    .run(messageId, threadId);
  recordEvent(lastInsertRowid, "queued", { mode: "observe" });
  return lastInsertRowid;
}

/**
 * Manual variant for testing an existing (possibly historical) message on
 * demand, independent of the automatic inbound hook. Still gated on observe
 * mode, and still a no-op if a task already exists for this message.
 */
export function enqueueExistingMessage(messageId) {
  if (!isObserveMode()) return { queued: false, reason: "agent is not in observe mode" };

  const message = db.prepare(`SELECT id, thread_id FROM messages WHERE id = ?`).get(messageId);
  if (!message) return { queued: false, reason: "message not found" };

  const existing = db.prepare(`SELECT id, state FROM agent_tasks WHERE message_id = ?`).get(messageId);
  if (existing) return { queued: false, reason: `task already exists (state: ${existing.state})`, taskId: existing.id };

  const taskId = queueAgentTask(message.id, message.thread_id);
  return { queued: true, taskId };
}

/** Atomically claims the oldest pending task, if any. Returns the claimed row or null. */
export function claimNextPendingTask() {
  return db
    .prepare(
      `UPDATE agent_tasks
       SET state = 'processing', updated_at = datetime('now')
       WHERE id = (
         SELECT id FROM agent_tasks WHERE state = 'pending' ORDER BY created_at ASC LIMIT 1
       )
       RETURNING *`,
    )
    .get();
}

/** Loads the message, its parent thread, and any earlier messages in the same thread. */
export function loadTaskContext(task) {
  const message = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(task.message_id);
  const thread = db.prepare(`SELECT * FROM threads WHERE id = ?`).get(task.thread_id);
  const priorMessages = db
    .prepare(
      `SELECT id, direction, from_email, to_email, subject, body_text, created_at FROM messages
       WHERE thread_id = ?
         AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at ASC, id ASC`,
    )
    .all(
      task.thread_id,
      message?.created_at || task.created_at,
      message?.created_at || task.created_at,
      message?.id || task.message_id,
    );
  return { message, thread, priorMessages };
}

export function markAnalyzed(taskId, rawAnalysis) {
  // Sam-authored prose is typography-normalized before it is stored and shown
  // (Telegram, email, inbox). Extracted identity fields are left as they are.
  const analysis = { ...rawAnalysis };
  for (const field of ["sender_description", "intent_summary", "message_summary", "relevance_reason", "notification_opening", "notification_briefing"]) {
    analysis[field] = normalizeSamTypography(analysis[field]);
  }
  const store = db.transaction(() => {
    const result = db.prepare(
      `UPDATE agent_tasks SET
         state = 'analyzed',
         category = ?,
         urgency = ?,
         relevance_score = ?,
         response_recommended = NULL,
         sender_name = ?,
         sender_organization = ?,
         sender_description = ?,
         intent_summary = ?,
         message_summary = ?,
         relevance_reason = ?,
         proposed_reply = NULL,
         notification_opening = ?,
         notification_briefing = ?,
         model = ?,
         prompt_version = ?,
         operator_authored = ?,
         error_text = NULL,
         analyzed_at = datetime('now'),
         updated_at = datetime('now')
       WHERE id = ?`,
    ).run(
      analysis.category,
      analysis.urgency,
      analysis.relevance_score,
      analysis.sender_name,
      analysis.sender_organization,
      analysis.sender_description,
      analysis.intent_summary,
      analysis.message_summary,
      analysis.relevance_reason,
      analysis.notification_opening ?? null,
      analysis.notification_briefing ?? null,
      analysis.model,
      analysis.prompt_version,
      analysis.operator_authored ? 1 : 0,
      taskId,
    );
    if (result.changes !== 1) throw new Error("agent task no longer exists");

    // The SELECT resolves every relationship from authoritative stored rows;
    // no mailbox/message/thread values come from the model or browser. The
    // UNIQUE(agent_task_id) boundary makes a repeated call idempotent.
    db.prepare(
      `INSERT OR IGNORE INTO sam_reply_suggestions
         (agent_task_id, message_id, thread_id, mailbox_address, status)
       SELECT t.id, m.id, th.id, th.mailbox_address, 'pending'
       FROM agent_tasks t
       JOIN messages m ON m.id = t.message_id
       JOIN threads th ON th.id = t.thread_id AND th.id = m.thread_id
       WHERE t.id = ? AND m.direction = 'inbound' AND m.to_email = th.mailbox_address`,
    ).run(taskId);

    const suggestion = db.prepare(
      `SELECT id FROM sam_reply_suggestions WHERE agent_task_id = ?`,
    ).get(taskId);
    if (!suggestion) throw new Error("could not create reply suggestion relationship");

    recordEvent(taskId, "analyzed", {
      category: analysis.category,
      urgency: analysis.urgency,
      relevance_score: analysis.relevance_score,
      model: analysis.model,
    });
  });
  store();
}

/** Marks a task failed for this attempt; re-queues it (as pending) unless the retry cap is hit. */
export function markFailedAttempt(taskId, error) {
  const row = db.prepare(`SELECT attempts FROM agent_tasks WHERE id = ?`).get(taskId);
  const attempts = (row?.attempts || 0) + 1;
  const safeError = sanitizeError(error);
  const willRetry = attempts < AGENT_MAX_ATTEMPTS;

  db.prepare(
    `UPDATE agent_tasks SET
       state = ?,
       attempts = ?,
       error_text = ?,
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(willRetry ? "pending" : "failed", attempts, safeError, taskId);

  recordEvent(taskId, willRetry ? "attempt_failed" : "failed_final", { attempts, error: safeError });
}

export function getAnalysisForMessage(messageId) {
  return db.prepare(`SELECT * FROM agent_tasks WHERE message_id = ?`).get(messageId);
}

export function getTaskById(taskId) {
  return db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(taskId);
}

export function markNotificationSent(taskId) {
  db.prepare(
    `UPDATE agent_tasks SET
       notification_state = 'sent',
       notified_at = datetime('now'),
       notification_error = NULL,
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(taskId);
  recordEvent(taskId, "notification_sent", {});
}

/** Same retry-cap shape as markFailedAttempt(), but entirely independent of it -- a notification failure never touches the analysis or its own attempts counter. */
export function markNotificationFailed(taskId, error) {
  const row = db.prepare(`SELECT notification_attempts FROM agent_tasks WHERE id = ?`).get(taskId);
  const attempts = (row?.notification_attempts || 0) + 1;
  const safeError = sanitizeError(error);
  const willRetry = attempts < NOTIFY_MAX_ATTEMPTS;

  db.prepare(
    `UPDATE agent_tasks SET
       notification_state = ?,
       notification_attempts = ?,
       notification_error = ?,
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(willRetry ? "pending" : "failed", attempts, safeError, taskId);

  recordEvent(taskId, "notification_failed", { attempts, error: safeError, willRetry });
}

/**
 * Oldest analyzed task still waiting on a notification, if any -- covers both
 * a task fresh off analysis (see runner.js's inline call) that never got
 * this far because notifications were off at the time, and one that's being
 * retried after a previous send failure. Capped by NOTIFY_MAX_ATTEMPTS so a
 * permanently-failing address can't be retried forever.
 */
export function nextPendingNotificationTaskId() {
  const row = db
    .prepare(
      `SELECT id FROM agent_tasks
       WHERE state = 'analyzed' AND notification_state = 'pending' AND notification_attempts < ?
         AND notification_suppressed_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM sam_reply_suggestions s
           WHERE s.agent_task_id = agent_tasks.id AND s.status = 'pending'
         )
       ORDER BY analyzed_at ASC LIMIT 1`,
    )
    .get(NOTIFY_MAX_ATTEMPTS);
  return row?.id ?? null;
}

/**
 * A task left in "processing" only ever means the process died mid-analysis
 * (this app is the sole writer to this table, and never runs more than one
 * instance) -- on a fresh boot nothing can genuinely still be in flight, so
 * it's safe to put these back in the pending queue. Called once at startup.
 */
export function recoverStuckTasks() {
  const { changes } = db
    .prepare(`UPDATE agent_tasks SET state = 'pending', updated_at = datetime('now') WHERE state = 'processing'`)
    .run();
  if (changes > 0) {
    console.log(`mail agent: recovered ${changes} task(s) stuck in "processing" from a previous run.`);
  }
}
