// Conversation search for the inbox. Read-only: nothing here writes to the
// database, marks anything read, or touches drafts, Sam work product or the
// outbound path.
//
// Deliberately no FTS index and no schema change. The mailbox is small (low
// hundreds of messages), so a per-query scan is fast, needs no migration and
// no triggers that could drift from the messages table. Matching goes through
// one registered SQL function, mail_search_fold(), which makes search case-,
// accent- and entity-insensitive ("arvizturo" finds "Árvíztűrő", "&amp;"
// finds "&"). SQLite's own LIKE is case-insensitive for ASCII only.
//
// What is searched, per conversation: the subject, the counterpart address,
// every message subject and body (inbound and outbound), inbound sender
// display names, and attachment filenames. Managed-side addresses and our own
// outbound display names are left out on purpose: otherwise "info" or
// a common sender domain would match every conversation that has a reply.

import { db } from "./db.js";
import { decodeEntities, normalizeForDisplay } from "./text-normalize.js";

export const MAX_QUERY_CHARS = 200;
export const MAX_QUERY_TERMS = 10;
export const MIN_QUERY_CHARS = 2;
export const DEFAULT_RESULT_LIMIT = 100;
const SNIPPET_CONTEXT_CHARS = 70;

/** Lowercase, strip accents/diacritics and compatibility forms, collapse whitespace. */
function foldChars(text) {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** The single matching normalization, used for stored text and query terms alike. */
export function foldForSearch(text) {
  if (typeof text !== "string" || !text) return "";
  return foldChars(decodeEntities(text)).replace(/\s+/g, " ");
}

db.function("mail_search_fold", { deterministic: true }, (text) => foldForSearch(text));

export class SearchError extends Error {}

/**
 * Splits a raw query into folded terms. "Quoted text" is one phrase term;
 * everything else splits on whitespace. Every term must match somewhere in a
 * conversation (AND), not necessarily in the same message.
 */
export function parseSearchQuery(raw) {
  if (typeof raw !== "string") throw new SearchError("query is required");
  const trimmed = raw.trim();
  if (trimmed.length < MIN_QUERY_CHARS) throw new SearchError(`query must be at least ${MIN_QUERY_CHARS} characters`);
  if (trimmed.length > MAX_QUERY_CHARS) throw new SearchError(`query must be at most ${MAX_QUERY_CHARS} characters`);

  const terms = [];
  for (const match of trimmed.matchAll(/"([^"]*)"|(\S+)/g)) {
    const folded = foldForSearch(match[1] ?? match[2]).trim();
    if (folded && !terms.includes(folded)) terms.push(folded);
  }
  if (!terms.length) throw new SearchError("query is required");
  if (terms.length > MAX_QUERY_TERMS) throw new SearchError(`query may contain at most ${MAX_QUERY_TERMS} terms`);
  return terms;
}

// One folded document per conversation, computed once per query (MATERIALIZED
// stops SQLite from re-evaluating the fold for every term condition).
function searchSql(termCount) {
  const termConditions = Array.from({ length: termCount }, () => "instr(doc, ?) > 0").join(" AND ");
  return `
    WITH docs AS MATERIALIZED (
      SELECT t.id, t.mailbox_address, t.counterpart_email, t.subject_display, t.last_message_at, t.unread,
        mail_search_fold(
          t.subject_display || char(10) || t.counterpart_email || char(10)
          || COALESCE((
            SELECT group_concat(
              CASE WHEN m.direction = 'inbound' THEN COALESCE(m.from_name, '') ELSE '' END
                || char(10) || m.subject || char(10) || m.body_text,
              char(10))
            FROM messages m WHERE m.thread_id = t.id
          ), '') || char(10)
          || COALESCE((
            SELECT group_concat(a.filename, char(10))
            FROM attachments a JOIN messages m ON m.id = a.message_id
            WHERE m.thread_id = t.id
          ), '')
        ) AS doc
      FROM threads t
      WHERE (? IS NULL OR t.mailbox_address = ?)
    )
    SELECT id, mailbox_address, counterpart_email, subject_display, last_message_at, unread
    FROM docs
    WHERE ${termConditions}
    ORDER BY last_message_at DESC, id DESC
    LIMIT ?`;
}

/**
 * Builds a short excerpt around the first term found in `text`, as
 * { before, match, after } so the browser can highlight it without ever
 * rendering stored text as HTML. Folding is done character by character so
 * the match position maps back exactly to the original (unfolded) text.
 */
export function buildSnippet(text, terms) {
  const display = normalizeForDisplay(text || "");
  if (!display) return null;

  let folded = "";
  const origin = []; // folded index -> index in `display`
  const chars = Array.from(display);
  let offset = 0;
  for (const ch of chars) {
    let piece = /\s/.test(ch) ? " " : foldChars(ch);
    if (piece === " " && folded.endsWith(" ")) piece = "";
    for (let i = 0; i < piece.length; i++) origin.push(offset);
    folded += piece;
    offset += ch.length;
  }

  for (const term of terms) {
    const at = folded.indexOf(term);
    if (at === -1) continue;
    const start = origin[at];
    const lastFolded = at + term.length - 1;
    const lastChar = origin[lastFolded];
    const end = lastChar + (display.codePointAt(lastChar) > 0xffff ? 2 : 1);
    const from = Math.max(0, start - SNIPPET_CONTEXT_CHARS);
    const to = Math.min(display.length, end + SNIPPET_CONTEXT_CHARS);
    const squash = (s) => s.replace(/\s+/g, " ");
    return {
      before: (from > 0 ? "..." : "") + squash(display.slice(from, start)).trimStart(),
      match: squash(display.slice(start, end)),
      after: squash(display.slice(end, to)).trimEnd() + (to < display.length ? "..." : ""),
    };
  }
  return null;
}

/** Newest message in the conversation whose body contains a term, with an excerpt. */
function snippetForThread(threadId, terms) {
  const rows = db
    .prepare(`SELECT id, direction, body_text, created_at FROM messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC`)
    .all(threadId);
  for (const row of rows) {
    const body = foldForSearch(row.body_text);
    if (!terms.some((term) => body.includes(term))) continue;
    const snippet = buildSnippet(row.body_text, terms);
    if (snippet) return { messageId: row.id, direction: row.direction, createdAt: row.created_at, ...snippet };
  }
  return null;
}

/**
 * Searches all conversations (not just the newest 200 the list shows).
 * `mailbox` must already be validated by the caller against MANAGED_ADDRESSES;
 * null searches every mailbox. Results are newest first.
 */
export function searchThreads(rawQuery, { mailbox = null, limit = DEFAULT_RESULT_LIMIT } = {}) {
  const terms = parseSearchQuery(rawQuery);
  const rows = db.prepare(searchSql(terms.length)).all(mailbox, mailbox, ...terms, limit + 1);
  const truncated = rows.length > limit;
  const threads = rows.slice(0, limit).map((row) => ({ ...row, snippet: snippetForThread(row.id, terms) }));
  return { terms, threads, truncated };
}
