# Cloudflare Email Routing

Use a domain you manage in Cloudflare, an HTTPS endpoint for the application,
a private R2 bucket, one delivery Queue and one dead-letter Queue.

1. Enable Email Routing for the domain and follow Cloudflare's DNS setup.
   Check the impact on any existing mail provider before changing MX records.
   Route only the exact managed addresses. [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/)
2. Copy the Worker template and replace every resource name and the recipient
   list. Set `TOOL_URL` to your HTTPS URL ending in `/inbound`.
   `SPOOL_BUCKET_NAME` must match the configured R2 `bucket_name`. The queue
   names must match the producer, consumers and dead-letter target. Keep the
   bucket private.

   ```sh
   cd worker
   cp wrangler.example.jsonc wrangler.jsonc
   npx wrangler login
   npx wrangler r2 bucket create YOUR_SPOOL_BUCKET
   npx wrangler queues create YOUR_DELIVERY_QUEUE
   npx wrangler queues create YOUR_DEAD_LETTER_QUEUE
   ```

3. Deploy the Email Worker and install the shared secret before activating
   routes. Keep the public Worker URL disabled.

   ```sh
   npx wrangler deploy
   npx wrangler secret put INBOUND_API_TOKEN
   npx wrangler r2 bucket notification create YOUR_SPOOL_BUCKET \
     --event-types object-create --prefix pending/ --queue YOUR_DELIVERY_QUEUE
   ```

   Add a lifecycle rule for `dead/` to expire raw mail after your chosen
   retention period. The following is a 30-day example. Consider a separate
   `pending/` expiry only if loss after prolonged outages is acceptable.

   ```sh
   npx wrangler r2 bucket lifecycle add YOUR_SPOOL_BUCKET expire-dead dead/ --expire-days 30
   ```

   Set `INBOUND_DEAD_LETTER_RETENTION_DAYS=30` in the app to include
   the estimated expiry in alerts for this example.

   The template uses 20 delivery retries and caps the exponential retry
   delay at one hour. This fits the Workers Free queue retention of 24
   hours. If increasing retries on a paid plan, configure retention on
   both queues to cover the retry window. Leave hourly reconciliation
   enabled. [Wrangler R2 commands](https://developers.cloudflare.com/workers/wrangler/commands/r2/), [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
4. Create an Email Routing rule per managed address using **Send to a
   Worker**. Verify that an operator-controlled test message for each
   mailbox appears in webmail and its `pending/` copy is cleared. Keep
   the inbound web endpoint reachable by the Worker with bearer auth.
   Dead-letter alerts use `/internal/inbound-alert` on the same origin.
   [Routing rules](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)

A failed durable write or oversized message results in an SMTP rejection.
Delivery retries deduplicate at the app. A dead-lettered message stays under
`dead/` for manual investigation. See [operations](operations.md).
