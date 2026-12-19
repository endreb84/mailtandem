/**
 * Durable inbound spool primitives (Phase 2C) shared by the Email Worker's
 * `email()`, `queue()` and `scheduled()` handlers in worker/inbound.js.
 *
 * Flow: Email Routing -> email() writes the exact raw MIME bytes to a private
 * R2 bucket under pending/<delivery-id>.eml -> R2's native object-create
 * event notification (filtered to pending/) publishes a small event to the
 * delivery Queue -> queue() loads the object, parses it, and POSTs it to the
 * app's /inbound -> the pending object is deleted only after the app has
 * positively acknowledged it. Exhausted retries land on the dead-letter
 * Queue, whose consumer copies the object to dead/<delivery-id>.eml.
 *
 * The R2 notification is the primary delivery trigger. An hourly scheduled()
 * reconciliation is only a safety net: it puts a small reference on the same
 * delivery Queue for pending/ objects that are still there well after upload
 * (for example because a notification was never published), and the same
 * delivery code handles it.
 *
 * Nothing in here parses MIME or talks to the app; it is only naming,
 * metadata, integrity, retry timing, listing, and R2 moves -- kept separate
 * so the parser file stays about parsing. See docs/cloudflare.md for
 * the Cloudflare resources these names refer to.
 */


export const PENDING_PREFIX = "pending/";
export const DEAD_PREFIX = "dead/";

// Bumped only if the object layout/metadata contract ever changes, so an
// operator inspecting an old dead/ object can tell which contract wrote it.
const SPOOL_FORMAT_VERSION = "1";

// Retry timing for a delivery the app did not positively acknowledge:
// exponential from one minute, capped at one hour. The total retry window is
// set by the delivery consumer's max_retries in worker/wrangler.jsonc and must
// finish inside the queue's message retention, which depends on the Workers
// plan: 20 retries (~15 h) for Free's fixed 24 h retention, 72 retries
// (~2.8 days) with Paid's 7-day retention. See docs/cloudflare.md.
export const RETRY_BASE_SECONDS = 60;
export const RETRY_MAX_SECONDS = 3600;

// In-invocation retries for the spool write itself. Deliberately short: the
// SMTP session is still open while these run.
const SPOOL_WRITE_ATTEMPTS = 3;
const SPOOL_WRITE_RETRY_DELAY_MS = 100;

// Reconciliation (the scheduled() safety net). The Cron Trigger in
// worker/wrangler.jsonc is hourly ("0 * * * *"); RECONCILE_INTERVAL_MS must
// match it for the due-window arithmetic in isDueForReconciliation.
export const RECONCILE_INTERVAL_MS = 60 * 60 * 1000;
// Younger objects are left to the R2 notification path, which delivers within
// seconds whenever the app is reachable.
export const RECONCILE_STALE_AFTER_MS = 30 * 60 * 1000;
// A still-pending object is referenced at most once per this span of its age,
// so hourly runs cannot stack a new retry chain onto the same message every
// hour of an outage.
export const RECONCILE_REPEAT_MS = 24 * 60 * 60 * 1000;
// Work bounds per run: one sendBatch (Cloudflare's per-call maximum is 100
// messages) and a bounded listing. pending/ is normally close to empty.
export const RECONCILE_MAX_PER_RUN = 100;
export const RECONCILE_MAX_LIST_PAGES = 5;
const RECONCILE_LIST_PAGE_SIZE = 1000;

// Marks a delivery Queue message produced by reconciliation rather than by R2.
export const RECONCILE_MESSAGE_KIND = "mailtandem/pending-reconcile";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PENDING_KEY_RE = new RegExp(`^pending/(${UUID_PATTERN})\\.eml$`);

// R2 event-notification actions that mean "an object now exists at this key".
const OBJECT_CREATE_ACTIONS = new Set(["PutObject", "CopyObject", "CompleteMultipartUpload"]);

// Envelope senders are at most a few hundred octets (RFC 5321); anything
// longer is capped rather than trusted. Well under R2's 8 KiB metadata limit.
const MAX_ENVELOPE_FROM_LENGTH = 512;

export function pendingKey(deliveryId) {
  return `${PENDING_PREFIX}${deliveryId}.eml`;
}

export function deadKey(deliveryId) {
  return `${DEAD_PREFIX}${deliveryId}.eml`;
}

/** Returns the delivery id from a well-formed pending/<uuid>.eml key, else null. */
export function deliveryIdFromPendingKey(key) {
  const match = typeof key === "string" ? key.match(PENDING_KEY_RE) : null;
  return match ? match[1] : null;
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The only envelope data stored alongside the raw bytes. No credentials, no
 * parsed content. Keys are lowercase-hyphenated so they survive the S3 API's
 * x-amz-meta-* mapping unchanged if an operator inspects or copies an object
 * with S3 tooling.
 */
export function buildSpoolMetadata({ deliveryId, recipient, envelopeFrom, receivedAt, rawSize, sha256 }) {
  return {
    "spool-version": SPOOL_FORMAT_VERSION,
    "delivery-id": deliveryId,
    recipient,
    "envelope-from": String(envelopeFrom || "")
      .replace(/[\x00-\x1F\x7F]/g, "")
      .slice(0, MAX_ENVELOPE_FROM_LENGTH),
    "received-at": receivedAt,
    "raw-size": String(rawSize),
    sha256,
  };
}

/**
 * Writes the raw MIME bytes to R2 and resolves true only once R2 has
 * confirmed the object is stored. R2 reports success on a write only after it
 * is persisted, so a resolved put() is the durability point. A put that
 * throws may still have committed (for example the response was lost), so
 * each failure is followed by a head() check: the delivery id is unique to
 * this invocation, so an object carrying it with the expected size and hash
 * can only be this write.
 */
export async function spoolRawMessage(bucket, { key, raw, metadata }, { attempts = SPOOL_WRITE_ATTEMPTS, sleep = defaultSleep } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const stored = await bucket.put(key, raw, {
        customMetadata: metadata,
        sha256: metadata.sha256,
        httpMetadata: { contentType: "message/rfc822" },
      });
      if (stored) return true;
    } catch (error) {
      console.error(`spool ${metadata["delivery-id"]}: write attempt ${attempt} failed: ${safeErrorMessage(error)}`);
    }
    if (await isSpooled(bucket, key, metadata)) return true;
    if (attempt < attempts) await sleep(SPOOL_WRITE_RETRY_DELAY_MS * attempt);
  }
  return false;
}

async function isSpooled(bucket, key, metadata) {
  try {
    const head = await bucket.head(key);
    return Boolean(
      head
        && head.size === Number(metadata["raw-size"])
        && head.customMetadata?.["delivery-id"] === metadata["delivery-id"]
        && head.customMetadata?.sha256 === metadata.sha256,
    );
  } catch {
    return false;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalises a delivery or dead-letter Queue message body to the pending/
 * object it refers to. Two producers exist -- R2's own event notification
 * (object-create actions only) and scheduled() reconciliation
 * (RECONCILE_MESSAGE_KIND) -- and both reduce to the same { key, deliveryId },
 * so a single delivery path handles them. Only a key for our bucket under the
 * pending/ layout is ever acted on; it never comes from an external caller.
 */
export function parseSpoolEvent(body, expectedBucket) {
  if (!body || typeof body !== "object") return { ok: false, reason: "message body is not an object" };
  if (body.bucket !== expectedBucket) return { ok: false, reason: "message refers to an unexpected bucket" };

  let source;
  let key;
  if (body.kind === RECONCILE_MESSAGE_KIND) {
    source = "reconcile";
    key = body.key;
  } else if (OBJECT_CREATE_ACTIONS.has(body.action)) {
    source = "r2-event";
    key = body.object?.key;
  } else {
    return { ok: false, reason: "message is neither an object-create event nor a reconciliation reference" };
  }

  const deliveryId = deliveryIdFromPendingKey(key);
  if (!deliveryId) return { ok: false, reason: "message key is outside the pending/ spool layout" };
  return { ok: true, source, key, deliveryId };
}

/** The entire reconciliation Queue message: a reference to the object, never its content. */
export function reconciliationReference(bucketName, key) {
  return { kind: RECONCILE_MESSAGE_KIND, bucket: bucketName, key };
}

/**
 * Whether the run scheduled at `scheduledTime` should reference a pending/
 * object uploaded at `uploaded`. Only once the object is older than
 * RECONCILE_STALE_AFTER_MS, and then only in one hourly run per
 * RECONCILE_REPEAT_MS of its age: the first run after it turns 30 minutes
 * old, then once a day while it is still pending. The decision depends only
 * on the upload time and the run's scheduled time, so no state is needed to
 * keep hourly runs from referencing the same object every hour.
 */
export function isDueForReconciliation(uploaded, scheduledTime) {
  const uploadedMs = uploaded instanceof Date ? uploaded.getTime() : Number.NaN;
  if (!Number.isFinite(uploadedMs) || !Number.isFinite(scheduledTime)) return false;
  const sinceStale = scheduledTime - uploadedMs - RECONCILE_STALE_AFTER_MS;
  return sinceStale >= 0 && sinceStale % RECONCILE_REPEAT_MS < RECONCILE_INTERVAL_MS;
}

/**
 * Safety net for pending/ objects whose R2 notification never led to a
 * delivery. Lists pending/ only -- dead/ is never scanned, so dead-lettered
 * mail is never resurrected -- and sends one small reference per due object
 * (see isDueForReconciliation) to the delivery queue in a single sendBatch.
 * It never reads, rewrites or deletes spool objects: the delivery consumer
 * owns that, and acknowledges a reference to an object that is already gone.
 * Bounded per run by RECONCILE_MAX_LIST_PAGES and RECONCILE_MAX_PER_RUN.
 */
export async function reconcilePendingSpool(bucket, queue, { bucketName, scheduledTime }) {
  if (!queue || typeof queue.sendBatch !== "function") {
    throw new Error("the delivery queue producer binding is not configured");
  }

  const keys = [];
  let scanned = 0;
  let stale = 0;
  let pages = 0;
  let cursor;
  let truncated = true;
  let capped = false;

  while (truncated && !capped && pages < RECONCILE_MAX_LIST_PAGES) {
    const page = await bucket.list({ prefix: PENDING_PREFIX, limit: RECONCILE_LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    pages += 1;
    for (const object of page.objects) {
      scanned += 1;
      if (!deliveryIdFromPendingKey(object.key)) continue;
      const uploadedMs = object.uploaded instanceof Date ? object.uploaded.getTime() : Number.NaN;
      if (scheduledTime - uploadedMs >= RECONCILE_STALE_AFTER_MS) stale += 1;
      if (!isDueForReconciliation(object.uploaded, scheduledTime)) continue;
      if (keys.length === RECONCILE_MAX_PER_RUN) {
        capped = true;
        break;
      }
      keys.push(object.key);
    }
    truncated = Boolean(page.truncated);
    cursor = page.cursor;
    if (truncated && !cursor) break;
  }

  if (keys.length) {
    await queue.sendBatch(keys.map((key) => ({ body: reconciliationReference(bucketName, key), contentType: "json" })));
  }

  return {
    scanned,
    stale,
    pages,
    referenced: keys.map(deliveryIdFromPendingKey),
    capped,
    listingIncomplete: truncated && !capped,
  };
}

/**
 * Confirms a loaded spool object is intact and complete before anything is
 * built from it: metadata belongs to this key, and the bytes are exactly the
 * bytes that were spooled (size + SHA-256). A failure here is permanent for
 * this object -- retrying would read the same bytes -- so the caller
 * dead-letters it rather than retrying or deleting it.
 */
export async function verifySpooledObject(raw, customMetadata, expectedDeliveryId) {
  const meta = customMetadata || {};
  if (meta["delivery-id"] !== expectedDeliveryId) return { ok: false, reason: "metadata-delivery-id-mismatch" };

  const recipient = typeof meta.recipient === "string" ? meta.recipient.trim().toLowerCase() : "";
  if (!recipient) return { ok: false, reason: "metadata-missing-recipient" };

  const receivedAt = meta["received-at"];
  if (typeof receivedAt !== "string" || Number.isNaN(Date.parse(receivedAt))) {
    return { ok: false, reason: "metadata-invalid-received-at" };
  }

  if (Number(meta["raw-size"]) !== raw.byteLength) return { ok: false, reason: "raw-size-mismatch" };
  if (typeof meta.sha256 !== "string" || meta.sha256 !== (await sha256Hex(raw))) {
    return { ok: false, reason: "sha256-mismatch" };
  }

  return {
    ok: true,
    metadata: {
      deliveryId: expectedDeliveryId,
      recipient,
      envelopeFrom: typeof meta["envelope-from"] === "string" ? meta["envelope-from"] : "",
      receivedAt,
    },
  };
}

/**
 * pending/ -> dead/ without ever holding the only copy in flight: the dead/
 * copy (exact bytes, original metadata plus the reason) is written and
 * confirmed before the pending/ object is deleted. Any failure throws with
 * the pending/ object untouched, so the caller retries. Re-running after a
 * failed delete just rewrites the same dead/ bytes. dead/ is outside the
 * pending/ notification filter and outside reconciliation, so this never
 * re-enters delivery. Resolves to the confirmed dead/ object ({ key,
 * customMetadata, ... }), which is what the operator alert is built from.
 */
export async function moveToDeadLetter(bucket, { key, deliveryId, raw, customMetadata, reason }) {
  const target = deadKey(deliveryId);
  const deadLetteredAt = new Date().toISOString();
  await bucket.put(target, raw, {
    customMetadata: {
      ...(customMetadata || {}),
      "dead-letter-reason": reason,
      "dead-lettered-at": deadLetteredAt,
      "source-key": key,
    },
    sha256: await sha256Hex(raw),
    httpMetadata: { contentType: "message/rfc822" },
  });

  const head = await bucket.head(target);
  if (!head || head.size !== raw.byteLength || head.customMetadata?.["dead-lettered-at"] !== deadLetteredAt) {
    throw new Error("dead-letter copy could not be confirmed");
  }

  await bucket.delete(key);
  return head;
}

export function retryDelaySeconds(attempts) {
  const n = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  return Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.min(n - 1, 16));
}

/**
 * Classifies the app's answer to one delivery POST.
 *
 *   "delivered" -- 2xx whose JSON body says { ok: true }. Includes the app's
 *                  own { ok: true, duplicate: true } answer. A 2xx without
 *                  that body (a proxy or login page answering in the app's
 *                  place) is NOT an acknowledgement.
 *   "rejected"  -- 400 (payload refused as malformed) or 422 (recipient
 *                  refused as not managed): the app deliberately refused
 *                  this exact message, so re-sending the same bytes cannot
 *                  change the answer. Dead-lettered immediately -- preserved,
 *                  never deleted.
 *   "retry"     -- everything else: 5xx, 429, 408, and operator-repairable
 *                  conditions (401/403 token or access mismatch, 404/405
 *                  wrong TOOL_URL, 413 body limit, 3xx redirects). Retried
 *                  with backoff, so fixing the configuration drains the
 *                  backlog on its own; unfixed, it still ends in dead/.
 */
export function classifyDeliveryResponse(status, body) {
  if (status >= 200 && status < 300) {
    return body && typeof body === "object" && body.ok === true ? "delivered" : "retry";
  }
  if (status === 400 || status === 422) return "rejected";
  return "retry";
}

/** Log-safe one-line error text: no bearer tokens, no long secret-shaped strings, no newlines. */
export function safeErrorMessage(error, maxLen = 200) {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const sanitized = raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b[A-Za-z0-9+/]{32,}={0,2}/g, "[redacted]")
    .replace(/[\r\n]+/g, " ");
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}...` : sanitized;
}
