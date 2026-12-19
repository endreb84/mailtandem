# Architecture and data flows

```text
Email Routing → Email Worker → private R2 → delivery Queue → MailTandem → SQLite
                                  ↑               ↓
                       hourly reconciliation     dead-letter Queue → private R2

Browser review or Telegram Confirm Send → SQLite approval and claim → SMTP
                           OpenAI → assessment or proposal → operator review
```

The Worker stores raw mail before accepting it. It parses MIME and sends the
application an authenticated delivery. The app deduplicates by delivery ID
and then by Message-ID within the receiving mailbox. A positive acknowledgment
clears the pending spool copy. Reconciliation covers missed notifications.
Dead-lettered MIME remains available for operator investigation.

## Sending

Browser review creates an immutable draft from its From, To, subject, text
and attachments. The server requires the reviewed content hash and checks
the sender is still managed before the atomic send claim. The claim records
approval before any SMTP attempt. To edit, create and review a new draft.
Following a failure or interruption, inspect the audit status and provider
records before manually creating a replacement.

Telegram confirmations are bound to authenticated callbacks from the
configured user and private chat, the exact immutable revision, sender,
recipient and conversation state. The server rechecks the context before
processing the action, then uses the shared draft and send claim. Typed
Telegram text, AI output and inbound email cannot authorize customer mail.

If enabled, a separate internal notification transport sends briefings,
acknowledgments and operational alerts to the operator's configured notify
address. The Worker has no email forwarding or sending path.

## Where data goes

| Service | Data it processes |
| --- | --- |
| MailTandem and SQLite | Parsed inbound mail, attachments, thread state, analysis and proposals, drafts, approval evidence, operator notes, Telegram state and session token hashes. Application data and SQLite sidecars reside in the local data directory or Compose volume. |
| Cloudflare | Email Routing and the Worker see the envelope and full raw MIME. Private R2 retains raw pending and dead-letter copies plus delivery metadata. Queues carry object references. Worker logs include delivery IDs and operational status. |
| SMTP relay | Approved outbound mail and attachments, plus optional notifications to the configured operator. The relay sees sender, recipient and message contents. |
| OpenAI, when enabled | Trusted business context and selected message, thread or Telegram chat content and attachment metadata for analysis, drafting and revision. Attachment bytes are excluded. |
| Telegram, when enabled | Private chat messages, mail summaries and proposals, sender and recipient metadata, buttons, and full stored email text if requested. |

Treat the database, R2 bucket, local configuration and backups as sensitive
mail data. External services apply their own retention and access controls.
