import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const DB_PATH = process.env.DB_PATH || "./data/mailtandem.sqlite3";

mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  counterpart_email TEXT NOT NULL,
  subject_normalized TEXT NOT NULL,
  subject_display TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The original global threads_counterpart_subject_idx (counterpart + subject
-- only) is deliberately NOT created here any more. Thread identity is mailbox
-- + counterpart + subject (threads_mailbox_counterpart_subject_idx, created
-- further down, where the old index is also dropped). Re-creating the global
-- index on every start fails -- and stops the service from booting -- as soon
-- as two mailboxes each hold a thread with the same counterpart and subject,
-- e.g. one email sent to both info@ and sam@.

CREATE INDEX IF NOT EXISTS threads_last_message_idx
  ON threads (last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id),
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  from_email TEXT NOT NULL,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  message_id TEXT,
  in_reply_to TEXT,
  provider_reference TEXT,
  send_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS messages_thread_idx
  ON messages (thread_id, created_at ASC);

-- Inbound Message-ID dedup, scoped to the receiving managed mailbox. A retry
-- or re-send of an email to the same mailbox must not create a second
-- messages row (and a second agent task), but one email addressed to both
-- info@ and sam@ is two legitimate inbound messages, one per mailbox.
-- Partial + scoped to inbound only, so an outbound message_id (Brevo's own,
-- unrelated namespace) can never collide, and messages with no Message-ID at
-- all (message_id NULL or '') are simply not covered by this index -- those
-- rely on inbound_delivery_id (Phase 2C, below).
--
-- This replaces messages_inbound_message_id_idx, which was unique on
-- message_id alone (global across mailboxes). Metadata-only swap, no row is
-- touched: anything valid under the global index is valid under this one, so
-- creating it cannot fail on existing data, and the old index is dropped only
-- after this one exists. The global index must not be re-created here on a
-- later start: once an email legitimately exists in both mailboxes, that
-- CREATE UNIQUE INDEX would fail and stop the service from booting.
CREATE UNIQUE INDEX IF NOT EXISTS messages_inbound_mailbox_message_id_idx
  ON messages (to_email, message_id)
  WHERE direction = 'inbound' AND message_id IS NOT NULL AND message_id != '';

DROP INDEX IF EXISTS messages_inbound_message_id_idx;

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS attachments_message_idx
  ON attachments (message_id);

CREATE TABLE IF NOT EXISTS sessions (
  token_sha256 TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Phase 1 AI agent: one row per inbound message the agent has been asked to
-- look at. Additive only -- does not touch threads/messages. state machine:
-- pending -> processing -> analyzed | failed (or ignored, set manually /
-- by future logic, never automatically skipped today).
CREATE TABLE IF NOT EXISTS agent_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id),
  thread_id INTEGER NOT NULL REFERENCES threads(id),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','processing','analyzed','failed','ignored')),
  category TEXT,
  urgency TEXT CHECK (urgency IS NULL OR urgency IN ('low','normal','high')),
  relevance_score INTEGER,
  response_recommended INTEGER,
  sender_name TEXT,
  sender_organization TEXT,
  sender_description TEXT,
  intent_summary TEXT,
  message_summary TEXT,
  relevance_reason TEXT,
  proposed_reply TEXT,
  model TEXT,
  prompt_version TEXT,
  error_text TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  analyzed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One agent task per message: a duplicate inbound delivery (see the dedup
-- index above) must never be able to queue a second task for the same
-- message, and a message should never be analyzed twice by the background
-- poller racing itself.
CREATE UNIQUE INDEX IF NOT EXISTS agent_tasks_message_idx
  ON agent_tasks (message_id);

CREATE INDEX IF NOT EXISTS agent_tasks_thread_idx
  ON agent_tasks (thread_id);

-- Polling query is "give me pending work, oldest first" -- state alone isn't
-- selective enough once thousands of analyzed rows pile up, so the poll scan
-- needs state in the index, not just a filter after the fact.
CREATE INDEX IF NOT EXISTS agent_tasks_state_created_idx
  ON agent_tasks (state, created_at ASC);

-- Permanent audit trail for this task's lifecycle. Phase 1 only ever writes
-- analysis-related events; approval/revision/send events are Phase 2, but the
-- table shape is meant to hold those too without a redesign.
CREATE TABLE IF NOT EXISTS agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_task_id INTEGER NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS agent_events_task_idx
  ON agent_events (agent_task_id, created_at ASC);
`);

// Phase 1.5: operator notifications. SQLite's ALTER TABLE ADD COLUMN has no
// IF NOT EXISTS form, so existence is checked in JS first -- same idempotent
// intent as the CREATE TABLE/INDEX IF NOT EXISTS statements above, just
// spelled differently because ALTER doesn't support the guard directly.
function ensureColumn(table, column, ddl) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

ensureColumn("sessions", "credential_scope", "credential_scope TEXT");

function replaceFixedConstraint(table, oldConstraint, newConstraint) {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
  if (!oldConstraint.test(definition)) return;
  const replacement = table + "_release";
  const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(table);
  // Preserve row identities, foreign keys, dependent schema objects and the
  // sequence high-water mark, including IDs for deleted rows.
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table)?.seq ?? 0;
      db.exec(definition.replace(oldConstraint, newConstraint)
        .replace(/^CREATE TABLE\s+(?:"[^"]+"|\S+)/i, `CREATE TABLE ${replacement}`));
      db.exec(`INSERT INTO ${replacement} SELECT * FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE ${replacement} RENAME TO ${table}`);
      for (const { sql } of objects) db.exec(sql);
      if (sequence) {
        const updated = db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?").run(sequence, table);
        if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, sequence);
      }
      const violations = db.pragma("foreign_key_check").filter((row) => row.table === table || row.parent === table);
      if (violations.length) throw new Error(`Could not migrate ${table}: foreign key check failed.`);
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}


ensureColumn(
  "agent_tasks",
  "notification_state",
  `notification_state TEXT NOT NULL DEFAULT 'pending' CHECK (notification_state IN ('pending','sent','failed'))`,
);
ensureColumn("agent_tasks", "notification_attempts", `notification_attempts INTEGER NOT NULL DEFAULT 0`);
ensureColumn("agent_tasks", "notified_at", `notified_at TEXT`);
ensureColumn("agent_tasks", "notification_error", `notification_error TEXT`);

// Communication-tone fields (distinct from the notification_state/attempts/
// notified_at/error columns above, which track DELIVERY, not content): the
// model's own warm, first-person opening line and short briefing, generated
// once alongside the rest of the analysis and reused verbatim on every
// notification (re)attempt -- never regenerated on a delivery retry.
ensureColumn("agent_tasks", "notification_opening", `notification_opening TEXT`);
ensureColumn("agent_tasks", "notification_briefing", `notification_briefing TEXT`);

// Notification retry scan is "analyzed tasks still waiting on a notification,
// oldest first" -- needs both columns in the index, same reasoning as
// agent_tasks_state_created_idx above.
db.exec(`
CREATE INDEX IF NOT EXISTS agent_tasks_notify_idx
  ON agent_tasks (notification_state, analyzed_at ASC);
`);

// Phase 3A: Sam's reply decision is AI work product, not an outbound draft.
// It therefore has its own lifecycle and table, separate from both the
// analysis columns above and the immutable/approval-gated outbound_drafts
// table below. A row is created only when a new task's analysis succeeds;
// historical analyzed tasks are deliberately not backfilled (and therefore
// cause no model traffic at migration time).
//
// pending is the short-lived durable hand-off between stored analysis and
// reply generation. generation_attempts is claimed atomically from 0 -> 1,
// which prevents concurrent/repeated runners from calling the model twice.
// A process interrupted after that claim is marked failed on the next boot,
// never retried invisibly. The three terminal product outcomes are
// suggested, no_reply, and failed.
db.exec(`
CREATE TABLE IF NOT EXISTS sam_reply_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_task_id INTEGER NOT NULL UNIQUE REFERENCES agent_tasks(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  mailbox_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','suggested','no_reply','failed')),
  body_text TEXT,
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  generation_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (generation_attempts IN (0, 1)),
  error_text TEXT,
  generation_started_at TEXT,
  generated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (length(mailbox_address) BETWEEN 3 AND 320),
  CHECK (body_text IS NULL OR length(body_text) <= 5000),
  CHECK (
    (status = 'suggested' AND body_text IS NOT NULL AND length(trim(body_text)) > 0)
    OR (status IN ('pending','no_reply','failed') AND body_text IS NULL)
  ),
  CHECK (status <> 'failed' OR error_text IS NOT NULL),
  CHECK (status = 'pending' OR generation_attempts = 1)
);

CREATE INDEX IF NOT EXISTS sam_reply_suggestions_message_idx
  ON sam_reply_suggestions (message_id);
CREATE INDEX IF NOT EXISTS sam_reply_suggestions_thread_idx
  ON sam_reply_suggestions (thread_id);
CREATE INDEX IF NOT EXISTS sam_reply_suggestions_status_created_idx
  ON sam_reply_suggestions (status, created_at ASC);
`);

// Inbound normalization (mail rendering cleanup): the Worker now parses the
// MIME `From:` header for the human-readable sender instead of relying on
// the SMTP envelope sender -- see worker/inbound.js and inbound-mail.js.
// Both new columns are additive and inbound-only; existing consumers keep
// reading from_email/counterpart_email exactly as before.
//   from_name     -- MIME From display name (e.g. "Kevin Smith"), only ever
//                     set when the address next to it validated -- never
//                     trusted as a verified identity, display only.
//   envelope_from -- the SMTP envelope sender (MAIL FROM) preserved for
//                     diagnostics/abuse/bounce handling, kept separate from
//                     from_email now that from_email prefers the real MIME
//                     sender.
ensureColumn("messages", "from_name", `from_name TEXT`);
ensureColumn("messages", "envelope_from", `envelope_from TEXT`);

// Phase 2 (Sam/Info mailbox identities): give every thread a canonical owning
// mailbox address, and make thread identity mailbox_address + counterpart +
// subject instead of just counterpart + subject -- see threading.js's
// findOrCreateThread and src/managed-addresses.js for where this is enforced
// going forward for new threads. Added as a column with a DEFAULT (rather
// than baked into the CREATE TABLE above) for the same reason from_name/
// envelope_from were: the migration must work on existing rows without rebuilding the table.
ensureColumn("threads", "mailbox_address", `mailbox_address TEXT NOT NULL DEFAULT ''`);

/**
 * One-time (but safe-to-repeat) backfill: every thread created before this
 * column existed has mailbox_address = '' from the DEFAULT above. Determine
 * the real value from data that was always trustworthy -- the managed
 * recipient address (to_email) already stored on that thread's own inbound
 * messages -- rather than guessing. A thread with zero inbound messages (a
 * compose-only thread, started from this inbox rather than received) falls
 * back to its own first outbound message's from_email.
 *
 * Guarded by `WHERE mailbox_address = ''` so re-running this on every
 * process start (same idempotent style as the rest of this file) only ever
 * touches rows the first run hasn't already fixed -- a restart mid-backfill
 * can never repeat or corrupt already-migrated rows.
 *
 * A thread whose inbound messages target more than one managed address is a
 * data shape this codebase has never allowed a single thread to have (see
 * findOrCreateThread). If one is found, halt startup with the affected IDs.
 */
function backfillThreadMailboxAddress() {
  const unset = db.prepare(`SELECT id FROM threads WHERE mailbox_address = ''`).all();
  if (!unset.length) return;

  const inboundToEmails = db.prepare(
    `SELECT DISTINCT to_email FROM messages WHERE thread_id = ? AND direction = 'inbound'`,
  );
  const firstOutboundFrom = db.prepare(
    `SELECT from_email FROM messages WHERE thread_id = ? AND direction = 'outbound' ORDER BY created_at ASC LIMIT 1`,
  );
  const setMailbox = db.prepare(`UPDATE threads SET mailbox_address = ? WHERE id = ?`);

  const unresolved = [];
  const run = db.transaction(() => {
    for (const { id } of unset) {
      const tos = inboundToEmails.all(id).map((r) => r.to_email);
      let mailbox = null;
      if (tos.length === 1) {
        mailbox = tos[0];
      } else if (tos.length === 0) {
        mailbox = firstOutboundFrom.get(id)?.from_email || null;
      } else {
        unresolved.push(id); // more than one managed mailbox in one thread -- do not guess
        continue;
      }
      if (!mailbox) {
        unresolved.push(id);
        continue;
      }
      setMailbox.run(mailbox, id);
    }
  });
  run();

  if (unresolved.length) {
    throw new Error(
      `mailbox_address backfill: could not safely determine one managed mailbox for thread id(s) ${unresolved.join(", ")}`
        + " -- refusing to guess. Inspect these threads manually (their inbound messages' to_email values) before restarting.",
    );
  }
}
backfillThreadMailboxAddress();

// Old two-column uniqueness (counterpart + subject only) is superseded by
// mailbox_address + counterpart + subject -- two different mailboxes can now
// each have their own thread with the same counterpart/subject. This was a
// plain CREATE UNIQUE INDEX (not a table-level constraint), so dropping and
// replacing it is a metadata-only operation -- no table rebuild needed.
db.exec(`DROP INDEX IF EXISTS threads_counterpart_subject_idx;`);
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS threads_mailbox_counterpart_subject_idx
  ON threads (mailbox_address, counterpart_email, subject_normalized);
`);

// Phase 2: outbound identity selection + mandatory human approval for the
// manual reply/compose paths (see src/outbound.js). Kept separate from
// agent_tasks/agent_events on purpose -- those track Sam's own read-only
// analysis lifecycle, and this tracks operator-authored reply/compose
// content and its approval/send lifecycle, a genuinely different audit
// shape. One row per draft *attempt*: editing content after review creates
// a new draft row rather than mutating an existing one, so a draft's
// content_hash never changes after insert and a stale/old draft can never
// be resurrected into representing new content.
db.exec(`
CREATE TABLE IF NOT EXISTS outbound_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('reply','compose')),
  thread_id INTEGER REFERENCES threads(id),
  from_email TEXT NOT NULL,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  in_reply_to TEXT,
  content_hash TEXT NOT NULL,
  -- draft: awaiting review/approval. sending: approval claimed, SMTP attempt
  -- persisted, in flight or of unknown outcome (e.g. process died mid-call).
  -- sent/failed: terminal. A row can only ever leave 'draft' once -- see the
  -- atomic UPDATE ... WHERE status = 'draft' in approveAndSend() -- so a
  -- double-click, HTTP retry, or restart can never re-enter 'sending' for
  -- the same draft, and a 'sending' row is never auto-retried (delivery may
  -- already have happened; an operator must start a fresh draft instead).
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','sent','failed')),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  approved_by TEXT,
  approved_at TEXT,
  approved_content_hash TEXT,
  send_attempted_at TEXT,
  sent_at TEXT,
  message_id INTEGER REFERENCES messages(id),
  provider_message_id TEXT,
  send_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS outbound_drafts_thread_idx ON outbound_drafts (thread_id);
CREATE INDEX IF NOT EXISTS outbound_drafts_status_idx ON outbound_drafts (status);

-- Attachment bytes are captured here at draft-creation time (not re-uploaded
-- on approve) specifically so the content an operator approves can never
-- drift from the content that actually gets sent -- there is no code path
-- that lets approve-and-send accept different attachment bytes than what is
-- already stored against this draft_id.
CREATE TABLE IF NOT EXISTS outbound_draft_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER NOT NULL REFERENCES outbound_drafts(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS outbound_draft_attachments_draft_idx ON outbound_draft_attachments (draft_id);
`);

// Phase 2C: durable inbound delivery. The Worker now spools raw mail to R2
// and a Queue consumer delivers it to POST /inbound at-least-once, retrying
// whenever the app's answer was not received -- including after the app had
// already committed the message. Every SMTP delivery carries a
// Worker-generated delivery id (crypto.randomUUID()) that stays the same
// across those retries, so it is the primary inbound dedup key (see
// src/inbound-mail.js). message_id keeps the original MIME Message-ID,
// untouched, as the secondary/legacy check.
//   Nullable: historical rows, outbound rows, and payloads from a pre-2C
//   Worker have none. The CHECK keeps it inbound-only. Unique only when
//   present (partial index), so any number of NULLs coexist.
// Additive only (ADD COLUMN + CREATE INDEX IF NOT EXISTS), no backfill -- a
// normal service restart applies it, same as the migrations above.
ensureColumn(
  "messages",
  "inbound_delivery_id",
  `inbound_delivery_id TEXT CHECK (inbound_delivery_id IS NULL OR direction = 'inbound')`,
);
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS messages_inbound_delivery_id_idx
  ON messages (inbound_delivery_id)
  WHERE inbound_delivery_id IS NOT NULL;
`);

// Phase 2C closeout: operator alerts for inbound mail the Worker could not
// deliver and moved to R2 dead/ (see src/inbound-alerts.js and
// worker/dead-letter-alert.js). One row per dead-letter incident, keyed by
// (alert_type, delivery_id): the Worker's alert POST is at-least-once, and
// this unique key is what keeps a repeat from notifying the operator twice.
// Deliberately its own table -- not agent_tasks/agent_events (Sam's analysis
// lifecycle, keyed to a stored message, which a dead letter never became) and
// not outbound_drafts. No foreign keys: the message it describes is not in
// this database.
//   notification_state: pending -> sending -> sent. 'sending' is an atomic
//   claim (a stale one is reclaimable, see SENDING_STALE_MS); a failed send
//   goes back to 'pending' and is retried when the Worker re-posts the alert.
// Additive only (CREATE TABLE IF NOT EXISTS), applied on restart like the
// migrations above.
db.exec(`
CREATE TABLE IF NOT EXISTS inbound_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('inbound-dead-letter')),
  delivery_id TEXT NOT NULL,
  mailbox TEXT,
  received_at TEXT,
  dead_lettered_at TEXT,
  reason TEXT NOT NULL,
  dead_key TEXT NOT NULL,
  envelope_from TEXT,
  notification_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (notification_state IN ('pending','sending','sent')),
  notification_attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  notified_at TEXT,
  notification_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (alert_type, delivery_id)
);
`);

// Phase 3C.1: Sam operator identity & reply channel (see D-015,
// src/operator-notifications.js and src/operator-channel.js). Additive only --
// one nullable column and three new tables, no backfill, no existing row
// touched -- applied on restart like the migrations above.
//
// references_header keeps an inbound message's raw References header (capped)
// beside the existing message_id / in_reply_to columns. Nullable; historical
// rows and payloads from a pre-3C.1 Worker simply have none.
ensureColumn("messages", "references_header", `references_header TEXT`);

// operator_notifications: one row per logical internal notification Sam sends
// the operator, holding the application-generated RFC Message-ID it was (or
// will be) sent with. The id is written here BEFORE the email is handed to
// SMTP and reused unchanged on every retry, so the persisted id and the id in
// the operator's inbox are always the same one. An operator reply is
// correlated only through this table (In-Reply-To / References), never by
// subject.
//   Exactly one row per source, enforced by the partial unique indexes below:
//   per agent task (sam-analysis), per dead-letter alert (inbound-dead-letter),
//   per operator message (operator-ack).
//   Context links are ON DELETE SET NULL: deleting a conversation detaches its
//   notifications instead of failing or erasing correlation history.
//   sent_at is set on the first accepted send; only sent rows correlate.
//
// operator_messages: mail recognized on Sam's operator channel, kept entirely
// out of messages/threads/agent_tasks so it can never start the customer
// workflow. classification:
//   operator-linked    configured operator -> Sam, correlated to a sent notification
//   operator-unlinked  configured operator -> Sam, no correlation
//   notification-echo  one of our own notifications delivered back to a managed
//                      mailbox (e.g. an auto-forward); stored, never acted on
// Context links are copied from the correlated notification row at insert time
// -- server-side relationships, never anything from the payload or browser.
// Idempotent per Worker delivery id and per (mailbox, canonical Message-ID),
// mirroring the inbound message dedup above.
//   ack_state: pending -> sending -> sent | failed, or skipped / not-applicable.
//   'sending' is an atomic claim (stale after 10 minutes, see operator-channel.js).
db.exec(`
CREATE TABLE IF NOT EXISTS operator_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('sam-analysis','inbound-dead-letter','operator-ack')),
  rfc_message_id TEXT NOT NULL UNIQUE CHECK (rfc_message_id GLOB '<sam-notify-*@*>'),
  notify_to TEXT NOT NULL,
  subject TEXT NOT NULL,
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  agent_task_id INTEGER REFERENCES agent_tasks(id) ON DELETE SET NULL,
  inbound_alert_id INTEGER REFERENCES inbound_alerts(id),
  operator_message_id INTEGER REFERENCES operator_messages(id),
  parent_notification_id INTEGER REFERENCES operator_notifications(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_attempt_at TEXT,
  sent_at TEXT,
  send_error TEXT,
  CHECK (kind <> 'inbound-dead-letter' OR inbound_alert_id IS NOT NULL),
  CHECK (kind <> 'operator-ack' OR operator_message_id IS NOT NULL),
  CHECK (kind <> 'sam-analysis' OR inbound_alert_id IS NULL),
  CHECK (kind = 'operator-ack' OR (operator_message_id IS NULL AND parent_notification_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS operator_notifications_task_idx
  ON operator_notifications (agent_task_id) WHERE kind = 'sam-analysis' AND agent_task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS operator_notifications_alert_idx
  ON operator_notifications (inbound_alert_id) WHERE kind = 'inbound-dead-letter';
CREATE UNIQUE INDEX IF NOT EXISTS operator_notifications_ack_idx
  ON operator_notifications (operator_message_id) WHERE kind = 'operator-ack';
CREATE INDEX IF NOT EXISTS operator_notifications_thread_idx
  ON operator_notifications (source_thread_id);

CREATE TABLE IF NOT EXISTS operator_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  classification TEXT NOT NULL
    CHECK (classification IN ('operator-linked','operator-unlinked','notification-echo')),
  status TEXT NOT NULL CHECK (status IN ('received','ignored')),
  notification_id INTEGER REFERENCES operator_notifications(id),
  correlation_header TEXT CHECK (correlation_header IS NULL OR correlation_header IN ('in-reply-to','references','message-id')),
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  agent_task_id INTEGER REFERENCES agent_tasks(id) ON DELETE SET NULL,
  inbound_alert_id INTEGER REFERENCES inbound_alerts(id),
  inbound_delivery_id TEXT,
  mailbox_address TEXT NOT NULL,
  from_email TEXT NOT NULL,
  from_name TEXT,
  envelope_from TEXT,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  mime_message_id TEXT,
  in_reply_to TEXT,
  references_header TEXT,
  identity_evidence TEXT NOT NULL,
  ack_state TEXT NOT NULL
    CHECK (ack_state IN ('pending','sending','sent','failed','skipped','not-applicable')),
  ack_skip_reason TEXT,
  ack_attempts INTEGER NOT NULL DEFAULT 0,
  ack_last_attempt_at TEXT,
  ack_sent_at TEXT,
  ack_error TEXT,
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((classification = 'operator-unlinked') = (notification_id IS NULL)),
  CHECK ((classification = 'operator-unlinked') = (correlation_header IS NULL)),
  CHECK ((classification = 'notification-echo') = (status = 'ignored')),
  CHECK ((classification = 'notification-echo') = (ack_state = 'not-applicable'))
);

CREATE UNIQUE INDEX IF NOT EXISTS operator_messages_delivery_id_idx
  ON operator_messages (inbound_delivery_id) WHERE inbound_delivery_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS operator_messages_mailbox_message_id_idx
  ON operator_messages (mailbox_address, mime_message_id) WHERE mime_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS operator_messages_thread_idx
  ON operator_messages (source_thread_id, received_at);
CREATE INDEX IF NOT EXISTS operator_messages_ack_idx
  ON operator_messages (ack_state, received_at);

-- Exact bytes of an operator reply's attachments, same caps and shape as the
-- inbound attachments table. Stored and downloadable only; never read,
-- parsed or treated as instructions in Phase 3C.1.
CREATE TABLE IF NOT EXISTS operator_message_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operator_message_id INTEGER NOT NULL REFERENCES operator_messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (size_bytes = length(content))
);

CREATE INDEX IF NOT EXISTS operator_message_attachments_message_idx
  ON operator_message_attachments (operator_message_id);
`);

// Phase 3C.2A: Telegram is an additive operator-note channel. Eligibility is
// stamped only when a NEW suggestion reaches a terminal state; historical
// suggestions remain NULL and are never backfilled/notified at migration.
ensureColumn("sam_reply_suggestions", "telegram_eligible_at", `telegram_eligible_at TEXT`);

db.exec(`
CREATE TABLE IF NOT EXISTS telegram_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('sam-analysis','operator-ack')),
  chat_id TEXT NOT NULL,
  telegram_message_id TEXT,
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  agent_task_id INTEGER REFERENCES agent_tasks(id) ON DELETE SET NULL,
  suggestion_id INTEGER REFERENCES sam_reply_suggestions(id) ON DELETE SET NULL,
  operator_message_id INTEGER REFERENCES telegram_operator_messages(id),
  parent_notification_id INTEGER REFERENCES telegram_notifications(id),
  reply_to_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  rendered_text TEXT,
  rendered_sha256 TEXT,
  last_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (kind <> 'operator-ack' OR operator_message_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_task_idx
  ON telegram_notifications (agent_task_id) WHERE kind = 'sam-analysis' AND agent_task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_ack_idx
  ON telegram_notifications (operator_message_id) WHERE kind = 'operator-ack';
CREATE INDEX IF NOT EXISTS telegram_notifications_state_idx
  ON telegram_notifications (status, created_at);
CREATE INDEX IF NOT EXISTS telegram_notifications_thread_idx
  ON telegram_notifications (source_thread_id);

CREATE TABLE IF NOT EXISTS telegram_notification_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL REFERENCES telegram_notifications(id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL CHECK (part_index >= 0),
  chat_id TEXT NOT NULL,
  telegram_message_id TEXT,
  text TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (notification_id, part_index)
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notification_parts_message_idx
  ON telegram_notification_parts (chat_id, telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telegram_operator_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id TEXT NOT NULL UNIQUE,
  telegram_message_id TEXT,
  sender_user_id TEXT,
  chat_id TEXT,
  chat_type TEXT,
  reply_to_message_id TEXT,
  notification_id INTEGER REFERENCES telegram_notifications(id),
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  agent_task_id INTEGER REFERENCES agent_tasks(id) ON DELETE SET NULL,
  suggestion_id INTEGER REFERENCES sam_reply_suggestions(id) ON DELETE SET NULL,
  classification TEXT NOT NULL
    CHECK (classification IN ('linked','unlinked','unsupported','non-operator','start')),
  status TEXT NOT NULL CHECK (status IN ('received','ignored')),
  text TEXT,
  received_at TEXT NOT NULL,
  ack_state TEXT NOT NULL
    CHECK (ack_state IN ('pending','sending','sent','failed','not-applicable')),
  ack_attempts INTEGER NOT NULL DEFAULT 0,
  ack_last_attempt_at TEXT,
  ack_sent_at TEXT,
  ack_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_operator_messages_native_idx
  ON telegram_operator_messages (chat_id, telegram_message_id)
  WHERE chat_id IS NOT NULL AND telegram_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telegram_operator_messages_thread_idx
  ON telegram_operator_messages (source_thread_id, received_at);
CREATE INDEX IF NOT EXISTS telegram_operator_messages_ack_idx
  ON telegram_operator_messages (ack_state, received_at);
`);
ensureColumn("telegram_notifications", "reply_to_message_id", `reply_to_message_id TEXT`);

// Phase 3C.2B: immutable proposal revisions. The Phase 3A suggestion remains
// the analysis-time decision record; successful proposal text is snapshotted
// as revision v1 and every operator-directed change creates a new row. No
// historical suggestion is backfilled here (v1 is created lazily on first
// correlated use), so startup performs no model work and sends no Telegram
// notification for old data.
db.exec(`
CREATE TABLE IF NOT EXISTS sam_reply_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  suggestion_id INTEGER NOT NULL REFERENCES sam_reply_suggestions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  parent_revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('initial','operator_revision')),
  body_text TEXT NOT NULL CHECK (length(trim(body_text)) > 0 AND length(body_text) <= 5000),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  operator_message_id INTEGER REFERENCES telegram_operator_messages(id) ON DELETE RESTRICT,
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (suggestion_id, version),
  CHECK ((version = 1 AND parent_revision_id IS NULL AND source_type = 'initial')
      OR (version > 1 AND parent_revision_id IS NOT NULL AND source_type = 'operator_revision')),
  CHECK ((source_type = 'initial' AND operator_message_id IS NULL)
      OR (source_type = 'operator_revision' AND operator_message_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS sam_reply_revisions_suggestion_idx
  ON sam_reply_revisions (suggestion_id, version DESC);

CREATE TABLE IF NOT EXISTS sam_reply_revision_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_operator_message_id INTEGER NOT NULL UNIQUE
    REFERENCES telegram_operator_messages(id) ON DELETE CASCADE,
  suggestion_id INTEGER NOT NULL REFERENCES sam_reply_suggestions(id) ON DELETE CASCADE,
  parent_revision_id INTEGER NOT NULL REFERENCES sam_reply_revisions(id) ON DELETE CASCADE,
  instruction_text TEXT NOT NULL CHECK (length(trim(instruction_text)) > 0 AND length(instruction_text) <= 2000),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','succeeded','no_change','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 3),
  last_attempt_at TEXT,
  last_error TEXT,
  resulting_revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((status = 'succeeded' AND resulting_revision_id IS NOT NULL)
      OR (status <> 'succeeded' AND resulting_revision_id IS NULL))
);
CREATE INDEX IF NOT EXISTS sam_reply_revision_requests_state_idx
  ON sam_reply_revision_requests (status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS sam_reply_revision_requests_active_suggestion_idx
  ON sam_reply_revision_requests (suggestion_id)
  WHERE status IN ('pending','processing');

-- Proposal snapshots are append-only. Even code with direct database access
-- cannot silently turn a revision into different customer-visible content.
CREATE TRIGGER IF NOT EXISTS sam_reply_revisions_immutable
BEFORE UPDATE ON sam_reply_revisions
BEGIN
  SELECT RAISE(ABORT, 'sam reply revisions are immutable');
END;
CREATE TRIGGER IF NOT EXISTS sam_reply_revisions_linear_parent
BEFORE INSERT ON sam_reply_revisions
WHEN NEW.version > 1 AND NOT EXISTS (
  SELECT 1 FROM sam_reply_revisions parent
  WHERE parent.id = NEW.parent_revision_id
    AND parent.suggestion_id = NEW.suggestion_id
    AND parent.version = NEW.version - 1
)
BEGIN
  SELECT RAISE(ABORT, 'sam reply revision parent must be the preceding version');
END;
`);

// Add exact-revision correlation without rebuilding the deployed Telegram
// tables or changing their existing kind/status checks. A completion
// notification uses the existing durable `sam-analysis` transport kind with
// agent_task_id NULL; these explicit links distinguish it from the root.
ensureColumn("telegram_notifications", "revision_id", `revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL`);
ensureColumn("telegram_notifications", "revision_request_id", `revision_request_id INTEGER REFERENCES sam_reply_revision_requests(id) ON DELETE SET NULL`);
ensureColumn("telegram_operator_messages", "revision_id", `revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL`);
ensureColumn("telegram_operator_messages", "revision_outcome", `revision_outcome TEXT`);
db.exec(`
CREATE INDEX IF NOT EXISTS telegram_notifications_revision_idx
  ON telegram_notifications (revision_id)
  WHERE kind = 'sam-analysis' AND revision_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_revision_request_idx
  ON telegram_notifications (revision_request_id)
  WHERE kind = 'sam-analysis' AND revision_request_id IS NOT NULL;
`);

// Phase 3C.2C: exact-revision Telegram approval (D-018). Additive only: four
// new tables and nullable columns, no backfill, no existing row touched, so
// historical revisions, prior approvals and outbound audit rows are unchanged.
//
// telegram_revision_controls: one row per delivered proposal revision that
// carries inline Send / Revise / Cancel buttons. The public `token` is the only
// thing placed in Telegram callback_data (192 random bits, base64url); every
// authoritative value (revision, hash, recipient, mailbox, subject, reply
// headers) is a server-side snapshot here. Context links are ON DELETE SET
// NULL so conversation deletion detaches instead of erasing approval evidence;
// the snapshots themselves survive.
//   status: active -> cancelled | superseded | approved (terminal, one way)
//
// telegram_send_confirmations: the second step. Each Send tap creates one, with
// its own token and message; only the newest pending confirmation of an active
// control can be confirmed, and only before expires_at.
//
// telegram_callback_queries: every inline-button press, deduplicated by
// Telegram's update_id and callback_query.id, so a redelivered or repeated
// callback never repeats its effect.
//
// telegram_send_actions: the durable Telegram human approval. Exactly one per
// control, confirmation and callback, and at most one non-rejected action per
// suggestion. The webhook only inserts it; src/telegram-approval.js executes it
// through the existing outbound draft + approveAndSend() pipeline.
//   status: pending -> processing -> sent | failed | uncertain | rejected
db.exec(`
CREATE TABLE IF NOT EXISTS telegram_revision_controls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE CHECK (length(token) = 32),
  notification_id INTEGER REFERENCES telegram_notifications(id) ON DELETE SET NULL,
  chat_id TEXT NOT NULL,
  telegram_message_id TEXT,
  suggestion_id INTEGER REFERENCES sam_reply_suggestions(id) ON DELETE SET NULL,
  revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL,
  revision_version INTEGER NOT NULL CHECK (revision_version >= 1),
  revision_hash TEXT NOT NULL CHECK (length(revision_hash) = 64),
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  mailbox_address TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  in_reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','cancelled','superseded','approved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  cancelled_at TEXT,
  superseded_at TEXT,
  approved_at TEXT,
  markup_cleared_at TEXT,
  markup_clear_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_revision_controls_notification_idx
  ON telegram_revision_controls (notification_id) WHERE notification_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telegram_revision_controls_suggestion_idx
  ON telegram_revision_controls (suggestion_id, status);
CREATE INDEX IF NOT EXISTS telegram_revision_controls_thread_idx
  ON telegram_revision_controls (source_thread_id, status);

CREATE TABLE IF NOT EXISTS telegram_callback_queries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id TEXT NOT NULL UNIQUE,
  callback_query_id TEXT NOT NULL UNIQUE,
  sender_user_id TEXT,
  sender_is_bot INTEGER,
  chat_id TEXT,
  chat_type TEXT,
  telegram_message_id TEXT,
  data TEXT,
  is_operator INTEGER NOT NULL CHECK (is_operator IN (0, 1)),
  action TEXT CHECK (action IS NULL OR action IN ('send','revise','cancel','confirm','back')),
  control_id INTEGER REFERENCES telegram_revision_controls(id),
  confirmation_id INTEGER REFERENCES telegram_send_confirmations(id),
  outcome TEXT NOT NULL,
  answer_text TEXT,
  answer_state TEXT NOT NULL CHECK (answer_state IN ('pending','sent','failed','not-applicable')),
  answered_at TEXT,
  answer_error TEXT,
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS telegram_callback_queries_control_idx
  ON telegram_callback_queries (control_id);

CREATE TABLE IF NOT EXISTS telegram_send_confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE CHECK (length(token) = 32),
  control_id INTEGER NOT NULL REFERENCES telegram_revision_controls(id),
  requested_by_callback_id INTEGER NOT NULL UNIQUE REFERENCES telegram_callback_queries(id),
  notification_id INTEGER REFERENCES telegram_notifications(id) ON DELETE SET NULL,
  chat_id TEXT NOT NULL,
  telegram_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','confirmed','backed','stale')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  markup_cleared_at TEXT,
  markup_clear_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_send_confirmations_pending_idx
  ON telegram_send_confirmations (control_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS telegram_send_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  control_id INTEGER NOT NULL UNIQUE REFERENCES telegram_revision_controls(id),
  confirmation_id INTEGER NOT NULL UNIQUE REFERENCES telegram_send_confirmations(id),
  callback_query_id INTEGER NOT NULL UNIQUE REFERENCES telegram_callback_queries(id),
  approval_channel TEXT NOT NULL DEFAULT 'telegram' CHECK (approval_channel = 'telegram'),
  approved_by_user_id TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  suggestion_id INTEGER REFERENCES sam_reply_suggestions(id) ON DELETE SET NULL,
  revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL,
  revision_version INTEGER NOT NULL CHECK (revision_version >= 1),
  revision_hash TEXT NOT NULL CHECK (length(revision_hash) = 64),
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  mailbox_address TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  in_reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','sent','failed','uncertain','rejected')),
  reject_reason TEXT,
  draft_id INTEGER REFERENCES outbound_drafts(id) ON DELETE SET NULL,
  draft_created_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  completed_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (status <> 'rejected' OR reject_reason IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_send_actions_suggestion_idx
  ON telegram_send_actions (suggestion_id)
  WHERE suggestion_id IS NOT NULL AND status <> 'rejected';
CREATE INDEX IF NOT EXISTS telegram_send_actions_state_idx
  ON telegram_send_actions (status, created_at);
`);

// Telegram transport additions. `reply_markup` is the exact inline keyboard or
// ForceReply JSON a part is delivered with (proposal controls on the final
// part only). The explicit links distinguish the new system notifications,
// which reuse the deployed `sam-analysis` kind with agent_task_id NULL exactly
// like Phase 3C.2B completions, so no CHECK constraint needs a table rebuild.
ensureColumn("telegram_notification_parts", "reply_markup", `reply_markup TEXT`);
ensureColumn("telegram_notifications", "purpose", `purpose TEXT`);
ensureColumn("telegram_notifications", "callback_query_id", `callback_query_id INTEGER REFERENCES telegram_callback_queries(id)`);
ensureColumn("telegram_notifications", "send_action_id", `send_action_id INTEGER REFERENCES telegram_send_actions(id)`);
ensureColumn("telegram_notifications", "confirmation_id", `confirmation_id INTEGER REFERENCES telegram_send_confirmations(id)`);
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_callback_idx
  ON telegram_notifications (callback_query_id) WHERE callback_query_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_send_action_idx
  ON telegram_notifications (send_action_id, purpose) WHERE send_action_id IS NOT NULL;
`);

// Outbound audit additions. approval_channel records which authenticated human
// channel approved a draft (NULL on rows approved before this column existed).
// source_revision_id/hash bind a Telegram-created draft to the exact immutable
// proposal it was built from. Deliberately no foreign key: revisions cascade
// away with a deleted conversation, and an attempted send must keep this
// evidence (D-009).
ensureColumn(
  "outbound_drafts",
  "approval_channel",
  `approval_channel TEXT CHECK (approval_channel IS NULL OR approval_channel IN ('browser','telegram'))`,
);
ensureColumn("outbound_drafts", "source_revision_id", `source_revision_id INTEGER`);
ensureColumn(
  "outbound_drafts",
  "source_revision_hash",
  `source_revision_hash TEXT CHECK (source_revision_hash IS NULL OR length(source_revision_hash) = 64)`,
);

// Routine new-message operator email can be switched off
// (MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED=false) now that Telegram is the primary
// operator channel. A task whose routine email was suppressed is stamped here
// and leaves the email retry queue for good, so re-enabling email later never
// mails a backlog of old notifications.
ensureColumn("agent_tasks", "notification_suppressed_at", `notification_suppressed_at TEXT`);

// Phase 4A (D-023): Sam converses in Telegram. Additive only: one new table and
// nullable/defaulted columns, no backfill, no existing row rewritten.
//
// sam_chat_requests: one durable row per operator Telegram text that Sam should
// answer (everything except /start, unsupported content, reserved send-like
// commands and replies to a Revise prompt). The webhook only inserts it; the
// agent runner claims it, makes the model call and records what it did.
//   status: pending -> processing -> done | failed
// Context links are copied from the linked notification (server-side, never
// from the payload) and detach when a conversation is deleted.
db.exec(`
CREATE TABLE IF NOT EXISTS sam_chat_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_operator_message_id INTEGER NOT NULL UNIQUE
    REFERENCES telegram_operator_messages(id) ON DELETE CASCADE,
  linked INTEGER NOT NULL CHECK (linked IN (0, 1)),
  notification_id INTEGER REFERENCES telegram_notifications(id) ON DELETE SET NULL,
  source_thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  suggestion_id INTEGER REFERENCES sam_reply_suggestions(id) ON DELETE SET NULL,
  revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL,
  request_text TEXT NOT NULL CHECK (length(trim(request_text)) > 0 AND length(request_text) <= 4000),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','done','failed')),
  action TEXT,
  answer_text TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 3),
  last_attempt_at TEXT,
  last_error TEXT,
  model TEXT,
  prompt_version TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS sam_chat_requests_state_idx
  ON sam_chat_requests (status, created_at);
CREATE INDEX IF NOT EXISTS sam_chat_requests_thread_idx
  ON sam_chat_requests (source_thread_id, created_at);
`);

// A chat answer, shown email or requested draft is keyed by (request, purpose)
// so a retried request never schedules the same Telegram message twice.
// `silent` delivers with disable_notification (quiet no-reply and low-relevance
// notifications).
ensureColumn("telegram_notifications", "chat_request_id", `chat_request_id INTEGER REFERENCES sam_chat_requests(id) ON DELETE SET NULL`);
ensureColumn("telegram_notifications", "silent", `silent INTEGER NOT NULL DEFAULT 0 CHECK (silent IN (0, 1))`);
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS telegram_notifications_chat_request_idx
  ON telegram_notifications (chat_request_id, purpose) WHERE chat_request_id IS NOT NULL;
`);

// Draft on request: a no_reply/failed suggestion can become `suggested` when
// the operator asks from Telegram. The original decision stays on the row.
// The requesting Telegram message id is recorded without a foreign key, so the
// core suggestion table does not depend on the Telegram tables.
ensureColumn("sam_reply_suggestions", "original_status", `original_status TEXT`);
ensureColumn("sam_reply_suggestions", "original_error_text", `original_error_text TEXT`);
ensureColumn("sam_reply_suggestions", "requested_by_telegram_message_id", `requested_by_telegram_message_id INTEGER`);
ensureColumn("sam_reply_suggestions", "requested_at", `requested_at TEXT`);

// Mail from one of the operator's own addresses (MAIL_AGENT_OWN_ADDRESSES),
// stamped when the task is analyzed so a later config change does not
// reinterpret history.
ensureColumn("agent_tasks", "operator_authored", `operator_authored INTEGER NOT NULL DEFAULT 0 CHECK (operator_authored IN (0, 1))`);

// New emails from Sam (D-025). The operator can ask Sam in Telegram for a
// brand-new email to an address they typed there. It is always sent from
// the configured agent mailbox and only through the unchanged Send -> Confirm Send gate.
// Additive only: two new tables and nullable link columns, no backfill.
//
// sam_compose_proposals: one new email, fixed to one recipient and to Sam's
// mailbox. A different recipient is a different proposal. Since D-026 a
// proposal can instead be a follow-up in an existing conversation (kind
// 'follow_up'): fixed to that thread, its mailbox and counterpart, and the
// newest message when it was written (the anchor). Databases created before
// D-026 are rebuilt into this shape once, further down.
//
// sam_compose_revisions: its immutable, linear versions. Subject and body are
// both part of a version (either can be revised); content_hash covers both
// (see src/compose-proposals.js). The body includes Sam's fixed signature, so
// the hash is over exactly what would be sent.
const composeProposalsTable = (name) => `
CREATE TABLE ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_request_id INTEGER UNIQUE REFERENCES sam_chat_requests(id) ON DELETE SET NULL,
  mailbox_address TEXT NOT NULL CHECK (length(mailbox_address) BETWEEN 3 AND 320),
  recipient_email TEXT NOT NULL CHECK (length(recipient_email) BETWEEN 3 AND 320),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL DEFAULT 'new' CHECK (kind IN ('new','follow_up')),
  thread_id INTEGER REFERENCES threads(id) ON DELETE CASCADE,
  anchor_message_id INTEGER,
  in_reply_to TEXT CHECK (in_reply_to IS NULL OR length(in_reply_to) <= 998),
  CHECK ((kind = 'new'
          AND thread_id IS NULL AND anchor_message_id IS NULL AND in_reply_to IS NULL)
      OR (kind = 'follow_up' AND thread_id IS NOT NULL AND anchor_message_id IS NOT NULL))
);`;
db.exec(`
${composeProposalsTable("IF NOT EXISTS sam_compose_proposals")}

CREATE TABLE IF NOT EXISTS sam_compose_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  compose_id INTEGER NOT NULL REFERENCES sam_compose_proposals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  parent_revision_id INTEGER REFERENCES sam_compose_revisions(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('initial','operator_revision')),
  subject TEXT NOT NULL CHECK (length(trim(subject)) > 0 AND length(subject) <= 200
    AND instr(subject, char(10)) = 0 AND instr(subject, char(13)) = 0),
  body_text TEXT NOT NULL CHECK (length(trim(body_text)) > 0 AND length(body_text) <= 5000),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  chat_request_id INTEGER REFERENCES sam_chat_requests(id) ON DELETE SET NULL,
  instruction_text TEXT CHECK (instruction_text IS NULL OR length(instruction_text) <= 2000),
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (compose_id, version),
  CHECK ((version = 1 AND parent_revision_id IS NULL AND source_type = 'initial')
      OR (version > 1 AND parent_revision_id IS NOT NULL AND source_type = 'operator_revision'))
);
CREATE INDEX IF NOT EXISTS sam_compose_revisions_compose_idx
  ON sam_compose_revisions (compose_id, version DESC);

CREATE TRIGGER IF NOT EXISTS sam_compose_revisions_immutable
BEFORE UPDATE ON sam_compose_revisions
BEGIN
  SELECT RAISE(ABORT, 'sam compose revisions are immutable');
END;
CREATE TRIGGER IF NOT EXISTS sam_compose_revisions_linear_parent
BEFORE INSERT ON sam_compose_revisions
WHEN NEW.version > 1 AND NOT EXISTS (
  SELECT 1 FROM sam_compose_revisions parent
  WHERE parent.id = NEW.parent_revision_id
    AND parent.compose_id = NEW.compose_id
    AND parent.version = NEW.version - 1
)
BEGIN
  SELECT RAISE(ABORT, 'sam compose revision parent must be the preceding version');
END;
`);

// Links. A control and a send action carry either a reply suggestion or a new
// email, never both (enforced where they are created and validated, in
// src/telegram/controls.js). A chat request remembers the new email it was
// about when it arrived. outbound_drafts.source_compose_revision_id is audit
// evidence without a foreign key, like source_revision_id (D-009).
ensureColumn("sam_chat_requests", "compose_id", `compose_id INTEGER REFERENCES sam_compose_proposals(id) ON DELETE SET NULL`);
ensureColumn("telegram_notifications", "compose_id", `compose_id INTEGER REFERENCES sam_compose_proposals(id) ON DELETE SET NULL`);
ensureColumn("telegram_notifications", "compose_revision_id", `compose_revision_id INTEGER REFERENCES sam_compose_revisions(id) ON DELETE SET NULL`);
ensureColumn("telegram_revision_controls", "compose_id", `compose_id INTEGER REFERENCES sam_compose_proposals(id) ON DELETE SET NULL`);
ensureColumn("telegram_revision_controls", "compose_revision_id", `compose_revision_id INTEGER REFERENCES sam_compose_revisions(id) ON DELETE SET NULL`);
ensureColumn("telegram_send_actions", "compose_id", `compose_id INTEGER REFERENCES sam_compose_proposals(id) ON DELETE SET NULL`);
ensureColumn("telegram_send_actions", "compose_revision_id", `compose_revision_id INTEGER REFERENCES sam_compose_revisions(id) ON DELETE SET NULL`);
ensureColumn("outbound_drafts", "source_compose_revision_id", `source_compose_revision_id INTEGER`);
db.exec(`
CREATE INDEX IF NOT EXISTS telegram_revision_controls_compose_idx
  ON telegram_revision_controls (compose_id, status) WHERE compose_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_send_actions_compose_idx
  ON telegram_send_actions (compose_id)
  WHERE compose_id IS NOT NULL AND status <> 'rejected';
CREATE INDEX IF NOT EXISTS sam_chat_requests_compose_idx
  ON sam_chat_requests (compose_id, status) WHERE compose_id IS NOT NULL;
`);

// Follow-ups from Sam (D-026). A D-025 database has sam_compose_proposals with
// a fixed mailbox address as a column CHECK, which a
// follow-up from info@ cannot satisfy and SQLite cannot relax in place. This
// rebuilds that one table once, following SQLite's documented procedure:
// foreign keys off, new table, copy, drop, rename, foreign_key_check, commit.
// Every existing row becomes kind 'new' with its id, links and timestamps
// unchanged; the tables that reference it (versions, chat requests, Telegram
// notifications, controls and approvals) refer to it by name and keep
// working. Skipped once the table has the D-026 shape (a fresh database is
// created in it directly, above).
function rebuildComposeProposalsForFollowUps() {
  const columns = db.prepare(`PRAGMA table_info(sam_compose_proposals)`).all().map((c) => c.name);
  if (columns.includes("kind")) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const sequence = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'sam_compose_proposals'`).get()?.seq ?? 0;
      db.exec(`
        ${composeProposalsTable("sam_compose_proposals_d026")}
        INSERT INTO sam_compose_proposals_d026 (id, chat_request_id, mailbox_address, recipient_email, created_at, kind)
          SELECT id, chat_request_id, mailbox_address, recipient_email, created_at, 'new' FROM sam_compose_proposals;
        DROP TABLE sam_compose_proposals;
        ALTER TABLE sam_compose_proposals_d026 RENAME TO sam_compose_proposals;
      `);
      // Ids are never reused, even for a proposal deleted before the rebuild.
      db.prepare(`UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'sam_compose_proposals'`).run(sequence);
      // Only references into or out of the rebuilt table: those are what this
      // could break, and an unrelated old violation must not block startup.
      const violations = db.prepare(`PRAGMA foreign_key_check`).all()
        .filter((v) => v.table === "sam_compose_proposals" || v.parent === "sam_compose_proposals");
      if (violations.length) {
        throw new Error(`sam_compose_proposals rebuild left ${violations.length} foreign key violation(s); nothing was changed`);
      }
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
rebuildComposeProposalsForFollowUps();
db.exec(`
CREATE INDEX IF NOT EXISTS sam_compose_proposals_thread_idx
  ON sam_compose_proposals (thread_id) WHERE thread_id IS NOT NULL;
`);


// Generalized installations may use new mailbox domains. Existing notification
// IDs and proposal mailbox addresses are retained for correlation and audit.
replaceFixedConstraint("operator_notifications", /'<sam-notify-\*@[^'*]+>'/, "'<sam-notify-*@*>'");
replaceFixedConstraint("sam_compose_proposals", / AND mailbox_address = '[^']+'/, "");
ensureColumn("outbound_drafts", "from_display_name", "from_display_name TEXT");
ensureColumn("telegram_send_confirmations", "from_display_name", "from_display_name TEXT");
