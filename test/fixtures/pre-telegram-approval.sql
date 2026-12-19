CREATE TABLE threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  counterpart_email TEXT NOT NULL,
  subject_normalized TEXT NOT NULL,
  subject_display TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, mailbox_address TEXT NOT NULL DEFAULT '');

CREATE INDEX threads_last_message_idx
  ON threads (last_message_at DESC);

CREATE TABLE messages (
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
, from_name TEXT, envelope_from TEXT, inbound_delivery_id TEXT CHECK (inbound_delivery_id IS NULL OR direction = 'inbound'), references_header TEXT);

CREATE INDEX messages_thread_idx
  ON messages (thread_id, created_at ASC);

CREATE UNIQUE INDEX messages_inbound_mailbox_message_id_idx
  ON messages (to_email, message_id)
  WHERE direction = 'inbound' AND message_id IS NOT NULL AND message_id != '';

CREATE TABLE attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX attachments_message_idx
  ON attachments (message_id);

CREATE TABLE sessions (
  token_sha256 TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE agent_tasks (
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
, notification_state TEXT NOT NULL DEFAULT 'pending' CHECK (notification_state IN ('pending','sent','failed')), notification_attempts INTEGER NOT NULL DEFAULT 0, notified_at TEXT, notification_error TEXT, notification_opening TEXT, notification_briefing TEXT);

CREATE UNIQUE INDEX agent_tasks_message_idx
  ON agent_tasks (message_id);

CREATE INDEX agent_tasks_thread_idx
  ON agent_tasks (thread_id);

CREATE INDEX agent_tasks_state_created_idx
  ON agent_tasks (state, created_at ASC);

CREATE TABLE agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_task_id INTEGER NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX agent_events_task_idx
  ON agent_events (agent_task_id, created_at ASC);

CREATE INDEX agent_tasks_notify_idx
  ON agent_tasks (notification_state, analyzed_at ASC);

CREATE TABLE sam_reply_suggestions (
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
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), telegram_eligible_at TEXT,
  CHECK (length(mailbox_address) BETWEEN 3 AND 320),
  CHECK (body_text IS NULL OR length(body_text) <= 5000),
  CHECK (
    (status = 'suggested' AND body_text IS NOT NULL AND length(trim(body_text)) > 0)
    OR (status IN ('pending','no_reply','failed') AND body_text IS NULL)
  ),
  CHECK (status <> 'failed' OR error_text IS NOT NULL),
  CHECK (status = 'pending' OR generation_attempts = 1)
);

CREATE INDEX sam_reply_suggestions_message_idx
  ON sam_reply_suggestions (message_id);

CREATE INDEX sam_reply_suggestions_thread_idx
  ON sam_reply_suggestions (thread_id);

CREATE INDEX sam_reply_suggestions_status_created_idx
  ON sam_reply_suggestions (status, created_at ASC);

CREATE UNIQUE INDEX threads_mailbox_counterpart_subject_idx
  ON threads (mailbox_address, counterpart_email, subject_normalized);

CREATE TABLE outbound_drafts (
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

CREATE INDEX outbound_drafts_thread_idx ON outbound_drafts (thread_id);

CREATE INDEX outbound_drafts_status_idx ON outbound_drafts (status);

CREATE TABLE outbound_draft_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER NOT NULL REFERENCES outbound_drafts(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX outbound_draft_attachments_draft_idx ON outbound_draft_attachments (draft_id);

CREATE UNIQUE INDEX messages_inbound_delivery_id_idx
  ON messages (inbound_delivery_id)
  WHERE inbound_delivery_id IS NOT NULL;

CREATE TABLE inbound_alerts (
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

CREATE TABLE operator_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('sam-analysis','inbound-dead-letter','operator-ack')),
  rfc_message_id TEXT NOT NULL UNIQUE CHECK (rfc_message_id GLOB '<sam-notify-*@studio.example.test>'),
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

CREATE UNIQUE INDEX operator_notifications_task_idx
  ON operator_notifications (agent_task_id) WHERE kind = 'sam-analysis' AND agent_task_id IS NOT NULL;

CREATE UNIQUE INDEX operator_notifications_alert_idx
  ON operator_notifications (inbound_alert_id) WHERE kind = 'inbound-dead-letter';

CREATE UNIQUE INDEX operator_notifications_ack_idx
  ON operator_notifications (operator_message_id) WHERE kind = 'operator-ack';

CREATE INDEX operator_notifications_thread_idx
  ON operator_notifications (source_thread_id);

CREATE TABLE operator_messages (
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

CREATE UNIQUE INDEX operator_messages_delivery_id_idx
  ON operator_messages (inbound_delivery_id) WHERE inbound_delivery_id IS NOT NULL;

CREATE UNIQUE INDEX operator_messages_mailbox_message_id_idx
  ON operator_messages (mailbox_address, mime_message_id) WHERE mime_message_id IS NOT NULL;

CREATE INDEX operator_messages_thread_idx
  ON operator_messages (source_thread_id, received_at);

CREATE INDEX operator_messages_ack_idx
  ON operator_messages (ack_state, received_at);

CREATE TABLE operator_message_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operator_message_id INTEGER NOT NULL REFERENCES operator_messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (size_bytes = length(content))
);

CREATE INDEX operator_message_attachments_message_idx
  ON operator_message_attachments (operator_message_id);

CREATE TABLE telegram_notifications (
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
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL, revision_request_id INTEGER REFERENCES sam_reply_revision_requests(id) ON DELETE SET NULL,
  CHECK (kind <> 'operator-ack' OR operator_message_id IS NOT NULL)
);

CREATE UNIQUE INDEX telegram_notifications_task_idx
  ON telegram_notifications (agent_task_id) WHERE kind = 'sam-analysis' AND agent_task_id IS NOT NULL;

CREATE UNIQUE INDEX telegram_notifications_ack_idx
  ON telegram_notifications (operator_message_id) WHERE kind = 'operator-ack';

CREATE INDEX telegram_notifications_state_idx
  ON telegram_notifications (status, created_at);

CREATE INDEX telegram_notifications_thread_idx
  ON telegram_notifications (source_thread_id);

CREATE TABLE telegram_notification_parts (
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

CREATE UNIQUE INDEX telegram_notification_parts_message_idx
  ON telegram_notification_parts (chat_id, telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

CREATE TABLE telegram_operator_messages (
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
, revision_id INTEGER REFERENCES sam_reply_revisions(id) ON DELETE SET NULL, revision_outcome TEXT);

CREATE UNIQUE INDEX telegram_operator_messages_native_idx
  ON telegram_operator_messages (chat_id, telegram_message_id)
  WHERE chat_id IS NOT NULL AND telegram_message_id IS NOT NULL;

CREATE INDEX telegram_operator_messages_thread_idx
  ON telegram_operator_messages (source_thread_id, received_at);

CREATE INDEX telegram_operator_messages_ack_idx
  ON telegram_operator_messages (ack_state, received_at);

CREATE TABLE sam_reply_revisions (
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

CREATE INDEX sam_reply_revisions_suggestion_idx
  ON sam_reply_revisions (suggestion_id, version DESC);

CREATE TABLE sam_reply_revision_requests (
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

CREATE INDEX sam_reply_revision_requests_state_idx
  ON sam_reply_revision_requests (status, created_at);

CREATE UNIQUE INDEX sam_reply_revision_requests_active_suggestion_idx
  ON sam_reply_revision_requests (suggestion_id)
  WHERE status IN ('pending','processing');

CREATE TRIGGER sam_reply_revisions_immutable
BEFORE UPDATE ON sam_reply_revisions
BEGIN
  SELECT RAISE(ABORT, 'sam reply revisions are immutable');
END;

CREATE TRIGGER sam_reply_revisions_linear_parent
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

CREATE INDEX telegram_notifications_revision_idx
  ON telegram_notifications (revision_id)
  WHERE kind = 'sam-analysis' AND revision_id IS NOT NULL;

CREATE UNIQUE INDEX telegram_notifications_revision_request_idx
  ON telegram_notifications (revision_request_id)
  WHERE kind = 'sam-analysis' AND revision_request_id IS NOT NULL;
