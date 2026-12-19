# MailTandem

**One inbox for your projects, businesses and domains. Self-hosted, AI-assisted, and always under your control.**

An open-source project by [Bedini Labs](https://bedinilabs.com).

Managing email across several domains can get expensive surprisingly quickly. Every new project may need its own addresses for support, sales and general inquiries. Traditional hosted email services can charge per mailbox or user, while juggling separate inboxes makes it harder to keep up with conversations.

MailTandem offers a different approach: receive mail through Cloudflare, bring your addresses together in one self-hosted web inbox, and send through your preferred SMTP provider. Add an AI assistant to help you keep track of what matters, prepare responses and manage correspondence from Telegram.

There is no MailTandem subscription or per-mailbox licensing fee. The application is open source under the MIT license. You bring your own server, domains and services, and pay for those according to their respective plans and usage.

![MailTandem inbox with correspondence redacted](docs/images/mailtandem-inbox-redacted.png)

*Privacy-redacted view of the interface, based on the original working installation.*

## Who is it for?

- Independent developers and founders managing several products or websites.
- Freelancers and small studios with multiple business email addresses.
- Self-hosting enthusiasts who want control over their email workspace without running a full inbound mail server.
- Anyone who wants AI help with correspondence without letting an agent send emails on their behalf without approval.

MailTandem is designed for **one operator** managing multiple mailboxes, rather than a multi-user hosted email service.

## What you can do

- **Bring your addresses together.** Manage mailboxes across one or more domains in a single web inbox, with conversations grouped by mailbox, search and attachments.
- **Receive email without operating an inbound SMTP server.** Cloudflare Email Routing and an Email Worker deliver messages to your installation.
- **Send from your own addresses.** Connect an SMTP relay of your choice, such as Brevo, and use your verified sender identities.
- **Give email an AI assistant.** Connect OpenAI to summarize incoming messages, assess whether a reply may be useful, and suggest drafts using configurable business context.
- **Manage correspondence from Telegram.** Optionally receive briefings, ask for a new email or follow-up, request revisions, and review and confirm the exact message to send from a private chat.
- **Keep control of outgoing email.** Customer-facing emails require explicit human approval. AI-generated text, incoming messages and ordinary Telegram chat messages cannot authorize a send.
- **Host your own mail workspace.** Conversations, drafts, approval records and attachments are stored in SQLite on your own infrastructure.

## How it works

```text
Incoming email
      |
Cloudflare Email Routing
      |
Email Worker + R2 + Queues
      |
MailTandem (your server) ---- SQLite
      |
      +---- Web inbox
      |
      +---- OpenAI assistant (optional)
      |
      +---- Telegram (optional)
      |
Human review and confirmation
      |
Your SMTP provider
      |
Outgoing email
```

Cloudflare temporarily stores incoming messages in a private R2 bucket and queues delivery to your server. Retries, reconciliation and dead-letter storage help protect against temporary outages and allow failed deliveries to be investigated.

MailTandem is not a traditional standalone mail server: it provides the inbox, storage and assistant, while Cloudflare handles incoming mail and your SMTP provider handles outgoing delivery.

## What you need

| Requirement | Purpose |
| --- | --- |
| Your own domain(s) | The email addresses you want to manage. |
| Cloudflare account | Email Routing for each receiving domain, an Email Worker, a private R2 bucket and delivery/dead-letter queues. |
| A server or VPS | Hosts the MailTandem application and its SQLite database. |
| Docker with Compose 2.30+ | Recommended deployment method. Native installation with Node.js 24 is also documented. |
| HTTPS reverse proxy | Required for a network-accessible deployment; configure login rate limiting and secure cookies. |
| SMTP service | Required to send email. Use Brevo or another compatible relay that supports TLS and authorizes your sender addresses. |
| OpenAI API key | Optional. Enables AI analysis, drafting and revisions. |
| Telegram bot and private chat | Optional. Enables notifications, conversational assistance and human-controlled sending from Telegram. AI-assisted drafting also requires OpenAI. |

You can explore the web inbox locally without enabling the external integrations.

Cloudflare, SMTP, hosting, domains and OpenAI may have their own charges or usage limits. Check provider plans for your expected volume. Before changing MX records, review the impact on any existing email service. Each domain must be configured for inbound routing, and each outbound sender must be authorized by the SMTP provider.

## Getting started

### 1. Download and configure

Use Docker with Compose 2.30 or later. Compose defaults to the prebuilt
`ghcr.io/endreb84/mailtandem:1.0.0` image. See the [MailTandem container package](https://github.com/endreb84/mailtandem/pkgs/container/mailtandem) for published tags.
The credential commands use Bash and OpenSSL.

```bash
git clone --branch v1.0.0 https://github.com/endreb84/mailtandem.git
cd mailtandem

umask 077
cp .env.example mailtandem.env
docker compose pull
read -r -s -p 'Operator password: ' password
printf '\n'
password_hash=$(printf '%s' "$password" | docker compose run --rm --no-deps -T mailtandem node src/hash-password.js)
unset password
printf '\nOPERATOR_PASSWORD_HASH=%s\nINBOUND_API_TOKEN=%s\n' "$password_hash" "$(openssl rand -hex 32)" >> mailtandem.env
unset password_hash
```

Edit `mailtandem.env` and set `OPERATOR_USERNAME`, `MANAGED_ADDRESSES` and `MAIL_AGENT_ADDRESS`. The assistant address must be one of your managed addresses.

For a **local evaluation only**, use fictional addresses such as `support@studio.example.test` and `assistant@studio.example.test`, set `MAILTANDEM_INSECURE_HTTP=true`, and leave integrations disabled. Never use insecure HTTP for a network-accessible deployment.

### 2. Start MailTandem

```bash
docker compose up -d --wait
```

For a local evaluation, open [the local inbox](http://127.0.0.1:3400).
For a network-accessible installation, open the HTTPS URL you set up in the
next step.

The Compose project stores the database and attachments in the
`mailtandem-data` named volume. Keep the same installation directory and
Compose project name when upgrading, and follow the
[backup and upgrade instructions](docs/operations.md).

### 3. Connect your services

For a working email installation, follow the guides below to configure HTTPS, your mailbox addresses, Cloudflare and SMTP. OpenAI and Telegram can be enabled whenever you need them.

| Guide | What it covers |
| --- | --- |
| [Installation and configuration](docs/configuration.md) | Docker, native Node.js, mailbox identities, SMTP, OpenAI and Telegram |
| [Cloudflare setup](docs/cloudflare.md) | Email Routing, Worker, R2, queues and durable inbound delivery |
| [Architecture and data flows](docs/architecture.md) | Mail processing, approval boundaries and where data goes |
| [Operations](docs/operations.md) | Upgrades, backups and recovery |
| [Security policy](SECURITY.md) | Deployment security, limitations and vulnerability reporting |

## AI assistance, not autonomous email

MailTandem's assistant helps you decide what to write, rather than deciding what to send.

Drafts can be revised before sending. The application binds approval to the exact reviewed content and sender, and rejects stale approvals when the conversation or relevant identity has changed. Telegram sending requires a separate confirmation step.

You can also configure your assistant's name, organization, sender identities and private business context to make its suggestions relevant to your work.

## Privacy and security

Your application data and SQLite database reside on your own server. Self-hosted does not mean all processing is local: Cloudflare handles incoming messages, your SMTP relay handles outgoing messages, and OpenAI or Telegram receive relevant information when enabled.

AI suggestions can be inaccurate or influenced by received content; always review the recipient and message before approving it. MailTandem does not include attachment malware scanning.

Read the [data flows](docs/architecture.md) and [security policy](SECURITY.md) before deploying.

## Development

MailTandem uses Node.js, Express and SQLite, with a browser-based interface and a Cloudflare Worker for inbound delivery.

Use Node.js 24:

```bash
npm ci
npm test
```

The test suite uses fictional fixtures and mocked providers. Contributions and issue reports are welcome. Please report security vulnerabilities privately rather than through public issues.

To build the Docker image locally, use the [source build instructions](docs/configuration.md#build-from-source-with-docker).

## License

MailTandem is developed by [Bedini Labs](https://bedinilabs.com) and released under the [MIT license](LICENSE).
