# Operations

## Credentials and rotation

Generate a distinct random password and each webhook secret. Use the setup
commands in the [README](../README.md). To rotate browser credentials, replace
the username or regenerate the password hash and restart. For inbound bearer
rotation, coordinate the app and Worker secret update. Delivery will retry
during a mismatch. For Telegram, coordinate the app secret and the
`setWebhook` secret, and rotate the bot token at BotFather if needed.

## Back up and restore

Run one app instance per SQLite database. Store backups outside the web root,
protect them with filesystem permissions and encrypt off-host copies. Back up
the data directory, private environment file, context file, and deployment
settings. Back up or export any needed dead letters from R2 separately.

For a consistent Compose backup, stop writes and archive the complete volume
while stopped. Run these commands from the installation directory.

```sh
umask 077
mkdir -p backups
docker compose stop mailtandem
docker compose run --rm --no-deps -T mailtandem \
  tar -C /var/lib/mailtandem -cf - . > backups/mailtandem-data.tar
docker compose up -d --wait
```

Validate the backup with `tar -tf backups/mailtandem-data.tar`. Make a fresh
copy of configuration and record the source release alongside it. For native
installations, stop the process and back up the entire database directory
including any WAL and SHM files. A SQLite online backup is also viable when
using a compatible SQLite tool.

Restore into a new, empty volume in a separate Compose project. Confirm that
integrations are disabled in that recovery environment before starting the
restored inbox. Substitute your backup path.

```sh
docker compose -p mailtandem-recovery run --rm --no-deps -T mailtandem \
  tar -C /var/lib/mailtandem -xf - < backups/mailtandem-data.tar
```

Use a separate host port or isolated network for recovery testing if the main
instance is running. Check data and message history before switching traffic.

## Upgrade

Back up first. Check out the chosen release in the existing installation
directory, keep the same Compose project name, and review the configuration
example for changes. Preserve `mailtandem.env` and local overrides. For a
prebuilt image, run `docker compose pull` and then
`docker compose up -d --wait`. Compose uses the version pinned in
`compose.yaml` by default. To select a different published tag, set
`MAILTANDEM_VERSION` in the shell or in Compose's `.env` file before running
both commands. `latest` follows the approved stable GitHub release.

For a [Docker source build](configuration.md#build-from-source-with-docker),
use the build override and run `docker compose build` followed by
`docker compose up -d --wait`. For a native install, stop the service,
update the source, run `npm ci --omit=dev` and restart.

SQLite migrations run on startup. Roll back using the prior release and its
compatible backup. Reconcile any mail received or sent after the backup before
using it as a live mailbox.

On an upgrade from a build that did not bind sender display names to approvals,
create and review new copies of pending web drafts. Start a new Telegram
confirmation for any still-active proposal. Review uncertain outbound sends
against SMTP records before approving a replacement.

## Publish a container release

Push the release tag after updating the version in the Compose file and quick
start. GitHub Actions tests the tagged commit before building and pushing the
versioned image. Verify that image before publishing the stable GitHub release
and marking it as latest. Publishing the release promotes the already-built
image to `latest`. A prerelease tag can publish a versioned image and its
GitHub release leaves `latest` alone.

## Delivery failures

Use the delivery ID to find the Worker logs and the R2 object. Inspect the
application and proxy first. Pending objects can resume delivery after
recovery. Dead letters require operator action. Download raw MIME into a
private location, inspect it without opening active attachments, and resolve
the underlying error before deciding whether to recover the message.

A draft with a failed or uncertain send stays in Outbound activity. Confirm
the outcome in the relay's records before re-creating and approving the mail.

To replay a verified dead letter after fixing delivery, copy the object to
the same delivery ID under `pending/`, preserving its original bytes and
metadata. Use a scoped R2 API credential and keep both locations private.

```sh
aws s3 cp "s3://$SPOOL_BUCKET/dead/$DELIVERY_ID.eml" \
  "s3://$SPOOL_BUCKET/pending/$DELIVERY_ID.eml" \
  --metadata-directive COPY --endpoint-url "$R2_ENDPOINT"
```

The object creation triggers delivery. The app acknowledges an already stored
delivery ID without creating a second message. Verify inbox delivery before
removing the dead-letter copy. Preserve inconsistent objects for investigation
when validation fails. Copying an object without metadata makes it
undeliverable. [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
