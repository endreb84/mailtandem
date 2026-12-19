// Display-only cleanup for stored inbound message bodies. Never writes back
// to the database -- for NEW mail, normalization already happens once in
// the Cloudflare Worker before storage (see worker/inbound.js), so running
// this again on already-clean text is a safe no-op. This exists so that
// OLDER messages, stored before that normalization existed, still render
// readably without rewriting their stored bytes (see server.js's use in
// GET /api/threads/:id).
//
// Keep these normalizers in sync with worker/inbound.js. The Worker is built
// and deployed independently of the app.

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  nbsp: " ", bull: "•", middot: "·", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  mdash: "\u2014", ndash: "\u2013", trade: "™", reg: "®", copy: "©",
  deg: "°", times: "×", divide: "÷", minus: "−",
  euro: "€", pound: "£", cent: "¢", yen: "¥",
  laquo: "«", raquo: "»", dagger: "†", Dagger: "‡",
  permil: "‰", shy: "­",
};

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

export function normalizeWhitespace(text) {
  let out = text.replace(/\r\n?/g, "\n");
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, ""))
    .join("\n");
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

/** Display-only cleanup applied to a stored message body at read time. */
export function normalizeForDisplay(text) {
  if (typeof text !== "string" || !text) return text;
  return normalizeWhitespace(decodeEntities(text));
}
