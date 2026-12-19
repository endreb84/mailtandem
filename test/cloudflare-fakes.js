export const SPOOL_BUCKET_NAME = "replace-with-spool-bucket";
export const DELIVERY_QUEUE_NAME = "replace-with-delivery-queue";
export const DEAD_LETTER_QUEUE_NAME = "replace-with-dead-letter-queue";
export const WORKER_RESOURCES = { SPOOL_BUCKET_NAME, DELIVERY_QUEUE_NAME, DEAD_LETTER_QUEUE_NAME };

// In-memory stand-ins for the Cloudflare runtime objects the Email Worker
// touches (worker/inbound.js): an R2 bucket binding, a Queue producer
// binding, the Email Workers message, Queue messages/batches, and R2
// event-notification bodies. They model only documented behavior the tests
// depend on -- R2 get()/head() return null for a missing key, put() rejects
// a sha256 mismatch, list() pages with truncated/cursor, sendBatch() takes at
// most 100 messages, a Queue message's first ack()/retry() call wins -- so no
// live Cloudflare resource is ever needed. Contains no tests of its own.
import { createHash } from "node:crypto";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export class FakeR2Bucket {
  constructor() {
    this.objects = new Map();
    this.ops = [];
    this.listCalls = [];
    // Failure injection. failPut/failHead receive the key being accessed.
    this.failPut = () => false;
    this.failHead = () => false;
    this.failGet = false;
    this.failDelete = false;
    this.failList = false;
    // Upcoming puts that store the object but then throw, as if R2's success
    // response were lost on the way back.
    this.lostPutResponses = 0;
    // R2 may return fewer objects per list() page than requested; tests lower
    // this to exercise pagination.
    this.maxListPageSize = 1000;
  }

  async put(key, value, options = {}) {
    this.ops.push(["put", key]);
    if (this.failPut(key)) throw new Error("simulated R2 put failure");
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value.slice(0)) : new Uint8Array(value);
    if (options.sha256 && options.sha256 !== sha256(bytes)) throw new Error("simulated R2 checksum mismatch");
    this.objects.set(key, {
      bytes,
      customMetadata: { ...(options.customMetadata || {}) },
      httpMetadata: { ...(options.httpMetadata || {}) },
      uploaded: new Date(),
    });
    if (this.lostPutResponses > 0) {
      this.lostPutResponses -= 1;
      throw new Error("simulated lost R2 put response");
    }
    return this.describe(key);
  }

  async head(key) {
    this.ops.push(["head", key]);
    if (this.failHead(key)) throw new Error("simulated R2 head failure");
    return this.objects.has(key) ? this.describe(key) : null;
  }

  async get(key) {
    this.ops.push(["get", key]);
    if (this.failGet) throw new Error("simulated R2 get failure");
    if (!this.objects.has(key)) return null;
    const { bytes } = this.objects.get(key);
    return { ...this.describe(key), arrayBuffer: async () => bytes.slice().buffer };
  }

  /** Like R2, accepts one key or an array of keys. */
  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.ops.push(["delete", key]);
    if (this.failDelete) throw new Error("simulated R2 delete failure");
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  /** Lexicographic, prefix-filtered, paginated; no metadata unless `include` asks for it. */
  async list({ prefix = "", limit = 1000, cursor, include = [] } = {}) {
    this.ops.push(["list", prefix]);
    this.listCalls.push({ prefix, limit, cursor });
    if (this.failList) throw new Error("simulated R2 list failure");
    const keys = this.keys(prefix).sort();
    const start = cursor === undefined ? 0 : Number(cursor);
    const end = Math.min(start + Math.min(limit, this.maxListPageSize), keys.length);
    const truncated = end < keys.length;
    return {
      objects: keys.slice(start, end).map((key) => {
        const { customMetadata, httpMetadata, ...rest } = this.describe(key);
        return {
          ...rest,
          ...(include.includes("customMetadata") ? { customMetadata } : {}),
          ...(include.includes("httpMetadata") ? { httpMetadata } : {}),
        };
      }),
      truncated,
      ...(truncated ? { cursor: String(end) } : {}),
      delimitedPrefixes: [],
    };
  }

  describe(key) {
    const object = this.objects.get(key);
    return {
      key,
      size: object.bytes.byteLength,
      uploaded: object.uploaded,
      customMetadata: { ...object.customMetadata },
      httpMetadata: { ...object.httpMetadata },
    };
  }

  keys(prefix = "") {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }

  count(op) {
    return this.ops.filter(([o]) => o === op).length;
  }

  opIndex(op, key) {
    return this.ops.findIndex(([o, k]) => o === op && k === key);
  }
}

/** A Queue producer binding that records what was sent. */
export class FakeQueueProducer {
  constructor() {
    this.sent = [];
    this.batches = [];
    this.failSend = false;
  }

  async send(body, options = {}) {
    await this.sendBatch([{ body, ...options }]);
  }

  async sendBatch(messages) {
    const list = [...messages];
    if (this.failSend) throw new Error("simulated Queue send failure");
    if (list.length > 100) throw new Error("sendBatch accepts at most 100 messages");
    if (JSON.stringify(list.map((m) => m.body)).length > 256 * 1024) throw new Error("sendBatch payload over 256 KB");
    this.batches.push(list.length);
    for (const message of list) this.sent.push({ ...message, body: structuredClone(message.body) });
  }
}

/** An Email Workers ForwardableEmailMessage whose raw stream counts its reads. */
export function fakeEmailMessage({ to = "info@studio.example.test", from = "bounce-123@mailer.example.com", raw, rawSize } = {}) {
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
  return {
    from,
    to,
    rawSize: rawSize ?? bytes.byteLength,
    rawReads: 0,
    rejection: null,
    forwarded: [],
    forwardError: null,
    onForward: null,
    get raw() {
      this.rawReads += 1;
      return new Response(bytes).body;
    },
    setReject(reason) {
      this.rejection = reason;
    },
    async forward(address) {
      this.forwarded.push(address);
      if (this.onForward) this.onForward(address);
      if (this.forwardError) throw this.forwardError;
    },
  };
}

let queueMessageSeq = 0;

export function queueMessage(body, { attempts = 1 } = {}) {
  queueMessageSeq += 1;
  return {
    id: `queue-message-${queueMessageSeq}`,
    timestamp: new Date(),
    body,
    attempts,
    outcome: null,
    delaySeconds: undefined,
    ack() {
      if (this.outcome === null) this.outcome = "ack";
    },
    retry(options = {}) {
      if (this.outcome !== null) return;
      this.outcome = "retry";
      this.delaySeconds = options.delaySeconds;
    },
  };
}

export function batchOf(queue, messages) {
  return {
    queue,
    messages,
    ackAll() {
      for (const m of messages) m.ack();
    },
    retryAll(options) {
      for (const m of messages) m.retry(options);
    },
  };
}

/** Body of an R2 event notification, in the documented shape. */
export function r2Event(key, { bucket = SPOOL_BUCKET_NAME, action = "PutObject" } = {}) {
  return {
    account: "test-account",
    action,
    bucket,
    object: { key, size: 1, eTag: "test-etag" },
    eventTime: new Date().toISOString(),
  };
}

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
