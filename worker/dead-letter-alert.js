/**
 * Operator alerts for dead-lettered inbound mail (Phase 2C closeout).
 *
 * Once a message has been moved to dead/<delivery-id>.eml (see
 * moveToDeadLetter in worker/spool.js), the operator must be told that inbound
 * mail needs manual attention. This Worker does not send email for that: it
 * POSTs a small, metadata-only alert to the app's authenticated internal
 * endpoint (same origin as TOOL_URL, same INBOUND_API_TOKEN), and the app
 * emits its existing internal operator notification to its own configured
 * recipient. The Worker has no say in who is notified.
 *
 * Ordering and durability:
 *   1. The raw MIME is already confirmed under dead/ before anything here runs,
 *      and the pending/ copy has been handled by the existing DLQ transaction.
 *   2. An alert is attempted right away. Nothing here ever reads, rewrites,
 *      moves or deletes a dead/ object, and nothing re-queues it for delivery.
 *   3. Only a positive app acknowledgement ({ ok: true }, duplicate or not)
 *      records a zero-byte marker at dead-alerted/<delivery-id>. A dead/
 *      object without a marker still needs its alert, so the hourly
 *      scheduled() run retries it -- the application being down when the message
 *      dead-lettered (the usual reason it did) cannot lose the alert.
 *
 * The app deduplicates by delivery id, so a repeated POST (a racing cron run,
 * a lost acknowledgement, a failed marker write) never sends a second
 * notification.
 */

import { parseToolUrl } from "./tool-url.js";
import { DEAD_PREFIX, safeErrorMessage } from "./spool.js";

export const ALERT_TYPE = "inbound-dead-letter";
// Resolved against TOOL_URL, so the bearer token only ever goes to the origin
// that already receives it for /inbound.
export const ALERT_PATH = "/internal/inbound-alert";
export const ALERT_ACK_PREFIX = "dead-alerted/";

// Work bounds per hourly run. Alert POSTs are external subrequests (Workers
// Free allows 50 per invocation); listings are metadata only.
export const ALERT_MAX_PER_RUN = 10;
export const ALERT_MAX_LIST_PAGES = 5;
const ALERT_LIST_PAGE_SIZE = 1000;
const ALERT_TIMEOUT_MS = 30_000;

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const DEAD_KEY_RE = new RegExp(`^dead/(${UUID_PATTERN})\\.eml$`);
const ACK_KEY_RE = new RegExp(`^dead-alerted/(${UUID_PATTERN})$`);
const REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EMAIL_RE = /^[^\s<>@"]+@[^\s<>@]+\.[^\s<>@]+$/;

export function deliveryIdFromDeadKey(key) {
  const match = typeof key === "string" ? key.match(DEAD_KEY_RE) : null;
  return match ? match[1] : null;
}

export function alertAckKey(deliveryId) {
  return `${ALERT_ACK_PREFIX}${deliveryId}`;
}

export function alertUrl(toolUrl) {
  const endpoint = parseToolUrl(toolUrl);
  return endpoint ? new URL(ALERT_PATH, endpoint).href : null;
}

function isoOrNull(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
}

/**
 * The entire alert: operational metadata taken from the dead/ object's key and
 * custom metadata. It is built without the object body, so raw MIME, message
 * text and attachment bytes cannot end up in it. Unusable metadata becomes
 * null rather than blocking the alert -- the dead-letter reason may itself be
 * that the metadata was unusable.
 */
export function buildDeadLetterAlert(deadKey, customMetadata) {
  const deliveryId = deliveryIdFromDeadKey(deadKey);
  if (!deliveryId) return null;
  const meta = customMetadata || {};
  const reason = typeof meta["dead-letter-reason"] === "string" ? meta["dead-letter-reason"] : "";
  const mailbox = typeof meta.recipient === "string" ? meta.recipient.trim().toLowerCase() : "";
  const envelopeFrom = typeof meta["envelope-from"] === "string"
    ? meta["envelope-from"].replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 512)
    : "";
  return {
    type: ALERT_TYPE,
    deliveryId,
    deadKey,
    reason: REASON_RE.test(reason) ? reason : "unknown",
    mailbox: mailbox.length <= 254 && EMAIL_RE.test(mailbox) ? mailbox : null,
    receivedAt: isoOrNull(meta["received-at"]),
    deadLetteredAt: isoOrNull(meta["dead-lettered-at"]),
    envelopeFrom: envelopeFrom || null,
  };
}

/**
 * POSTs one alert. Resolves to
 *   { acknowledged: true, duplicate }      -- 2xx with { ok: true }
 *   { acknowledged: false, refused: true } -- 400/422: the app refused this payload
 *   { acknowledged: false }                -- anything else (network, timeout, 5xx,
 *                                             401/403, redirect): app unavailable
 * Never throws.
 */
export async function postDeadLetterAlert(env, alert, fetchImpl) {
  const url = env.TOOL_URL ? alertUrl(env.TOOL_URL) : null;
  if (!url || !env.INBOUND_API_TOKEN) {
    return { acknowledged: false, detail: "TOOL_URL or INBOUND_API_TOKEN is not configured" };
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.INBOUND_API_TOKEN}` },
      body: JSON.stringify(alert),
      redirect: "manual",
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
  } catch (error) {
    return { acknowledged: false, detail: safeErrorMessage(error) };
  }
  const ok = response.status >= 200 && response.status < 300;
  const body = ok ? await response.json().catch(() => null) : null;
  if (ok && body && body.ok === true) return { acknowledged: true, duplicate: body.duplicate === true };
  if (response.status === 400 || response.status === 422) {
    return { acknowledged: false, refused: true, detail: `HTTP ${response.status}` };
  }
  return { acknowledged: false, detail: `HTTP ${response.status}` };
}

/**
 * Alerts the operator about one confirmed dead/ object (`deadObject` is an R2
 * object or listing entry: { key, customMetadata }). Returns "acknowledged",
 * "refused" or "unavailable". Never throws: an alert problem must not affect
 * the dead-letter transaction that already completed.
 */
export async function alertDeadLetter(bucket, env, deadObject, fetchImpl = globalThis.fetch) {
  const alert = buildDeadLetterAlert(deadObject?.key, deadObject?.customMetadata);
  if (!alert) return "refused";
  const id = alert.deliveryId;

  const result = await postDeadLetterAlert(env, alert, fetchImpl);
  if (!result.acknowledged) {
    const level = result.refused ? "error" : "warn";
    console[level](`dead-letter-alert ${id}: operator alert not acknowledged (${result.detail}); the hourly run will retry`);
    return result.refused ? "refused" : "unavailable";
  }

  try {
    await bucket.put(alertAckKey(id), new Uint8Array(0), {
      customMetadata: { "delivery-id": id, "alerted-at": new Date().toISOString() },
    });
  } catch (error) {
    // The app already has the alert; the next hourly run re-sends it, the app
    // answers duplicate, and the marker is written then.
    console.warn(`dead-letter-alert ${id}: acknowledged, but the marker could not be written: ${safeErrorMessage(error)}`);
    return "acknowledged";
  }
  console.log(`dead-letter-alert ${id}: operator alert acknowledged by the tool${result.duplicate ? " (duplicate)" : ""}`);
  return "acknowledged";
}

async function listAll(bucket, options) {
  const objects = [];
  let cursor;
  let pages = 0;
  let truncated = true;
  while (truncated && pages < ALERT_MAX_LIST_PAGES) {
    const page = await bucket.list({ ...options, limit: ALERT_LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    pages += 1;
    objects.push(...page.objects);
    truncated = Boolean(page.truncated);
    cursor = page.cursor;
    if (truncated && !cursor) break;
  }
  return { objects, complete: !truncated };
}

/**
 * Hourly retry for alerts that were not acknowledged when their message
 * dead-lettered. Lists dead-alerted/ markers and dead/ metadata (never object
 * bodies), alerts for up to ALERT_MAX_PER_RUN unmarked dead/ objects, oldest
 * first, and stops at the first sign the app is unavailable. A marker whose
 * dead/ object no longer exists (expired, or removed after recovery) is
 * deleted. dead/ objects themselves are never read, written, deleted or
 * queued for delivery. Listing failures throw, so the run is reported failed.
 */
export async function reconcileDeadLetterAlerts(bucket, env, { fetch: fetchImpl = globalThis.fetch } = {}) {
  // Markers first: a marker can only exist for a dead/ object that existed
  // before it, so one missing from the later dead/ listing is really gone.
  const markers = await listAll(bucket, { prefix: ALERT_ACK_PREFIX });
  const acknowledged = new Set(markers.objects.map((o) => o.key.match(ACK_KEY_RE)?.[1]).filter(Boolean));
  const dead = await listAll(bucket, { prefix: DEAD_PREFIX, include: ["customMetadata"] });

  const deadIds = new Set();
  const awaiting = [];
  for (const object of dead.objects) {
    const id = deliveryIdFromDeadKey(object.key);
    if (!id) continue;
    deadIds.add(id);
    if (!acknowledged.has(id)) awaiting.push(object);
  }
  const uploadedMs = (o) => (o.uploaded instanceof Date ? o.uploaded.getTime() : 0);
  awaiting.sort((a, b) => uploadedMs(a) - uploadedMs(b) || (a.key < b.key ? -1 : 1));

  const outcomes = { acknowledged: [], refused: [], unavailable: false };
  let attempted = 0;
  for (const object of awaiting) {
    if (attempted === ALERT_MAX_PER_RUN) break;
    attempted += 1;
    const outcome = await alertDeadLetter(bucket, env, object, fetchImpl);
    const id = deliveryIdFromDeadKey(object.key);
    if (outcome === "acknowledged") outcomes.acknowledged.push(id);
    else if (outcome === "refused") outcomes.refused.push(id);
    else {
      outcomes.unavailable = true;
      break;
    }
  }

  let orphansRemoved = 0;
  if (markers.complete && dead.complete) {
    const orphans = markers.objects
      .filter((o) => {
        const id = o.key.match(ACK_KEY_RE)?.[1];
        return id && !deadIds.has(id);
      })
      .map((o) => o.key)
      .slice(0, 1000);
    if (orphans.length) {
      await bucket.delete(orphans);
      orphansRemoved = orphans.length;
    }
  }

  return {
    scanned: deadIds.size,
    awaiting: awaiting.length,
    attempted,
    acknowledged: outcomes.acknowledged,
    refused: outcomes.refused,
    unavailable: outcomes.unavailable,
    orphansRemoved,
    listingIncomplete: !markers.complete || !dead.complete,
  };
}
