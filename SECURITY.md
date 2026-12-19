# Security policy

Report suspected vulnerabilities privately through the repository's
**Security → Report a vulnerability** option. Include the affected version,
impact and enough detail to investigate. Use fictional messages, addresses and
attachments. Keep credentials, raw mail and database copies out of reports.
The latest release is the supported security baseline.

MailTandem is a single-operator application. Use HTTPS, limit access to the web
UI, rate-limit login at the reverse proxy, and restrict access to the host,
database, backups, R2 bucket and provider credentials. Treat the configured
Telegram account as an approval credential. Verify reviewed recipients, senders
and message contents before approving mail.

Incoming HTML is converted to text. The inbox escapes message content,
allows HTTP(S) and mailto links, and forces downloaded attachments to be
treated as files. There is no attachment malware scanner. Email From matches
are useful for operator notes and notification suppression and do not
authenticate the sender. AI output can be inaccurate or influenced by email
content. Operator approval remains mandatory for all customer mail.

See [deployment configuration](docs/configuration.md) and
[data flows](docs/architecture.md) for credentials and external processing.
