// In-process background processor, same setInterval(...).unref() pattern
// already used for session pruning in server.js. Deliberately not a separate
// service: this app is small, single-instance, and SQLite-backed, so a
// second process/queue would add operational surface for no real benefit.
import { isObserveMode, isAgentConfigured, isNotifyConfigured, isOwnAddress, AGENT_POLL_SECONDS, NEW_MESSAGE_EMAIL_ENABLED } from "./config.js";
import { isTelegramConfigured } from "../telegram/config.js";
import {
  claimNextPendingTask,
  loadTaskContext,
  markAnalyzed,
  markFailedAttempt,
  recoverStuckTasks,
  nextPendingNotificationTaskId,
} from "./tasks.js";
import { analyzeMessage } from "./analyze-message.js";
import { analyzeAndDecide } from "./combined-decision.js";
import { sendNotificationForTask } from "./notify.js";
import {
  generateReplySuggestion,
  loadConversationContext,
  processPendingReplySuggestion,
  recoverInterruptedReplySuggestions,
} from "./reply-suggestions.js";
import { deliverTelegramNotification, processTelegramNotificationForTask, sendTypingIndicator } from "../telegram/channel.js";
import { db } from "../db.js";
import { processPendingReplyRevision } from "./reply-revisions.js";
import { processPendingChatRequest } from "./sam-chat.js";

let running = false;
let rerun = false;
// Only a started processor (startAgentRunner, i.e. the real server) can be
// woken early; importing this module never starts background work.
let started = false;
let warnedNotConfigured = false;

/**
 * Delivers freshly scheduled Telegram messages right away instead of leaving
 * them for the channel's one-minute retry sweep. Delivery claims are atomic,
 * so racing the sweep is harmless; failures stay queued for it.
 */
async function deliverNow(notificationIds = []) {
  for (const id of notificationIds) {
    try {
      await deliverTelegramNotification(id);
    } catch (error) {
      console.error(`mail agent: Telegram delivery of #${id} failed: ${error?.message || error}`);
    }
  }
}

function revisionCompletionIds(requestId) {
  if (!requestId) return [];
  return db.prepare(
    `SELECT id FROM telegram_notifications WHERE revision_request_id = ? AND kind = 'sam-analysis' AND status = 'pending'`,
  ).all(requestId).map((row) => row.id);
}

// Small bounded batch per tick so a burst of inbound mail drains faster than
// one task per poll interval, without a single tick running unboundedly long.
const MAX_TASKS_PER_TICK = 5;

// A new message normally costs one model call: `decide` returns the
// assessment and the reply decision together (combined-decision.js). The
// two-call path (`analyze`, then `suggest`) remains for operator-authored mail
// (analysis only), as the reply fallback when the combined reply part is
// invalid, and when a caller injects analyze/suggest fakes, as most tests do
// to exercise the claim/store/retry machinery without calling OpenAI/SMTP.
export async function processTask(
  task,
  { analyze, suggest, decide, notify = sendNotificationForTask } = {},
) {
  const combined = decide || (!analyze && !suggest ? analyzeAndDecide : null);
  analyze ||= analyzeMessage;
  suggest ||= generateReplySuggestion;
  const start = Date.now();
  let analysisSucceeded = false;
  let decided = null;
  try {
    const { message, thread, priorMessages } = loadTaskContext(task);
    if (!message || !thread) {
      throw new Error("message or thread no longer exists");
    }
    // D-023: mail from one of the operator's own addresses is context, not
    // something to reply to. Stamped on the task so later config changes do
    // not reinterpret it.
    const operatorAuthored = isOwnAddress(message.from_email);
    let analysis;
    if (combined && !operatorAuthored) {
      const result = await combined({ message, thread, ...loadConversationContext(message, thread) });
      analysis = result.analysis;
      decided = result.decision;
      if (!analysis) {
        console.warn(`mail agent: task #${task.id} combined answer was incomplete (${result.assessmentError}); using the two-call path.`);
      } else if (!decided) {
        console.warn(`mail agent: task #${task.id} combined reply decision was invalid (${result.replyError}); using a separate reply call.`);
      }
    }
    if (!analysis) analysis = await analyze({ message, thread, priorMessages, operatorAuthored });
    markAnalyzed(task.id, { ...analysis, operator_authored: operatorAuthored });
    analysisSucceeded = true;
    console.log(
      `mail agent: task #${task.id} analyzed in ${Date.now() - start}ms (category=${analysis.category}${decided ? ", reply decided in the same call" : ""})`,
    );
  } catch (err) {
    markFailedAttempt(task.id, err);
    console.error(`mail agent: task #${task.id} failed after ${Date.now() - start}ms: ${err.message || err}`);
  }

  if (analysisSucceeded) {
    // Reply generation is secondary and owns its own terminal failure state.
    // It cannot roll back or re-run the analysis that was just persisted. A
    // decision from the combined call is stored without another model call.
    await processPendingReplySuggestion(task.id, { suggest: decided ? async () => decided : suggest });

    // Telegram has its own durable outbox/retry state. Its eligibility was
    // stamped with the terminal suggestion transition, so a crash here is
    // recovered by the Telegram sweep without re-running either model call.
    // A notification problem here must never affect the analysis just
    // stored, and must never trigger a re-run of the LLM -- notify() owns
    // its own retry bookkeeping (notification_state/attempts) independently
    // of the analysis's own state/attempts, and never throws.
    await Promise.all([processTelegramNotificationForTask(task.id), notify(task.id)]);
  }
}

async function tick() {
  if (running) return;
  if (!isAgentConfigured()) {
    if (!warnedNotConfigured) {
      console.warn(
        "mail agent: observe mode is on but OPENAI_API_KEY/MAIL_AGENT_MODEL are not fully configured -- tasks will stay pending until they are.",
      );
      warnedNotConfigured = true;
    }
    return;
  }
  running = true;
  try {
    // Phase 4A (D-023): the operator is waiting on these, so they go first.
    // An accepted edit is revised in the same pass, and every resulting
    // Telegram message is delivered at once.
    for (let i = 0; i < MAX_TASKS_PER_TICK; i++) {
      const result = await processPendingChatRequest(null, { typing: () => sendTypingIndicator() });
      await deliverNow(result.notificationIds);
      if (!result.processed) break;
      if (result.revisionRequestId) {
        const revised = await processPendingReplyRevision(result.revisionRequestId);
        if (revised.processed) await deliverNow(revisionCompletionIds(revised.requestId));
      }
    }

    for (let i = 0; i < MAX_TASKS_PER_TICK; i++) {
      const task = claimNextPendingTask();
      if (!task) break;
      await processTask(task);
    }

    // Covers a process that died after committing analysis + its pending
    // suggestion row but before starting the model call. The same atomic
    // claim used inline above keeps this scan concurrency-safe.
    for (let i = 0; i < MAX_TASKS_PER_TICK; i++) {
      const result = await processPendingReplySuggestion();
      if (!result.processed) break;
      await Promise.all([
        processTelegramNotificationForTask(result.taskId),
        sendNotificationForTask(result.taskId),
      ]);
    }

    // Telegram revision requests are a separate durable queue. The webhook
    // only persists them; this bounded loop performs model work later. Retry
    // eligibility is time-gated in the atomic claim, so failures cannot make
    // this tick spin through the full retry budget.
    for (let i = 0; i < MAX_TASKS_PER_TICK; i++) {
      const result = await processPendingReplyRevision();
      if (!result.processed) break;
      await deliverNow(revisionCompletionIds(result.requestId));
    }

    // Retries a notification that failed earlier (or one skipped because
    // notifications were off when its task was analyzed). Separate from the
    // analysis loop above and never touches it -- a notification retry can
    // never cause the LLM to run again.
    if (isNotifyConfigured()) {
      for (let i = 0; i < MAX_TASKS_PER_TICK; i++) {
        const taskId = nextPendingNotificationTaskId();
        if (!taskId) break;
        await sendNotificationForTask(taskId);
      }
    }
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      setImmediate(runTick);
    }
  }
}

function runTick() {
  tick().catch((error) => console.error(`mail agent: processing pass failed: ${error?.message || error}`));
}

/**
 * Wakes the processor now instead of at its next poll (a new Telegram chat
 * request or Revise reply is waiting). If a pass is already running, one more
 * pass follows it.
 */
export function kickAgentRunner() {
  if (!started || !isObserveMode() || !isAgentConfigured()) return;
  if (running) {
    rerun = true;
    return;
  }
  setImmediate(runTick);
}

export function startAgentRunner() {
  recoverStuckTasks();
  recoverInterruptedReplySuggestions();

  if (!isObserveMode()) {
    console.log("mail agent: mode is off -- background processor not started.");
    return;
  }
  if (!isAgentConfigured()) {
    console.warn(
      "mail agent: mode is observe but OPENAI_API_KEY/MAIL_AGENT_MODEL are missing -- processor will start idle.",
    );
  }
  console.log(`mail agent: observe mode active, polling every ${AGENT_POLL_SECONDS}s.`);
  // Deliberately never logs the configured address itself.
  console.log(`mail agent: operator notifications ${isNotifyConfigured() ? "enabled" : "disabled"}.`);
  if (!NEW_MESSAGE_EMAIL_ENABLED) {
    console.log("mail agent: routine new-message operator email is off; Telegram is the routine operator channel.");
    if (!isTelegramConfigured()) {
      console.warn("mail agent: routine new-message email is off but Telegram is not configured -- routine operator notifications will not be delivered.");
    }
  }
  started = true;
  setInterval(runTick, AGENT_POLL_SECONDS * 1000).unref();
}
