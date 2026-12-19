import { randomBytes, createHash } from "node:crypto";
import { db } from "./db.js";
export { hashPassword, verifyPassword } from "./password.js";

// Sliding window, not a fixed lifetime from login: touchSession() renews this
// on every authenticated request, so a tab left open and actively polling
// never hits a surprise mid-session expiry -- only a session genuinely
// unused for a full week (e.g. an abandoned/stolen cookie) actually expires.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

const credentialScope = sha256(JSON.stringify([
  (process.env.OPERATOR_USERNAME || "").trim(),
  process.env.OPERATOR_PASSWORD_HASH,
]));

export function issueSession() {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare(`INSERT INTO sessions (token_sha256, expires_at, credential_scope) VALUES (?, ?, ?)`).run(
    sha256(token),
    expiresAt,
    credentialScope,
  );
  return { token, expiresAt };
}

/**
 * Validates a session token and, if it's still valid, slides its expiry
 * forward by SESSION_TTL_MS -- this is what makes the session a rolling
 * window rather than a fixed lifetime. Returns the new expiresAt ISO string
 * (so the caller can also refresh the cookie's own Expires to match; the
 * cookie is a separate expiry the browser enforces on its own and doesn't
 * know about a DB-side renewal unless told), or null if the token is
 * missing, unknown, or already expired.
 */
export function touchSession(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = db
    .prepare(`SELECT expires_at FROM sessions WHERE token_sha256 = ? AND credential_scope = ?`)
    .get(sha256(token), credentialScope);
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) return null;

  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare(`UPDATE sessions SET expires_at = ? WHERE token_sha256 = ?`).run(expiresAt, sha256(token));
  return expiresAt;
}

export function revokeSession(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return;
  db.prepare(`DELETE FROM sessions WHERE token_sha256 = ?`).run(sha256(token));
}

export function pruneExpiredSessions() {
  db.prepare(`DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')
    OR credential_scope IS NOT ?`).run(credentialScope);
}

const COOKIE_NAME = "mailtandem_session";

export function setSessionCookie(res, token, expiresAt) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.MAILTANDEM_INSECURE_HTTP !== "true",
    sameSite: "strict",
    expires: new Date(expiresAt),
    path: "/",
  });
}

export function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  const expiresAt = touchSession(token);
  if (!expiresAt) {
    // A cookie that turned out invalid/expired is worth telling the user
    // about explicitly ("you were logged out") -- a request with no cookie
    // at all (first visit, or right after an intentional logout) isn't an
    // "expiry" and shouldn't claim to be one.
    const hadToken = Boolean(token);
    // req.path is relative to wherever this middleware is mounted (e.g. "/compose"
    // inside an app.use("/api", ...) mount, not "/api/compose"), so it can never
    // start with "/api/" here -- req.originalUrl is unaffected by mount depth and
    // always holds the full request path.
    if (req.originalUrl.startsWith("/api/")) {
      return res.status(401).json({ error: "unauthorized", expired: hadToken });
    }
    return res.redirect(hadToken ? "/login?expired=1" : "/login");
  }
  setSessionCookie(res, token, expiresAt);
  next();
}

export { COOKIE_NAME };
