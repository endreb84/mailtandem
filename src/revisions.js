// Shared immutable proposal persistence. This module knows nothing about
// providers, Telegram transport, outbound drafts, approval, or SMTP.
import { createHash } from "node:crypto";
import { db } from "./db.js";

export const MAX_REVISION_INSTRUCTION_CHARS = 2000;
export const MAX_REVISION_BODY_CHARS = 5000;

export function proposalContentHash(bodyText) {
  return createHash("sha256").update(String(bodyText), "utf8").digest("hex");
}

export function getLatestRevision(suggestionId) {
  return db.prepare(
    `SELECT * FROM sam_reply_revisions WHERE suggestion_id = ? ORDER BY version DESC LIMIT 1`,
  ).get(suggestionId) || null;
}

export function listRevisions(suggestionId) {
  return db.prepare(
    `SELECT id, version, parent_revision_id, source_type, body_text, content_hash, created_at
     FROM sam_reply_revisions WHERE suggestion_id = ? ORDER BY version ASC`,
  ).all(suggestionId);
}

/** Idempotently snapshots a successful Phase 3A proposal as immutable v1. */
export function ensureInitialRevision(suggestionId) {
  const suggestion = db.prepare(
    `SELECT * FROM sam_reply_suggestions WHERE id = ? AND status = 'suggested'`,
  ).get(suggestionId);
  if (!suggestion) return null;
  db.prepare(
    `INSERT INTO sam_reply_revisions
       (suggestion_id, version, parent_revision_id, source_type, body_text, content_hash,
        provider, model, prompt_version)
     VALUES (?, 1, NULL, 'initial', ?, ?, ?, ?, ?)
     ON CONFLICT(suggestion_id, version) DO NOTHING`,
  ).run(
    suggestion.id,
    suggestion.body_text,
    proposalContentHash(suggestion.body_text),
    suggestion.provider,
    suggestion.model,
    suggestion.prompt_version,
  );
  const revision = db.prepare(
    `SELECT * FROM sam_reply_revisions WHERE suggestion_id = ? AND version = 1`,
  ).get(suggestion.id);
  if (!revision || revision.body_text !== suggestion.body_text
      || revision.content_hash !== proposalContentHash(suggestion.body_text)) {
    throw new Error("initial proposal revision does not match the persisted suggestion");
  }
  return revision;
}
