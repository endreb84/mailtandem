/**
 * Cloudflare Email Worker for configured mailboxes.
 *
 * Durable inbound delivery (Phase 2C): email() no longer calls the
 * MailTandem. It stores the exact raw MIME bytes in a private R2
 * bucket as pending/<delivery-id>.eml and returns only once R2 has confirmed
 * the write, so the app does not need to be reachable while the SMTP session
 * is open. R2's object-create notification (filtered to pending/) feeds a
 * delivery Queue whose consumer -- queue() below, in this same Worker --
 * parses the stored bytes and POSTs them to the tool, retrying with backoff
 * until the tool positively acknowledges them. Exhausted retries go to a
 * dead-letter Queue whose consumer moves the raw message to
 * dead/<delivery-id>.eml for an operator. See worker/spool.js for the spool
 * contract, worker/wrangler.jsonc for bindings, and docs/cloudflare.md:
 *   INBOUND_SPOOL      — private R2 bucket binding
 *   INBOUND_API_TOKEN  — secret; must match the tool's INBOUND_API_TOKEN env var
 *   TOOL_URL           — e.g. https://inbox.example.test/inbound
 *   MANAGED_ADDRESSES  — recipient allowlist, enforced before anything is stored
 *
 * Reconciliation safety net:
 *   INBOUND_DELIVERY_QUEUE — producer binding for the delivery Queue. An
 *                hourly Cron Trigger runs scheduled(), which re-queues a small
 *                reference for pending/ objects still there 30+ minutes after
 *                upload, in case their R2 notification never led to delivery.
 *
 * Dead-letter operator alerts (worker/dead-letter-alert.js): after a message
 * is moved to dead/, a metadata-only alert is POSTed to the tool's
 * /internal/inbound-alert (same origin and token as TOOL_URL), and the same
 * hourly run retries any alert the tool has not acknowledged yet.
 */

import { parseToolUrl } from "./tool-url.js";
import {
  RETRY_MAX_SECONDS,
  buildSpoolMetadata,
  classifyDeliveryResponse,
  moveToDeadLetter,
  parseSpoolEvent,
  pendingKey,
  reconcilePendingSpool,
  retryDelaySeconds,
  safeErrorMessage,
  sha256Hex,
  spoolRawMessage,
  verifySpooledObject,
} from "./spool.js";
import { alertDeadLetter, reconcileDeadLetterAlerts } from "./dead-letter-alert.js";

// Cap on the raw message size, enforced before anything is stored. Raised
// from the original 5MB now that real attachments need to fit -- Cloudflare
// hard-rejects anything over 25MB before this handler even runs, so 15MB
// leaves headroom under that and under the 128MB per-isolate memory ceiling
// given the parser (now run by the queue consumer) keeps several in-memory
// copies (raw buffer, decoded string, part slices, re-encoded attachment
// payload).
const MAX_BYTES = 15 * 1024 * 1024;

// How long one delivery POST may wait for the tool's answer. A hung request
// is treated like any other unacknowledged delivery: retried later.
const DELIVERY_TIMEOUT_MS = 30_000;

export default {
  async email(message, env, ctx) {
    const allowed = (env.MANAGED_ADDRESSES || "")
      .split(",")
      .map((a) => a.trim().toLowerCase()).filter(Boolean);

    const to = (message.to || "").toLowerCase();
    if (!allowed.includes(to)) {
      message.setReject("address not accepted");
      return;
    }

    // rawSize is metadata supplied by the Email Workers runtime, so reject
    // before consuming the single-use stream. Keep the byteLength check after
    // reading as defense in depth and for local/fake runtimes without rawSize.
    if (Number(message.rawSize) > MAX_BYTES) {
      message.setReject("message too large");
      return;
    }
    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > MAX_BYTES) {
      message.setReject("message too large");
      return;
    }

    // One id per accepted SMTP delivery. It names the spool object and
    // travels to /inbound as the app's idempotency key, so every retry of
    // this delivery is recognised -- even for mail with no Message-ID.
    const deliveryId = crypto.randomUUID();
    const key = pendingKey(deliveryId);
    const metadata = buildSpoolMetadata({
      deliveryId,
      recipient: to,
      envelopeFrom: (message.from || "").trim(),
      receivedAt: new Date().toISOString(),
      rawSize: raw.byteLength,
      sha256: await sha256Hex(raw),
    });

    if (!(await spoolRawMessage(env.INBOUND_SPOOL, { key, raw, metadata }))) {
      // Never accept mail that is not durably stored. setReject is the only
      // failure action Cloudflare documents for an Email Worker, and it is a
      // permanent SMTP rejection: the sender gets a bounce, not an automatic
      // retry. What happens if the handler throws instead is undocumented, so
      // this does not rely on it. See docs/architecture.md.
      console.error(`inbound ${deliveryId}: raw message could not be durably stored; rejecting`);
      message.setReject("message could not be stored");
      return;
    }
    console.log(`inbound ${deliveryId}: stored ${raw.byteLength} bytes for delivery`);

  },

  async queue(batch, env, ctx) {
    await handleQueueBatch(batch, env);
  },

  // Hourly Cron Trigger: the reconciliation safety net (R2's notification
  // remains the primary delivery trigger), plus retries of unacknowledged
  // dead-letter alerts.
  async scheduled(controller, env, ctx) {
    return handleScheduled(controller, env);
  },
};

/**
 * Cron entry point, two independent passes:
 *   1. Re-references stale pending/ objects into the delivery queue (see
 *      reconcilePendingSpool in worker/spool.js).
 *   2. Retries operator alerts for dead/ objects the tool has not acknowledged
 *      (see reconcileDeadLetterAlerts in worker/dead-letter-alert.js). This
 *      never delivers, re-queues, reads or modifies a dead/ object.
 * Both log counts and delivery ids only -- never object content. One pass
 * failing does not skip the other; any failure is rethrown afterwards so the
 * invocation is recorded as failed, and the next hourly run tries again.
 * `deps.fetch` exists only so tests can run the alert pass without a network.
 */
export async function handleScheduled(controller, env, { fetch: fetchImpl = globalThis.fetch } = {}) {
  let failure = null;
  let result;
  try {
    if (!env.SPOOL_BUCKET_NAME) throw new Error("SPOOL_BUCKET_NAME is not configured");
    result = await reconcilePendingSpool(env.INBOUND_SPOOL, env.INBOUND_DELIVERY_QUEUE, {
      bucketName: env.SPOOL_BUCKET_NAME,
      scheduledTime: controller?.scheduledTime ?? Date.now(),
    });
    const notes = [
      result.capped ? "per-run reference cap reached" : "",
      result.listingIncomplete ? "listing page cap reached" : "",
    ].filter(Boolean);
    console.log(
      `reconcile: scanned ${result.scanned} pending object(s), ${result.stale} stale, re-queued ${result.referenced.length}`
        + (notes.length ? ` (${notes.join("; ")})` : "")
        + (result.referenced.length ? `: ${result.referenced.join(", ")}` : ""),
    );
  } catch (error) {
    console.error(`reconcile: run failed: ${safeErrorMessage(error)}; no spool object was changed`);
    failure = error;
  }

  let alerts;
  try {
    alerts = await reconcileDeadLetterAlerts(env.INBOUND_SPOOL, env, { fetch: fetchImpl });
    const notes = [
      alerts.unavailable ? "tool unavailable, remaining alerts deferred" : "",
      alerts.listingIncomplete ? "listing page cap reached" : "",
    ].filter(Boolean);
    console.log(
      `dead-letter-alerts: ${alerts.scanned} dead object(s), ${alerts.awaiting} awaiting an operator alert, acknowledged ${alerts.acknowledged.length}`
        + (alerts.refused.length ? `, refused ${alerts.refused.length}` : "")
        + (alerts.orphansRemoved ? `, removed ${alerts.orphansRemoved} stale marker(s)` : "")
        + (notes.length ? ` (${notes.join("; ")})` : ""),
    );
  } catch (error) {
    console.error(`dead-letter-alerts: run failed: ${safeErrorMessage(error)}; no dead-letter object was changed`);
    failure ??= error;
  }

  if (failure) throw failure;
  return { ...result, alerts };
}

/**
 * Queue entry point. This Worker consumes two queues: the delivery queue
 * (fed by the R2 pending/ notification) and its dead-letter queue.
 * `deps.fetch` exists only so tests can drive delivery without a network.
 */
export async function handleQueueBatch(batch, env, deps = {}) {
  if (env.SPOOL_BUCKET_NAME && env.DELIVERY_QUEUE_NAME && batch.queue === env.DELIVERY_QUEUE_NAME) {
    return processDeliveryBatch(batch, env, deps);
  }
  if (env.SPOOL_BUCKET_NAME && env.DEAD_LETTER_QUEUE_NAME && batch.queue === env.DEAD_LETTER_QUEUE_NAME) {
    return processDeadLetterBatch(batch, env, deps);
  }
  // Acking messages from a queue this code does not recognise would silently
  // discard them; leave them to that queue's own retry/DLQ policy instead.
  console.error("queue: batch from an unrecognised queue; retrying it untouched");
  batch.retryAll({ delaySeconds: RETRY_MAX_SECONDS });
}

async function processDeliveryBatch(batch, env, { fetch: fetchImpl = globalThis.fetch } = {}) {
  let toolUnavailable = false;
  for (const msg of batch.messages) {
    if (toolUnavailable) {
      // The tool already failed to acknowledge a delivery in this batch --
      // don't send it more requests right now. Each message keeps its own
      // backoff and its spool object.
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
      continue;
    }

    let outcome;
    try {
      outcome = await deliverSpooledMessage(msg, env, fetchImpl);
    } catch (error) {
      console.error(`delivery: attempt ${msg.attempts} failed: ${safeErrorMessage(error)}; spool object kept, will retry`);
      outcome = "retry";
    }

    if (outcome === "retry" || outcome === "tool-unavailable") {
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
      if (outcome === "tool-unavailable") toolUnavailable = true;
    } else {
      msg.ack();
    }
  }
}

/**
 * Delivers one spooled message and says what to do with its Queue message:
 * "delivered" | "ignored" | "already-gone" | "dead-lettered" -> ack;
 * "tool-unavailable" -> retry. Any R2 failure throws (-> retry). The pending/
 * object is deleted only after the tool positively acknowledged the delivery,
 * and is never deleted on a failure path.
 */
async function deliverSpooledMessage(msg, env, fetchImpl) {
  const bucket = env.INBOUND_SPOOL;
  const event = parseSpoolEvent(msg.body, env.SPOOL_BUCKET_NAME);
  if (!event.ok) {
    console.warn(`delivery: ignoring queue message ${msg.id}: ${event.reason}`);
    return "ignored";
  }
  const { key, deliveryId } = event;

  const object = await bucket.get(key);
  if (!object) {
    // Already delivered (and deleted) or already dead-lettered: a duplicate
    // notification, since Queue delivery is at-least-once.
    console.log(`delivery ${deliveryId}: spool object no longer exists; duplicate event acknowledged`);
    return "already-gone";
  }
  const raw = await object.arrayBuffer();

  const verified = await verifySpooledObject(raw, object.customMetadata, deliveryId);
  if (!verified.ok) {
    const dead = await moveToDeadLetter(bucket, {
      key,
      deliveryId,
      raw,
      customMetadata: object.customMetadata,
      reason: verified.reason,
    });
    console.error(`delivery ${deliveryId}: spool object failed verification (${verified.reason}); preserved at ${dead.key}, operator attention required`);
    await alertDeadLetter(bucket, env, dead, fetchImpl);
    return "dead-lettered";
  }

  const toolUrl = parseToolUrl(env.TOOL_URL);
  if (!toolUrl || !env.INBOUND_API_TOKEN) {
    console.error(`delivery ${deliveryId}: TOOL_URL or INBOUND_API_TOKEN is not configured; will retry`);
    return "tool-unavailable";
  }

  let response;
  try {
    response = await fetchImpl(toolUrl.href, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.INBOUND_API_TOKEN}`,
      },
      body: JSON.stringify(buildInboundPayload(raw, verified.metadata)),
      // A redirect (e.g. to an access/login page) is never an
      // acknowledgement, and the bearer token must not follow one.
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (error) {
    console.warn(`delivery ${deliveryId}: attempt ${msg.attempts} did not get an answer from the tool: ${safeErrorMessage(error)}; will retry`);
    return "tool-unavailable";
  }

  const body = response.status >= 200 && response.status < 300 ? await response.json().catch(() => null) : null;
  const verdict = classifyDeliveryResponse(response.status, body);

  if (verdict === "delivered") {
    await bucket.delete(key);
    console.log(`delivery ${deliveryId}: acknowledged by the tool (HTTP ${response.status}${body.duplicate ? ", duplicate" : ""}); spool object deleted`);
    return "delivered";
  }

  if (verdict === "rejected") {
    const dead = await moveToDeadLetter(bucket, {
      key,
      deliveryId,
      raw,
      customMetadata: object.customMetadata,
      reason: `http-${response.status}`,
    });
    console.error(`delivery ${deliveryId}: the tool refused this message (HTTP ${response.status}); preserved at ${dead.key}, operator attention required`);
    await alertDeadLetter(bucket, env, dead, fetchImpl);
    return "dead-lettered";
  }

  console.warn(`delivery ${deliveryId}: not acknowledged (HTTP ${response.status}, attempt ${msg.attempts}); will retry`);
  return "tool-unavailable";
}

/**
 * Rebuilds the /inbound payload the Worker used to POST directly, from the
 * spooled raw bytes plus the envelope metadata captured at receipt. Parsing
 * and sender interpretation are unchanged; occurredAt is the original receipt
 * time, never the time of this delivery attempt.
 */
export function buildInboundPayload(raw, { deliveryId, recipient, envelopeFrom, receivedAt }) {
  const parsed = parseEmail(new TextDecoder().decode(raw));

  // `envelopeFrom` was captured from Cloudflare's `message.from`, which is the
  // SMTP envelope sender (MAIL FROM) -- NOT the human-readable MIME `From:`
  // header a mail client shows. For a message relayed through a bulk
  // sender (Amazon SES, Sendgrid, Brevo, ...) these are routinely
  // different: the envelope sender is often a per-message VERP/bounce
  // address (e.g. `delivery-id@relay.example.test`) while the MIME
  // `From:` is the human-facing "Name <address>" the sender intended
  // recipients to see and reply to. `parsed.mimeFromAddress` is only ever
  // set once `parseFromHeader` below has confirmed it looks like a real
  // address -- it is still an unverified claim from the message itself
  // (no SPF/DKIM check happens here), just no longer confused with the
  // transport-level envelope address.
  const visibleFrom = parsed.mimeFromAddress || envelopeFrom;

  return {
    deliveryId,
    from: visibleFrom,
    fromName: parsed.mimeFromAddress ? parsed.mimeFromName || undefined : undefined,
    envelopeFrom,
    to: recipient,
    subject: parsed.subject || "(no subject)",
    text: parsed.text || "(no text content)",
    messageId: parsed.messageId,
    inReplyTo: parsed.inReplyTo,
    // Phase 3C.1: operator replies are correlated through In-Reply-To and
    // References, and Auto-Submitted mail (vacation replies, out-of-office)
    // is never acknowledged. Both are absent (so omitted from the JSON) when
    // the header is missing.
    references: parsed.references,
    autoSubmitted: parsed.autoSubmitted,
    occurredAt: receivedAt,
    attachments: parsed.attachments,
  };
}

/**
 * Dead-letter consumer. A delivery whose retries are exhausted is moved from
 * pending/ to dead/ (exact bytes, original metadata plus a reason) for an
 * operator. Nothing here delivers into the inbox, and the Queue message is
 * acknowledged only once the dead/ copy is confirmed; any failure leaves the
 * pending/ copy in place and retries.
 *
 * Only after that is the operator alert attempted. Its outcome never changes
 * the Queue message's: an unacknowledged alert is retried by the hourly run,
 * not by redelivering the dead letter. Once one alert in a batch finds the
 * tool unavailable, the rest of the batch leaves its alerts to that run too.
 */
async function processDeadLetterBatch(batch, env, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const bucket = env.INBOUND_SPOOL;
  let alertsDeferred = false;
  for (const msg of batch.messages) {
    try {
      const event = parseSpoolEvent(msg.body, env.SPOOL_BUCKET_NAME);
      if (!event.ok) {
        console.warn(`dead-letter: ignoring queue message ${msg.id}: ${event.reason}`);
        msg.ack();
        continue;
      }

      const object = await bucket.get(event.key);
      if (!object) {
        // Already delivered or dead-lettered (possibly by a racing
        // invocation): nothing left to preserve, and not an error.
        console.log(`dead-letter ${event.deliveryId}: no pending object (already delivered or dead-lettered); acknowledged`);
        msg.ack();
        continue;
      }

      const dead = await moveToDeadLetter(bucket, {
        key: event.key,
        deliveryId: event.deliveryId,
        raw: await object.arrayBuffer(),
        customMetadata: object.customMetadata,
        reason: "retries-exhausted",
      });
      console.error(`dead-letter ${event.deliveryId}: delivery retries exhausted; raw message preserved at ${dead.key}, operator attention required`);
      msg.ack();

      if (alertsDeferred) {
        console.warn(`dead-letter-alert ${event.deliveryId}: tool unavailable earlier in this batch; the hourly run will send the operator alert`);
      } else if ((await alertDeadLetter(bucket, env, dead, fetchImpl)) === "unavailable") {
        alertsDeferred = true;
      }
    } catch (error) {
      console.error(`dead-letter: attempt ${msg.attempts} could not preserve message: ${safeErrorMessage(error)}; pending copy kept, will retry`);
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}

// Guardrails on attachment extraction -- independent of MAX_BYTES, which
// only caps the raw message. A pathological multipart bomb (thousands of
// tiny parts, or deep nesting) could still be expensive to walk without
// these.
const MAX_MIME_DEPTH = 5;
const MAX_ATTACHMENT_PARTS = 10;
const MAX_ATTACHMENT_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * Minimal MIME parser: header block + a text/plain (preferred) or text/html
 * (stripped of tags) body, plus any attachment parts. Not a general-purpose
 * MIME library — good enough for typical inbound mail, deliberately simple
 * so it has no dependency to bundle into the Worker.
 *
 * Known limitation: the raw message is UTF-8-decoded once, in full, before
 * any MIME-aware splitting happens (see `buildInboundPayload` above). Base64
 * attachment bodies are pure ASCII and survive that losslessly -- true for
 * every mainstream mail client, which always base64-encodes binary
 * attachments -- but a non-compliant sender embedding raw 7bit/8bit binary
 * (no base64) would already have those bytes corrupted before this function
 * ever sees them. Fixing that means reworking the parser to operate on byte
 * offsets into the original ArrayBuffer instead of one decoded string, which
 * is a much bigger change than this is worth given how rare that case is.
 */
export function parseEmail(raw) {
  const headerEnd = raw.indexOf("\r\n\r\n");
  const splitAt = headerEnd === -1 ? raw.indexOf("\n\n") : headerEnd;
  const headerBlock = splitAt === -1 ? raw : raw.slice(0, splitAt);
  const body = splitAt === -1 ? "" : raw.slice(splitAt).replace(/^(\r\n|\n)+/, "");

  const headers = parseHeaders(headerBlock);
  const contentType = headers["content-type"] || "text/plain";

  const collected = { plainText: null, htmlText: null, attachments: [], attachmentBytes: 0 };
  walkPart({ headers, body, contentType }, collected, 0, false);

  let text = chooseBody(collected);
  if (text === null) text = body;
  text = normalizeWhitespace(stripQuotedReply(text));

  const mimeFrom = parseFromHeader(headers["from"]);

  return {
    subject: normalizeWhitespace(decodeHeaderValue(headers["subject"] || "")),
    messageId: headers["message-id"] || undefined,
    inReplyTo: headers["in-reply-to"] || undefined,
    references: headers["references"] || undefined,
    autoSubmitted: headers["auto-submitted"] || undefined,
    text,
    attachments: collected.attachments,
    mimeFromName: mimeFrom.name,
    mimeFromAddress: mimeFrom.address,
  };
}

/**
 * Picks which decoded part becomes the stored body. Plain text wins by
 * default (it's what the sender explicitly offered as the readable
 * fallback), UNLESS it looks like filler -- some marketing systems ship a
 * near-empty plain-text alternative (e.g. just "View this email in your
 * browser") next to a much richer HTML part. Deliberately simple: a short
 * plain part (<40 chars) sitting next to a much longer HTML-derived one
 * (3x+) is treated as filler and the HTML-derived text is used instead. No
 * fancier scoring than that.
 */
function chooseBody(collected) {
  const html = collected.htmlText !== null ? htmlToText(collected.htmlText) : null;
  const plain = collected.plainText !== null ? decodeEntities(collected.plainText) : null;
  if (plain === null) return html;
  if (html === null) return plain;
  const plainLen = plain.trim().length;
  const htmlLen = html.trim().length;
  if (plainLen < 40 && htmlLen > plainLen * 3) return html;
  return plain;
}

/**
 * Parses a MIME `From:` header into a display name and address, e.g.
 * `Kevin Smith <kevin@example.com>` -> { name: "Kevin Smith", address:
 * "kevin@example.com" }. Returns { name: null, address: null } when the
 * header is missing or doesn't contain anything that looks like a real
 * address -- callers must treat that as "no usable MIME sender" and fall
 * back to the envelope address, never store a null/invalid address.
 *
 * This is a claim taken from the message itself, not a verified identity --
 * nothing here checks SPF/DKIM/DMARC. Any sender can put any name and
 * address in this header.
 */
export function parseFromHeader(rawValue) {
  if (!rawValue) return { name: null, address: null };
  const decoded = decodeHeaderValue(rawValue).trim();

  // "Display Name <addr>" (the common case) -- angle brackets at the end.
  const match = decoded.match(/^(.*)<([^<>]+)>\s*$/);
  let name = null;
  let address = match ? match[2] : decoded;
  if (match) {
    name = match[1].trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
      name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    if (!name) name = null;
  }

  address = address.trim().replace(/^mailto:/i, "");
  if (!EMAIL_ADDRESS_RE.test(address)) return { name: null, address: null };
  return { name, address };
}

const EMAIL_ADDRESS_RE = /^[^\s<>@"]+@[^\s<>@]+\.[^\s<>@]+$/;

/**
 * Recursively walks a MIME part. Multipart containers (e.g. a top-level
 * multipart/mixed holding a nested multipart/alternative for the text plus
 * sibling attachment parts) are split on their boundary and each child is
 * walked in turn; leaf parts are classified as either text (collected into
 * `collected.plainText`/`htmlText`, first-one-wins like the original
 * single-level parser) or an attachment.
 */
function walkPart(part, collected, depth, parentIsMixed) {
  if (depth > MAX_MIME_DEPTH) return;
  const contentType = part.contentType || "text/plain";

  if (/multipart\//i.test(contentType)) {
    const boundaryMatch = contentType.match(/boundary="?([^";]+)"?/i);
    if (!boundaryMatch) return;
    const isMixed = /multipart\/mixed/i.test(contentType);
    const boundary = boundaryMatch[1];
    for (const chunk of part.body.split(`--${boundary}`)) {
      const trimmed = chunk.trim();
      if (!trimmed || trimmed === "--") continue;
      const headerEnd = chunk.indexOf("\r\n\r\n");
      const childSplitAt = headerEnd === -1 ? chunk.indexOf("\n\n") : headerEnd;
      if (childSplitAt === -1) continue;
      const childHeaders = parseHeaders(chunk.slice(0, childSplitAt));
      const childBody = chunk.slice(childSplitAt).replace(/^(\r\n|\n)+/, "");
      walkPart(
        { headers: childHeaders, body: childBody, contentType: childHeaders["content-type"] || "text/plain" },
        collected,
        depth + 1,
        isMixed,
      );
    }
    return;
  }

  const headers = part.headers;
  const disposition = headers["content-disposition"] || "";
  const dispositionType = disposition.split(";")[0].trim().toLowerCase();
  const filename = extractFilename(headers);
  const isTextPlain = /text\/plain/i.test(contentType);
  const isTextHtml = /text\/html/i.test(contentType);
  const isAttachment =
    dispositionType === "attachment" || !!filename || (parentIsMixed && !isTextPlain && !isTextHtml);

  if (isAttachment) {
    collectAttachment(headers, part.body, contentType, filename, collected);
    return;
  }

  // Trimmed defensively: a header value that landed on a folded continuation
  // line (`Content-Transfer-Encoding:\r\n quoted-printable`) picks up a
  // leading space from parseHeaders' line-joining, which would otherwise
  // fail this equality check silently and leave the part undecoded.
  const encoding = (headers["content-transfer-encoding"] || "").trim().toLowerCase();
  let decoded = part.body;
  if (encoding === "quoted-printable") decoded = decodeQuotedPrintable(decoded);
  if (encoding === "base64") {
    try {
      decoded = new TextDecoder("utf-8").decode(base64ToBytes(decoded.replace(/\s+/g, "")));
    } catch {
      // leave as-is if it does not decode cleanly
    }
  }
  if (isTextPlain && collected.plainText === null) collected.plainText = decoded;
  if (isTextHtml && collected.htmlText === null) collected.htmlText = decoded;
}

/** Pulls a filename out of Content-Disposition or, failing that, Content-Type's `name=`. */
function extractFilename(headers) {
  const disposition = headers["content-disposition"] || "";
  const contentType = headers["content-type"] || "";
  const match =
    disposition.match(/filename\*=(?:[^']*'[^']*')?"?([^";]+)"?/i) ||
    disposition.match(/filename="?([^";]+)"?/i) ||
    contentType.match(/name\*=(?:[^']*'[^']*')?"?([^";]+)"?/i) ||
    contentType.match(/name="?([^";]+)"?/i);
  if (!match) return null;
  try {
    return decodeHeaderValue(decodeURIComponent(match[1]));
  } catch {
    return decodeHeaderValue(match[1]);
  }
}

/**
 * Records an attachment part, enforcing count/size guardrails as it goes
 * (dropping anything past budget rather than failing the whole message).
 * Base64-encoded parts -- the common case for every real mail client -- are
 * forwarded as-is rather than decoded and re-encoded, which is cheaper and
 * avoids a decode/re-encode round-trip bug surface.
 */
function collectAttachment(headers, body, contentType, filename, collected) {
  if (collected.attachments.length >= MAX_ATTACHMENT_PARTS) return;

  const encoding = (headers["content-transfer-encoding"] || "").trim().toLowerCase();
  let base64;
  let sizeEstimate;
  if (encoding === "base64") {
    base64 = body.replace(/\s+/g, "");
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    sizeEstimate = Math.floor((base64.length * 3) / 4) - padding;
  } else if (encoding === "quoted-printable") {
    const bytes = quotedPrintableToBytes(body);
    base64 = bytesToBase64(bytes);
    sizeEstimate = bytes.length;
  } else {
    // 7bit/8bit/absent -- best-effort; see the known limitation documented
    // on parseEmail regarding non-base64 binary attachments.
    const bytes = new TextEncoder().encode(body);
    base64 = bytesToBase64(bytes);
    sizeEstimate = bytes.length;
  }

  if (collected.attachmentBytes + sizeEstimate > MAX_ATTACHMENT_TOTAL_BYTES) return;
  collected.attachmentBytes += sizeEstimate;
  collected.attachments.push({
    filename: filename || "attachment",
    contentType: contentType.split(";")[0].trim() || "application/octet-stream",
    contentBase64: base64,
  });
}

function base64ToBytes(base64) {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * Cuts a reply off where the sender's mail client starts quoting the
 * previous message, so the inbox shows only what the person actually wrote.
 *
 * Threading already groups the conversation (see threading.js), so the
 * quoted copy is redundant -- and for Outlook in particular it can contain a
 * Brevo click-tracking link from our own outbound HTML alternative, which
 * otherwise shows up as an ugly raw URL in what looks like the reply text.
 *
 * Matches the common client markers: Outlook's "From: ... Sent: ... To: ...
 * Subject: ..." block, Gmail/Apple Mail's "On <date>, <name> wrote:", and
 * classic ">"-prefixed quoting. Deliberately conservative -- the first line
 * that plausibly starts a quote wins, and everything from there on is
 * dropped. A false-positive cut (rare) loses only quoted text, never the
 * sender's own new content, since these markers appear after it.
 */
export function stripQuotedReply(text) {
  const lines = text.split(/\r?\n/);
  const quoteStart = lines.findIndex((line, i) => {
    const trimmed = line.trim();
    if (/^from:\s*.+/i.test(trimmed) && /^sent:\s*.+/i.test((lines[i + 1] || "").trim())) return true;
    if (/^on .+ wrote:\s*$/i.test(trimmed)) return true;
    // Gmail sometimes wraps the "On <date>, <name> wrote:" line at a
    // non-breaking space, splitting it across two lines. Checked as a joined
    // pair so the marker is still caught in its wrapped form.
    if (/^on .+/i.test(trimmed) && /wrote:\s*$/i.test((lines[i + 1] || "").trim())) return true;
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(trimmed)) return true;
    if (/^>/.test(trimmed)) return true;
    return false;
  });
  if (quoteStart === -1) return text;
  return lines.slice(0, quoteStart).join("\n").trim() || text;
}

function parseHeaders(block) {
  const lines = block.split(/\r?\n/);
  const headers = {};
  let currentKey = null;
  for (const line of lines) {
    if (/^\s/.test(line) && currentKey) {
      headers[currentKey] += " " + line.trim();
      continue;
    }
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    currentKey = line.slice(0, idx).trim().toLowerCase();
    headers[currentKey] = line.slice(idx + 1).trim();
  }
  return headers;
}

const ENCODED_WORD = /=\?([^?*]+)(?:\*[^?]*)?\?([BQ])\?([^?]*)\?=/gi;

function encodedWordBytes(encoding, text) {
  if (encoding.toUpperCase() === "B") return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  return quotedPrintableToBytes(text.replace(/_/g, " "));
}

function decodeBytes(charset, chunks) {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder(charset).decode(bytes);
}

/**
 * Decodes RFC 2047 encoded-words (=?charset?B?...?= / =?charset?Q?...?=).
 * Whitespace between two adjacent encoded-words is not part of the text
 * (RFC 2047 section 6.2); keeping it turned a folded "Unknown" into
 * "Unknow n". A character's bytes may also be split across adjacent words, so
 * each run of adjacent words in the same charset is decoded as one byte
 * sequence. A word that cannot be decoded keeps its raw payload, as before.
 */
export function decodeHeaderValue(value) {
  const pieces = [];
  let last = 0;
  for (const match of value.matchAll(ENCODED_WORD)) {
    const between = value.slice(last, match.index);
    const previous = pieces.at(-1);
    if (between && !(previous?.word && /^\s+$/.test(between))) pieces.push({ text: between });
    let bytes = null;
    try {
      bytes = encodedWordBytes(match[2], match[3]);
    } catch {
      bytes = null;
    }
    pieces.push(bytes ? { word: true, charset: match[1].toLowerCase(), bytes, raw: match[3] } : { text: match[3] });
    last = match.index + match[0].length;
  }
  if (last < value.length) pieces.push({ text: value.slice(last) });

  let out = "";
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    if (!piece.word) {
      out += piece.text;
      continue;
    }
    const run = [piece];
    while (pieces[i + 1]?.word && pieces[i + 1].charset === piece.charset) run.push(pieces[++i]);
    try {
      out += decodeBytes(piece.charset, run.map((word) => word.bytes));
    } catch {
      out += run.map((word) => word.raw).join("");
    }
  }
  return out;
}

/**
 * Decodes quoted-printable to raw bytes. Split out from `decodeQuotedPrintable`
 * so attachment extraction can get at the bytes directly (an attachment may
 * be quoted-printable-encoded binary, which must not be forced through a
 * UTF-8 decode) while text callers keep the original one-call behavior.
 */
function quotedPrintableToBytes(text) {
  const withoutSoftBreaks = text.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < withoutSoftBreaks.length; i += 1) {
    const char = withoutSoftBreaks[i];
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))) {
      bytes.push(parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Decodes quoted-printable to raw bytes first, then UTF-8-decodes once at the
 * end. A multi-byte UTF-8 character (an emoji, an accented letter) is several
 * `=XX` escapes in a row -- decoding each byte straight to a JS char via
 * `String.fromCharCode` treats every byte as its own Latin-1 code point and
 * corrupts anything outside ASCII, which also risks misplacing the line
 * breaks that `stripQuotedReply` depends on to find the "wrote:" marker.
 */
function decodeQuotedPrintable(text) {
  return new TextDecoder("utf-8").decode(quotedPrintableToBytes(text));
}

// Block-level elements get a line break on their way out -- readability, not
// layout fidelity. Order of the replacements below matters: structural tags
// (headings/list items/table cells) are turned into their text-equivalent
// spacing BEFORE the final catch-all tag strip, so their boundaries survive.
const BLOCK_CLOSE_TAGS = "(?:p|div|section|article|header|footer|table|thead|tbody|tfoot|blockquote|pre|ul|ol|form)";

/**
 * Converts an HTML email body into readable plain text. Not a layout
 * engine -- no attempt to reproduce visual positioning, just enough
 * structure (paragraphs, headings, list items, table cells, links) to stay
 * readable for a human and for Sam's analysis. Scripts/styles/comments and
 * elements explicitly marked hidden are dropped. Never used to render HTML
 * back to a user -- the result is plain text, stored and displayed as such.
 */
export function htmlToText(html) {
  let out = html;

  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<(script|style|head|noscript|template)[\s\S]*?<\/\1>/gi, "");
  // Best-effort removal of elements explicitly hidden from view (tracking
  // pixels, hidden preheader spacer text). Regex-based, so it is not
  // nesting-aware -- a hidden element containing another element of the same
  // tag name may leave a stray leftover tag, which the final catch-all strip
  // below still removes; worst case is a little hidden text leaking through,
  // never a security or correctness issue since the output is inert text.
  out = out.replace(
    /<(div|span|td)\b[^>]*\b(?:hidden(?:="[^"]*")?|style=(["'])[^"']*(?:display:\s*none|visibility:\s*hidden)[^"']*\2)[^>]*>[\s\S]*?<\/\1>/gi,
    "",
  );

  out = out.replace(/<h[1-6][^>]*>/gi, "\n\n").replace(/<\/h[1-6]>/gi, "\n\n");
  out = out.replace(/<li[^>]*>/gi, "\n- ").replace(/<\/li>/gi, "");
  out = out.replace(/<\/t[dh]>/gi, "  ").replace(/<tr[^>]*>/gi, "\n").replace(/<\/tr>/gi, "");
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/p>/gi, "\n\n");
  out = out.replace(new RegExp(`</${BLOCK_CLOSE_TAGS}>`, "gi"), "\n");
  // Links: keep the visible text AND the target. Sign-in / verification /
  // password-reset mail is usually a single button whose only payload is the
  // href, so dropping it left the message useless.
  out = out.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs, inner) => linkToText(attrs, inner));
  out = out.replace(/<\/?a\b[^>]*>/gi, "");

  out = out.replace(/<[^>]+>/g, "");
  out = decodeEntities(out);
  return out;
}

/**
 * Text for one `<a>` element, as a Markdown-style `[label](url)` the inbox
 * renders as a link showing only the label. Just `url` when the label is
 * empty (an image button) or already the URL, just the label when the target
 * is not an http(s)/mailto link (anchors, javascript:, tel:, ...).
 * Entities are left encoded here; htmlToText decodes the whole result once
 * at the end, so an `&amp;` in a query string is not decoded twice.
 */
function linkToText(attrs, inner) {
  const label = inner.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  const match = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const href = match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : "";
  if (!/^(?:https?:\/\/|mailto:)/i.test(href)) return label;
  const shown = decodeEntities(label);
  const target = decodeEntities(href);
  if (!label) return ` ${href} `;
  if (shown === target || shown === target.replace(/^mailto:/i, "")) return label;
  // Brackets in the label or whitespace/parens in the URL would end the
  // Markdown form early.
  const safeLabel = label.replace(/[\[\]]/g, "");
  const safeHref = href.replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
  return `[${safeLabel}](${safeHref})`;
}

// Common named entities seen in real-world newsletters, beyond the five
// XML-basic ones (amp/lt/gt/quot/apos). Deliberately not exhaustive -- an
// unrecognized named entity is left as-is rather than guessed at.
const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  // A literal ASCII space (U+0020), not U+00A0 -- a decoded non-breaking
  // space would survive normalizeWhitespace's `[ \t]` collapse untouched,
  // defeating the point for "&nbsp;&nbsp;&nbsp;" table-spacing runs.
  nbsp: "\u0020", bull: "•", middot: "·", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  mdash: "—", ndash: "–", trade: "™", reg: "®", copy: "©",
  deg: "°", times: "×", divide: "÷", minus: "−",
  euro: "€", pound: "£", cent: "¢", yen: "¥",
  laquo: "«", raquo: "»", dagger: "†", Dagger: "‡",
  permil: "‰", shy: "­",
};

/**
 * Decodes HTML entities: the common named set above, plus numeric decimal
 * (`&#8217;`) and hex (`&#x2019;`) references via String.fromCodePoint. An
 * entity that isn't recognized, or a numeric reference outside the valid
 * Unicode range, is left in the text unchanged rather than guessed at or
 * dropped.
 */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, ent) => {
    if (ent[0] === "#") {
      const isHex = ent[1] === "x" || ent[1] === "X";
      const codePoint = isHex ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, ent) ? NAMED_ENTITIES[ent] : match;
  });
}

/**
 * Normalizes pathological newsletter whitespace without collapsing the
 * message into one paragraph: line endings are unified, trailing
 * whitespace and repeated interior spaces/tabs on a line are collapsed
 * (the "hundreds of spaces from a table layout" case), and runs of 3+
 * consecutive blank lines are capped at one blank line. Intentional
 * paragraph/list breaks (a single blank line) are left alone.
 */
export function normalizeWhitespace(text) {
  let out = text.replace(/\r\n?/g, "\n");
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, ""))
    .join("\n");
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}
