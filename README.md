# MailTandem

**Self-hosted email. AI assistance. Human control.**

MailTandem brings multiple mailboxes into one web inbox. It receives mail
through Cloudflare Email Routing, stores conversations in SQLite, and can use
OpenAI to summarize messages and suggest replies. Review and approve outgoing
mail in webmail or in an optional private Telegram chat.

## Quick start

Use Docker with Compose 2.30 or later. These credential commands use Bash and
OpenSSL.

```bash
umask 077
cp .env.example mailtandem.env
docker compose build
read -r -s -p 'Operator password: ' password
printf '\n'
password_hash=$(printf '%s' "$password" | docker compose run --rm --no-deps -T mailtandem node src/hash-password.js)
unset password
printf '\nOPERATOR_PASSWORD_HASH=%s\nINBOUND_API_TOKEN=%s\n' "$password_hash" "$(openssl rand -hex 32)" >> mailtandem.env
unset password_hash
```

Edit `mailtandem.env` and set `OPERATOR_USERNAME`, `MANAGED_ADDRESSES` and
`MAIL_AGENT_ADDRESS`. For a loopback-only evaluation, use fictional addresses
such as `support@studio.example.test` and `assistant@studio.example.test`, set
`MAILTANDEM_INSECURE_HTTP=true`, and leave integrations disabled.

```sh
docker compose up -d --wait
```

Open [the loopback inbox](http://127.0.0.1:3400). For deployment, use an HTTPS
reverse proxy with secure cookies enabled. [Installation and configuration](docs/configuration.md)

- [Cloudflare Email Routing and durable inbound](docs/cloudflare.md)
- [Architecture, approval and data flows](docs/architecture.md)
- [Upgrades, backups and recovery](docs/operations.md)
- [Security and vulnerability reporting](SECURITY.md)

For development, use Node.js 24 and run `npm ci` followed by `npm test`.
The suite uses fictional fixtures and mocked providers. First-party code
and bundled assets are MIT-licensed by Bedini Labs. [MIT license](LICENSE)
