# Installation and configuration

MailTandem runs as one Node.js process with one SQLite database. Use Node.js
24 for a native installation, or follow the [Docker quick start](../README.md).
Keep `mailtandem.env` readable only by the operator. Values use raw syntax
with no surrounding quotes, including the password hash and display-name JSON.

## Build from source with Docker

From a source checkout, use the build override and build the local image.

```bash
export COMPOSE_FILE=compose.yaml:compose.build.yaml
docker compose build
```

In the [Docker quick start](../README.md#getting-started), skip
`docker compose pull` and use the same credential and startup commands.
Keep `COMPOSE_FILE` set in any shell where you manage this installation. If
you use a local `compose.override.yaml` for context or other settings, append
`:compose.override.yaml` to `COMPOSE_FILE` so Compose loads it last.

## Native installation

```bash
npm ci --omit=dev
umask 077
cp .env.example mailtandem.env
read -r -s -p 'Operator password: ' password
printf '\n'
password_hash=$(printf '%s' "$password" | node src/hash-password.js)
unset password
printf '\nOPERATOR_PASSWORD_HASH=%s\nINBOUND_API_TOKEN=%s\n' "$password_hash" "$(openssl rand -hex 32)" >> mailtandem.env
unset password_hash
```

Complete the required settings below, then run
`node --env-file=mailtandem.env src/server.js` under a dedicated unprivileged
user. Run it from the project directory or set an absolute `DB_PATH`.
A C++ toolchain, Make and Python may be needed on platforms without a
prebuilt SQLite module.

## Required settings

| Setting | Purpose |
| --- | --- |
| `OPERATOR_USERNAME` | Explicit username for the single operator. |
| `OPERATOR_PASSWORD_HASH` | Output of `node src/hash-password.js`, generated from a strong, unique password. Changing the username or password hash revokes earlier sessions. |
| `INBOUND_API_TOKEN` | Random bearer secret of 32 to 256 letters, numbers, underscores or hyphens. Generate with `openssl rand -hex 32` and set the identical Worker secret. |
| `MANAGED_ADDRESSES` | Comma-separated plain mailbox addresses. Use the same list in the Worker. |
| `MAIL_AGENT_ADDRESS` | One managed mailbox for assistant-originated Telegram drafts and optional operator email. |

The native app binds to `127.0.0.1:3400` with database
`./data/mailtandem.sqlite3` by default. Override with `HOST`, `PORT` or
`DB_PATH`. Compose sets the container listen and database paths and publishes
its port to host loopback only.

Use an HTTPS reverse proxy for shared or public deployments. Restrict
browser access to the operator where practical and rate-limit
`POST /api/login` at the proxy. Keep the Worker and Telegram routes reachable
by their providers. Set a proxy body limit of at least 15 MiB for `/inbound`
and enough room for a 12 MiB multipart outbound upload. Keep
`MAILTANDEM_INSECURE_HTTP=false` for network-accessible installations.

## Identity and sender filtering

- `MAIL_AGENT_NAME` is the assistant's name in prompts and the mailbox UI.
  It defaults to “Mail assistant.”
- `MAIL_AGENT_OPERATOR_NAME` is the human's optional name in prompts and
  operator greetings. The authentication username is independent.
- `MAIL_AGENT_ORGANIZATION` supplies the organization name in prompts and in
  the signature the app appends to assistant-originated new emails and
  follow-ups from the assistant mailbox.
- `MAILBOX_DISPLAY_NAMES` maps managed addresses to sender display names.
  An omitted entry uses the bare mailbox address, except the assistant
  mailbox, which uses the assistant name.

```dotenv
MAIL_AGENT_NAME=Quill
MAIL_AGENT_OPERATOR_NAME=Robin
MAIL_AGENT_ORGANIZATION=Cedar Kite Studio
MAILBOX_DISPLAY_NAMES={"support@studio.example.test":"Cedar Kite Support","assistant@studio.example.test":"Quill | Cedar Kite Studio"}
```

`INBOUND_BLOCKED_SENDER_DOMAINS` optionally lists comma-separated exact
domains to discard. MailTandem checks both envelope and MIME sender before
storing the message. List subdomains explicitly.

## SMTP

Set `SMTP_HOST`, `SMTP_PORT`, and, for authenticated relays, both `SMTP_USER`
and `SMTP_PASSWORD`. Set up each managed sender with your provider. MailTandem
uses implicit TLS on port 465 and requires STARTTLS on other ports. Empty
`SMTP_HOST` disables the transport. Configure domain verification and SPF,
DKIM and DMARC according to your provider.

Optional Brevo configuration

```dotenv
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_USER=
SMTP_PASSWORD=
```

Use the SMTP login and an SMTP key from your Brevo account. [Brevo SMTP keys](https://help.brevo.com/hc/en-us/articles/7959631848850-Create-and-manage-your-SMTP-keys)

For optional operator email, set `MAIL_AGENT_NOTIFY_ENABLED=true` and
`MAIL_AGENT_NOTIFY_TO` to your own separate mailbox.
`MAIL_AGENT_NEW_MESSAGE_EMAIL_ENABLED=false` suppresses routine notices while
keeping operational alerts. `MAIL_AGENT_OPERATOR_EMAIL` optionally recognizes
notes sent to the assistant mailbox from your configured From address.
`MAIL_AGENT_OWN_ADDRESSES` marks other operator addresses as copies of operator
correspondence and suppresses suggestions and routine notices. These
unauthenticated address matches carry no approval authority.

## OpenAI

Set `MAIL_AGENT_MODE=observe`, `OPENAI_API_KEY` and `MAIL_AGENT_MODEL` to a
model available to your API project that supports Chat Completions JSON mode
and `max_completion_tokens`. Use a project API key with your intended access
and billing controls. Set `MAIL_AGENT_CONTEXT_PATH` to a readable private
Markdown file. Start with the [fictional example](../config/agent-context.example.md),
replace its contents, and keep credentials out of it. Context is read at
request time. Leave the path blank to use empty context. With Compose, mount
the file read-only using a local `compose.override.yaml`.

```yaml
services:
  mailtandem:
    volumes:
      - ./config/agent-context.md:/app/config/agent-context.md:ro
```

Set `MAIL_AGENT_CONTEXT_PATH=/app/config/agent-context.md` and ensure the
container's `node` user can read the file. MailTandem supplies the configured
context and selected correspondence to OpenAI. [OpenAI API data controls](https://platform.openai.com/docs/guides/your-data)

## Telegram

1. Create a dedicated bot with BotFather. Put its token in
   `TELEGRAM_BOT_TOKEN`. Generate an independent
   `TELEGRAM_WEBHOOK_SECRET` with `openssl rand -hex 32`. Telegram secrets must be 32 to 256 characters.
2. From your Telegram account, open a private chat with the bot and send
   `/start`. Before registering its webhook, inspect the bot's `getUpdates`
   response locally to obtain the exact decimal `message.from.id` and
   `message.chat.id`. Configure them as `TELEGRAM_OPERATOR_USER_ID` and
   `TELEGRAM_OPERATOR_CHAT_ID`, then restart MailTandem.
3. Call `setWebhook` using the bot token and the following JSON structure.
   Substitute your HTTPS hostname and configured webhook secret. Keep the
   token and secret out of command history, logs and support reports.

```json
{
  "url": "https://inbox.example.test/integrations/telegram/webhook",
  "secret_token": "<your independent webhook secret>",
  "allowed_updates": ["message", "callback_query"]
}
```

4. Verify `getWebhookInfo` and send `/start` again from the configured
   private chat. A proposal's **Send** button opens a separate **Confirm Send**
   step. Free-form messages can ask for drafts or edits.

Telegram is disabled when its four settings are incomplete or invalid.
Treat access to the configured Telegram account as outbound approval access.
Generating new drafts, revisions and conversational replies also requires AI
configuration. [Telegram Bot API](https://core.telegram.org/bots/api)
