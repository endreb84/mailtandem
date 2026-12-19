/** Strips anything credential-shaped before an error reaches a log or the DB. */
export function sanitizeError(error, maxLen = 300) {
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = raw
    .replace(/\bAUTH\s+(PLAIN|LOGIN|CRAM-MD5|XOAUTH2)\b[^\r\n]*/gi, "AUTH $1 [redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s:@/]+:[^\s@/]+@/gi, "$1://[redacted]@")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/]{24,}={0,2}\b/g, "[redacted]");
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}...` : sanitized;
}
