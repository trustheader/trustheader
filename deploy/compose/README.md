# TrustHeader on Docker Compose (experimental)

The same Workers that run on Cloudflare, running on [workerd](https://github.com/cloudflare/workerd)
on your own machine. **This flavour is experimental.** workerd labels the storage it relies on
(D1, R2, KV, Queues, cron, assets, rate limits) as experimental and may change it incompatibly. Keep
backups, and do not rely on it as your only record of reports.

## Start

Run these from the repository root.

```sh
cp deploy/compose/.env.example deploy/compose/.env   # then fill it in
docker compose -f deploy/compose/compose.yaml up --detach --build --wait
```

A one-shot `migrate` service applies the database migrations before anything serves. The image
builds on both `linux/amd64` and `linux/arm64` and pins `workerd` directly in `package.json`,
separate from `miniflare`.

| Port | Surface | Exposure |
| --- | --- | --- |
| 8787 | Dashboard and API | Behind Cloudflare Access or an OIDC reverse proxy only |
| 8788 | Anonymous endpoints: MTA-STS, hosted BIMI, TLS report upload | Behind your TLS proxy |
| 8789 | Internal intake | Never public |

All three bind to loopback by default (`APP_BIND`, `PUBLIC_BIND`, `INTAKE_BIND`).

## Sign-in

Every dashboard and API request is verified in code against a signed JWT. Configure either
Cloudflare Access or a generic OIDC provider in `.env`, never both:

- **Cloudflare Access**: put the app port behind a Cloudflare Tunnel with an Access application, and
  set `ACCESS_TEAM_DOMAIN` and `ACCESS_POLICY_AUD`.
- **Generic OIDC**: put the app port behind an authenticating reverse proxy (or send bearer tokens
  to the API), and set `OIDC_ISSUER` (HTTPS issuer URL, matched verbatim against `iss`),
  `OIDC_AUDIENCE` (expected `aud`), `OIDC_JWKS_URI` (HTTPS JWKS endpoint), and optionally
  `OIDC_JWT_HEADER`. When `OIDC_JWT_HEADER` is unset, TrustHeader reads `Authorization: Bearer
  <jwt>`. When set to another header name (for example `X-Forwarded-Access-Token`), TrustHeader
  reads the raw JWT from that header. Signed tokens must use an asymmetric signing algorithm with a
  `kid` header and carry `sub` (for rate limiting); any token carrying a non-empty `email` claim
  (used for role resolution) must also carry boolean `email_verified: true` or it is rejected with
  `403`.

For both providers, set at least one administrator identity in `ACCESS_ADMIN_IDENTITIES` in `.env`.
Startup refuses to proceed if `ACCESS_ADMIN_IDENTITIES` is unset, empty or contains no non-empty
identities after splitting on commas. To start intentionally in the
[bootstrap-open state](../../docs/security/roles.md#bootstrap-open-state) before storing role
assignments, set `ALLOW_OPEN_BOOTSTRAP=true` (or `1`); startup logs a warning while open bootstrap
is active.

The anonymous TLS report upload identifies senders by the `CF-Connecting-IP` header and refuses
requests without it. A tunnel sets it; another proxy must set it from the connecting address and
overwrite whatever the client sent.

## Getting reports in

`workerd` does not support Cloudflare Email Workers. Self-hosted deployments deliver mail into the
internal intake (`POST /intake` on port 8789), which hands every raw message to the same ingest
handler, rate limiter, archive, and hostile-input decoder (`MAX_RAW_REPORT_BYTES`,
`MAX_DECOMPRESSED_BYTES`, container depth, DOCTYPE/ENTITY rejection, and receipt cardinality
budgets) that Cloudflare deployments use.

Three intake routes are available:

1. **IMAP mailbox polling (default).** Set `IMAP_HOST`, `IMAP_USER`, and `IMAP_PASSWORD` in
   `deploy/compose/.env`. The `intake` service connects over implicit TLS (port 993 by default;
   `IMAP_TLS_MODE=starttls` and `IMAP_TLS_MODE=none` are also supported), checks `RFC822.SIZE`
   before downloading any body, and streams raw messages up to the 25 MiB intake ceiling (or a
   lower `MAX_RAW_REPORT_BYTES`) into `POST /intake`. Checkpoints (`UIDVALIDITY`, `last_uid`, and
   message SHA-256 digests) are stored in SQLite on the `intake-data` volume so each report is
   ingested once, including across restarts and mailbox `UIDVALIDITY` resets. If you poll a
   third-party mailbox outside `REPORTING_DOMAIN`, set `IMAP_ENVELOPE_TO` to the generated report
   address.
2. **SMTP listener (optional).** Start Compose with the SMTP overlay:

   ```sh
   docker compose -f deploy/compose/compose.yaml -f deploy/compose/compose.smtp.yaml up --detach --build --wait
   ```

   This binds an RFC 5321 SMTP listener on `SMTP_PORT` (`2525` by default) and publishes it on
   `SMTP_BIND` (`127.0.0.1:2525` by default). It enforces declared and streamed message size
   ceilings (`552`), strict CRLF `DATA` termination, line, recipient, and connection limits, and
   optional `STARTTLS` (`SMTP_TLS_CERT_FILE`, `SMTP_TLS_KEY_FILE`, `SMTP_REQUIRE_TLS=true`), then
   delivers each message to `POST /intake`.
3. **Cloudflare Email Forwarding Worker (optional).** If your reporting domain uses Cloudflare
   Email Routing, deploy `src/selfhost/email-forwarder.ts` using
   `deploy/compose/forwarder/wrangler.jsonc.example` and set `INTAKE_URL` (HTTPS, for example over
   a Cloudflare Tunnel) and `INTAKE_TOKEN` as Worker secrets. The forwarder enforces the same raw
   size and recipient-scope boundaries before forwarding to `POST /intake`.

You can also post a raw message directly to the internal intake:

```sh
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $INTAKE_TOKEN" -H "Content-Type: message/rfc822" \
  --data-binary @report.eml \
  "http://127.0.0.1:8789/intake?from=sender@example.org&to=reports-address@reports.example.com"
```

The answer is `202` accepted, `400` empty or cut off, `413` too large, `422` rejected with a reason, or
`503` try again. You can also upload report files in the dashboard.

## Hosted MTA-STS

You can prepare, serve and confirm a hosted MTA-STS policy in this flavour using manual DNS:

1. In the domain's **Records** view, prepare a testing policy. Saving stores the policy in D1 and
   immediately serves `/.well-known/mta-sts.txt` on the public port (`8788`) for requests carrying
   `Host: mta-sts.<domain>` (with no port suffix, as forwarded by your TLS proxy).
2. Route `https://mta-sts.<domain>` through your TLS proxy to port `8788`, and publish the
   `_mta-sts.<domain>` TXT record with the policy id in your own DNS zone.
3. Click **Confirm DNS discovery** in the dashboard. The server checks `_mta-sts.<domain>` over
   DNS-over-HTTPS before marking the policy published and unlocking promotion and refresh transitions.

Automated DNS writes (`REPORT_AUTH_DNS`) are unavailable in this flavour, so TrustHeader never writes
`_mta-sts.<domain>` or `_report._dmarc.<reporting-domain>` records for you.

## Not supported

`GET /capabilities` on the intake port (with the intake token) reports `generic_oidc` as
`available`, `mailbox_polling` as `available` when `IMAP_HOST` is configured, and `smtp_listener`
as `available` when `SMTP_ENABLED=true` (otherwise `unavailable`). `GET /api/v1/instance` on the
app port (with a valid Access token) reports `generic_oidc` as `available` and lists
`mailbox_polling` and `smtp_listener` alongside the remaining features as `unavailable`. Both
always list these as `unavailable`: alert email, the SMTP probe, automated DNS publication
(including Hosted SPF, managed-record DNS restoration, automated `_report._dmarc` writes and
automated `_mta-sts` DNS writes), pending changes, chat callbacks, blocklist checks and the outbound
mail relay. The Cloudflare MCP and relay Workers are not run. Analytics Engine rollups are
discarded. Logs go to the container output and no telemetry is exported.

The dashboard reads these capabilities at startup and hides or disables unsupported screens and
actions (`Relay`, `Pending changes`, `Hosted SPF`, email alert channels and automated DNS prompts)
instead of offering controls that fail on submit.

## Data

Worker state lives in the `data` volume and intake checkpoints live in the `intake-data` volume.
One `trustheader` process owns `data`: never scale `trustheader` or `intake` or mount their volumes
into a second running instance. To back up, stop the services and archive the volumes:

```sh
docker compose -f deploy/compose/compose.yaml down
docker run --rm -v trustheader_data:/data:ro -v "$PWD:/backup" \
  --entrypoint sh --user root trustheader-selfhost:local \
  -c "tar -czf /backup/trustheader-data.tar.gz -C /data ."
docker run --rm -v trustheader_intake-data:/data:ro -v "$PWD:/backup" \
  --entrypoint sh --user root trustheader-selfhost:local \
  -c "tar -czf /backup/trustheader-intake-data.tar.gz -C /data ."
```

To restore into a fresh volume, extract the archive with `node:node` ownership before starting the
services again. To upgrade, back up, pull the source and run the start command again; `migrate`
applies only pending forward migrations against the existing volume.

## Check

`just compose-acceptance` builds the image and proves end to end: Access JWT and public/intake
boundary enforcement, dashboard capability reporting, hosted MTA-STS preparation, public serving and
manual DNS discovery confirmation, report intake and raw archive readback, container recreation,
existing-volume upgrade with a new forward migration, full volume backup and restore into a fresh
volume, and `workerd` queue retries with dead-lettering. It needs Docker, OpenSSL and `npm ci`,
binds ephemeral loopback ports, and removes its own volume afterwards.
