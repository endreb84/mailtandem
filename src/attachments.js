import { db } from "./db.js";

/** Shared by inbound storage and the reply/compose send paths. */
export function insertAttachments(messageId, attachments) {
  if (!attachments || !attachments.length) return;
  const insert = db.prepare(
    `INSERT INTO attachments (message_id, filename, content_type, size_bytes, content)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const a of attachments) {
    insert.run(messageId, a.filename, a.contentType, a.sizeBytes, a.content);
  }
}
