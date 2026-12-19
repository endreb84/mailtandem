// Unit tests for the Cloudflare Email Worker's MIME parsing/normalization
// (worker/inbound.js). The Worker only exports its pure parsing functions
// (parseEmail, parseFromHeader, htmlToText, decodeEntities,
// normalizeWhitespace, stripQuotedReply, decodeHeaderValue) alongside its
// `default.email` handler -- Cloudflare's Workers runtime only ever calls
// the default export, so these extra named exports change nothing about
// what gets deployed; they just make the parser testable in plain Node
// without a Workers runtime.
//
// Fixtures below are modeled on real newsletter/cold-outreach structures
// (confirmed against the live mailtandem inbox during discovery), not
// copied from any real message -- no real sender content or secrets here.
import { test } from "node:test";
import assert from "node:assert/strict";
import emailWorker from "../worker/inbound.js";
import {
  parseEmail,
  parseFromHeader,
  htmlToText,
  decodeEntities,
  normalizeWhitespace,
  stripQuotedReply,
  decodeHeaderValue,
  buildInboundPayload,
} from "../worker/inbound.js";

const CRLF = "\r\n";

test("the Email Worker rejects an oversized message before consuming its raw stream", async () => {
  let rawWasRead = false;
  let rejection = null;
  const message = {
    from: "sender@example.com",
    to: "info@studio.example.test",
    rawSize: 16 * 1024 * 1024,
    get raw() {
      rawWasRead = true;
      throw new Error("oversized raw stream must not be read");
    },
    setReject(reason) {
      rejection = reason;
    },
  };

  await emailWorker.email(message, { MANAGED_ADDRESSES: "info@studio.example.test" }, {});
  assert.equal(rejection, "message too large");
  assert.equal(rawWasRead, false);
});

function mime({ headers, body }) {
  return Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join(CRLF) + CRLF + CRLF + body;
}

// --- 1. SES-style envelope vs. MIME From --------------------------------

test("parseEmail extracts the MIME From display name + address separately from any envelope concern", () => {
  const raw = mime({
    headers: {
      From: "Kevin Smith <kevin@example.com>",
      To: "info@studio.example.test",
      Subject: "Hello",
      "Content-Type": "text/plain; charset=utf-8",
    },
    body: "Hi there",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.mimeFromName, "Kevin Smith");
  assert.equal(parsed.mimeFromAddress, "kevin@example.com");
});

test("parseFromHeader falls back to no usable sender when the header has nothing address-shaped", () => {
  assert.deepEqual(parseFromHeader("Not An Address At All"), { name: null, address: null });
  assert.deepEqual(parseFromHeader(""), { name: null, address: null });
  assert.deepEqual(parseFromHeader(undefined), { name: null, address: null });
});

test("parseFromHeader handles a bare address with no display name", () => {
  const r = parseFromHeader("kevin@example.com");
  assert.equal(r.name, null);
  assert.equal(r.address, "kevin@example.com");
});

test("parseFromHeader unquotes a quoted display name containing a comma", () => {
  const r = parseFromHeader('"Smith, Kevin" <kevin@example.com>');
  assert.equal(r.name, "Smith, Kevin");
  assert.equal(r.address, "kevin@example.com");
});

test("parseFromHeader decodes an RFC 2047 encoded display name", () => {
  const r = parseFromHeader("=?UTF-8?B?SsO2cmc=?= <jorg@example.com>");
  assert.equal(r.name, "Jörg");
  assert.equal(r.address, "jorg@example.com");
});

// --- 2/3. multipart/alternative and HTML-only marketing email -----------

test("multipart/alternative: a genuinely useful plain-text part is preferred and read cleanly", () => {
  const boundary = "BOUNDARY1";
  const raw = mime({
    headers: {
      From: "Newsletter <news@example.com>",
      Subject: "Weekly update",
      "Content-Type": `multipart/alternative; boundary="${boundary}"`,
    },
    body:
      `--${boundary}${CRLF}Content-Type: text/plain${CRLF}${CRLF}` +
      `Hello,${CRLF}${CRLF}This week we shipped three things.${CRLF}${CRLF}Thanks,${CRLF}The Team${CRLF}` +
      `--${boundary}${CRLF}Content-Type: text/html${CRLF}${CRLF}` +
      `<p>Hello,</p><p>This week we shipped <b>three</b> things.</p>${CRLF}` +
      `--${boundary}--`,
  });
  const parsed = parseEmail(raw);
  assert.match(parsed.text, /Hello,/);
  assert.match(parsed.text, /This week we shipped three things\./);
  assert.doesNotMatch(parsed.text, /<p>|<b>/);
});

test("HTML-only marketing email: paragraphs/headings/lists survive, scripts/styles/tracking do not", () => {
  const boundary = "BOUNDARY2";
  const html = [
    "<html><head><style>.x{color:red}</style></head><body>",
    "<script>trackOpen('abc123')</script>",
    "<h1>Big Announcement</h1>",
    "<p>We just launched a new feature.</p>",
    "<ul><li>Faster search</li><li>Dark mode</li></ul>",
    '<img src="https://track.example.com/pixel.gif" width="1" height="1">',
    '<a href="https://example.com/go">Read more</a>',
    "</body></html>",
  ].join("");
  const raw = mime({
    headers: { From: "Marketing <hello@example.com>", "Content-Type": `multipart/alternative; boundary="${boundary}"` },
    body: `--${boundary}${CRLF}Content-Type: text/html${CRLF}${CRLF}${html}${CRLF}--${boundary}--`,
  });
  const parsed = parseEmail(raw);
  assert.match(parsed.text, /Big Announcement/);
  assert.match(parsed.text, /We just launched a new feature\./);
  assert.match(parsed.text, /- Faster search/);
  assert.match(parsed.text, /- Dark mode/);
  assert.match(parsed.text, /Read more/);
  assert.doesNotMatch(parsed.text, /trackOpen|<script|<style|color:red/);
});

test("a short filler plain-text alternative next to a much richer HTML part uses the HTML-derived text instead", () => {
  const boundary = "BOUNDARY3";
  const raw = mime({
    headers: { From: "Newsletter <news@example.com>", "Content-Type": `multipart/alternative; boundary="${boundary}"` },
    body:
      `--${boundary}${CRLF}Content-Type: text/plain${CRLF}${CRLF}View this email in your browser.${CRLF}` +
      `--${boundary}${CRLF}Content-Type: text/html${CRLF}${CRLF}` +
      `<p>Here is the actual newsletter content, with several full sentences describing this week's product update in detail.</p>${CRLF}` +
      `--${boundary}--`,
  });
  const parsed = parseEmail(raw);
  assert.match(parsed.text, /actual newsletter content/);
});

// --- 4. HTML entities -----------------------------------------------------

test("decodeEntities handles named, decimal, and hex entities, and leaves unknown ones alone", () => {
  assert.equal(decodeEntities("Tom &amp; Jerry"), "Tom & Jerry");
  assert.equal(decodeEntities("caf&#233;"), "café");
  assert.equal(decodeEntities("caf&#xe9;"), "café");
  assert.equal(decodeEntities("&nbsp;&nbsp;padded"), "  padded");
  assert.equal(decodeEntities("Rock &amp; Roll &mdash; Live"), "Rock & Roll — Live");
  assert.equal(decodeEntities("&notarealentity;"), "&notarealentity;");
});

test("a literal HTML entity baked into a plain-text part (a sender's own badly-generated plain alternative) is still decoded", () => {
  const raw = mime({
    headers: { From: "corp@example.com", "Content-Type": "text/plain" },
    body: "Business Integrity &amp; Policy Enforcement",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "Business Integrity & Policy Enforcement");
});

// --- 5/6. quoted-printable / base64 body decoding -------------------------

test("quoted-printable UTF-8 (including a soft line break mid-character) decodes correctly", () => {
  const raw = mime({
    headers: { From: "a@example.com", "Content-Type": "text/plain; charset=utf-8", "Content-Transfer-Encoding": "quoted-printable" },
    // "Hi there! 👋" with a soft break inserted inside the word "there"
    body: "Hi the=\r\nre! =F0=9F=91=8B",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "Hi there! \u{1F44B}");
});

test("a folded (line-wrapped) Content-Transfer-Encoding header still decodes -- regression test for the header-folding bug", () => {
  const raw = [
    "From: a@example.com",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding:",
    " quoted-printable",
    "",
    "Caf=C3=A9",
  ].join(CRLF);
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "Café");
});

test("base64 text body decodes correctly", () => {
  const raw = mime({
    headers: { From: "a@example.com", "Content-Type": "text/plain; charset=utf-8", "Content-Transfer-Encoding": "base64" },
    body: Buffer.from("Hello from base64 — with an em dash.", "utf-8").toString("base64"),
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "Hello from base64 — with an em dash.");
});

// --- 7. RFC 2047 encoded subject -------------------------------------------

test("RFC 2047 encoded Subject decodes correctly", () => {
  const raw = mime({
    headers: { From: "a@example.com", Subject: "=?UTF-8?B?TmV3IGZlYXR1cmUg8J+agA==?=" },
    body: "hi",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.subject, "New feature \u{1F680}");
});

test("decodeHeaderValue decodes a quoted-printable-style RFC 2047 word", () => {
  assert.equal(decodeHeaderValue("=?UTF-8?Q?Caf=C3=A9_update?="), "Café update");
});

test("adjacent encoded-words join without the whitespace between them (RFC 2047 6.2)", () => {
  // The production case: Gmail split "Unknown" across two words and folded the header.
  assert.equal(decodeHeaderValue("Re: =?UTF-8?B?VW5rbm93?= =?UTF-8?B?bg==?= sender"), "Re: Unknown sender");
  assert.equal(decodeHeaderValue("=?UTF-8?Q?Native_Window?=\r\n =?UTF-8?Q?s_11?="), "Native Windows 11");
  // Whitespace next to ordinary text is real and stays.
  assert.equal(decodeHeaderValue("=?UTF-8?B?QQ==?= and =?UTF-8?B?Qg==?="), "A and B");
  assert.equal(decodeHeaderValue("Hello =?UTF-8?Q?W=C3=B6rld?= again"), "Hello Wörld again");
});

test("a character split across adjacent encoded-words decodes intact; other charsets are honoured", () => {
  // "Café" with the two bytes of "é" (C3 A9) in different words.
  assert.equal(decodeHeaderValue("=?UTF-8?B?Q2Fmww==?= =?UTF-8?B?qQ==?="), "Café");
  assert.equal(decodeHeaderValue("=?ISO-8859-1?Q?Caf=E9?="), "Café");
  assert.equal(decodeHeaderValue("=?utf-8*en?Q?Hi?="), "Hi", "RFC 2231 language suffix is ignored");
  // An undecodable word keeps its raw payload, and plain headers pass through.
  assert.equal(decodeHeaderValue("=?x-unknown-charset?Q?abc?="), "abc");
  assert.equal(decodeHeaderValue("Plain subject"), "Plain subject");
});

test("a folded, encoded subject is parsed back to one clean line", () => {
  const raw = mime({
    headers: { From: "a@example.com", Subject: "=?UTF-8?Q?saw_Field_Ledger_=E2=80=93_Native_Window?=\r\n =?UTF-8?Q?s_11_AI?=" },
    body: "hi",
  });
  assert.equal(parseEmail(raw).subject, "saw Field Ledger \u2013 Native Windows 11 AI");
});

// --- 8/9. whitespace / blank-line normalization ----------------------------

test("excessive HTML table whitespace collapses to readable text", () => {
  const html =
    "<table><tr><td>   \r\n   </td></tr></table>" +
    "<p>Hi there!</p>" +
    "<table><tr><td>Col1</td><td>Col2</td></tr></table>";
  const text = htmlToText(html);
  const normalized = normalizeWhitespace(text);
  assert.doesNotMatch(normalized, /   /); // no 3+ space runs
  assert.match(normalized, /Hi there!/);
  assert.match(normalized, /Col1 {1,2}Col2/);
});

test("normalizeWhitespace caps runs of blank lines at one, and unifies CRLF/CR", () => {
  const input = "Para one.\r\n\r\n\r\n\r\n\r\nPara two.\rPara three.\n\n\n\nPara four.";
  const out = normalizeWhitespace(input);
  assert.equal(out, "Para one.\n\nPara two.\nPara three.\n\nPara four.");
});

test("normalizeWhitespace preserves a single intentional blank line between paragraphs (does not collapse to one paragraph)", () => {
  const out = normalizeWhitespace("First paragraph.\n\nSecond paragraph.");
  assert.equal(out, "First paragraph.\n\nSecond paragraph.");
});

// --- links survive HTML-to-text ----------------------------------------------

test("htmlToText keeps the href of a button-only sign-in email", () => {
  const html =
    '<p>Click the button below to finish signing in.</p>' +
    '<table><tr><td><a href="https://console.example.com/magic?token=abc&amp;next=%2Fhome" style="x">Sign in</a></td></tr></table>';
  const text = normalizeWhitespace(htmlToText(html));
  assert.match(text, /\[Sign in\]\(https:\/\/console\.example\.com\/magic\?token=abc&next=%2Fhome\)/);
});

test("htmlToText link forms: image button, URL label, single quotes, unquoted, unsafe schemes", () => {
  assert.equal(
    normalizeWhitespace(htmlToText('<a href="https://e.com/v"><img src="x.png" alt="Verify"></a>')),
    "https://e.com/v",
  );
  assert.equal(normalizeWhitespace(htmlToText('<a href="https://e.com/v">https://e.com/v</a>')), "https://e.com/v");
  assert.equal(normalizeWhitespace(htmlToText("<a href='https://e.com/v'>Go</a>")), "[Go](https://e.com/v)");
  assert.equal(normalizeWhitespace(htmlToText("<a href=https://e.com/v>Go</a>")), "[Go](https://e.com/v)");
  assert.equal(normalizeWhitespace(htmlToText('<a href="mailto:a@e.com">a@e.com</a>')), "a@e.com");
  assert.equal(normalizeWhitespace(htmlToText('<a href="javascript:alert(1)">Click</a>')), "Click");
  assert.equal(normalizeWhitespace(htmlToText('<a href="#top">Top</a>')), "Top");
  assert.equal(
    normalizeWhitespace(htmlToText('<a href="https://evil.example/x">https://bank.example</a>')),
    "[https://bank.example](https://evil.example/x)",
  );
});

// --- 10. Unicode / emoji ----------------------------------------------------

test("Unicode and emoji in a plain UTF-8 body are preserved as-is", () => {
  const raw = mime({
    headers: { From: "a@example.com", "Content-Type": "text/plain; charset=utf-8" },
    body: "Café — \u{1F680} 日本語",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "Café — \u{1F680} 日本語");
});

// --- 11. malicious HTML stays inert plain text ------------------------------

test("malicious HTML (script, event handler, iframe) is stripped down to inert text with no markup surviving", () => {
  const html =
    "<script>alert('xss')</script>" +
    "<img src=x onerror=\"alert('xss')\">" +
    "<iframe src=\"javascript:alert(1)\"></iframe>" +
    "<p onclick=\"alert('xss')\">Click me for a prize</p>";
  const text = htmlToText(html);
  assert.doesNotMatch(text, /<script|<iframe|onerror|onclick|javascript:/i);
  assert.match(text, /Click me for a prize/);
});

// --- 12. attachments (behavior unchanged) -----------------------------------

test("a base64 attachment part is preserved and not treated as body text", () => {
  const boundary = "BOUNDARY4";
  const fakePdfBytes = Buffer.from("%PDF-1.4 fake pdf bytes");
  const raw = mime({
    headers: { From: "a@example.com", "Content-Type": `multipart/mixed; boundary="${boundary}"` },
    body:
      `--${boundary}${CRLF}Content-Type: text/plain${CRLF}${CRLF}See attached.${CRLF}` +
      `--${boundary}${CRLF}Content-Type: application/pdf; name="doc.pdf"${CRLF}` +
      `Content-Disposition: attachment; filename="doc.pdf"${CRLF}` +
      `Content-Transfer-Encoding: base64${CRLF}${CRLF}` +
      `${fakePdfBytes.toString("base64")}${CRLF}--${boundary}--`,
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.text, "See attached.");
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, "doc.pdf");
  assert.equal(Buffer.from(parsed.attachments[0].contentBase64, "base64").toString(), fakePdfBytes.toString());
});

// --- 13. Message-ID / In-Reply-To preserved ---------------------------------

test("Message-ID and In-Reply-To headers are preserved verbatim", () => {
  const raw = mime({
    headers: {
      From: "a@example.com",
      "Message-ID": "<abc123@example.com>",
      "In-Reply-To": "<earlier456@example.com>",
    },
    body: "hi",
  });
  const parsed = parseEmail(raw);
  assert.equal(parsed.messageId, "<abc123@example.com>");
  assert.equal(parsed.inReplyTo, "<earlier456@example.com>");
});

// --- reply-quote stripping still works alongside the new normalization -----

test("stripQuotedReply still cuts an Outlook-style quoted block before normalization runs", () => {
  const text = "My reply text.\r\n\r\nFrom: Someone\r\nSent: Monday\r\nTo: info@studio.example.test\r\nSubject: Re: hi\r\n\r\nOriginal message body.";
  assert.equal(stripQuotedReply(text), "My reply text.");
});

// --- Phase 3C.1: reply-thread and auto-submission headers ------------------------

test("parseEmail keeps In-Reply-To, a folded multi-id References header, and Auto-Submitted", () => {
  const raw = [
    "From: Operator <operator@example.test>",
    "To: sam@studio.example.test",
    "Subject: Re: [Sam] Quote",
    "Message-ID: <reply-2@mail.example.test>",
    "In-Reply-To: <sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>",
    "References: <root@mail.example.test>",
    " <sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>",
    "Auto-Submitted: auto-replied",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Noted.",
  ].join(CRLF);
  const parsed = parseEmail(raw);
  assert.equal(parsed.inReplyTo, "<sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>");
  assert.equal(parsed.references, "<root@mail.example.test> <sam-notify-11111111-2222-4333-8444-555555555555@studio.example.test>");
  assert.equal(parsed.autoSubmitted, "auto-replied");
});

test("the delivery payload carries references and autoSubmitted only when the headers exist", () => {
  const meta = { deliveryId: "6f1c1f0a-8a2d-4a4e-9b8e-1a2b3c4d5e6f", recipient: "sam@studio.example.test", envelopeFrom: "operator@example.test", receivedAt: "2026-09-16T10:00:00.000Z" };
  const withHeaders = buildInboundPayload(
    new TextEncoder().encode(["From: operator@example.test", "References: <a@x.test> <b@x.test>", "Auto-Submitted: no", "", "hi"].join(CRLF)),
    meta,
  );
  assert.equal(withHeaders.references, "<a@x.test> <b@x.test>");
  assert.equal(withHeaders.autoSubmitted, "no");

  const without = JSON.parse(JSON.stringify(buildInboundPayload(new TextEncoder().encode(["From: a@x.test", "", "hi"].join(CRLF)), meta)));
  assert.ok(!("references" in without));
  assert.ok(!("autoSubmitted" in without));
});
