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

A one-shot `migrate` service applies the database migrations before anything serves.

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

There is no SMTP listener and no mailbox polling. Anything that can obtain the raw message can post
it, with the envelope addresses, to the intake:

```sh
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $INTAKE_TOKEN" -H "Content-Type: message/rfc822" \
  --data-binary @report.eml \
  "http://127.0.0.1:8789/intake?from=sender@example.org&to=reports-address@reports.example.com"
```

The answer is `202` accepted, `400` empty or cut off, `413` too large, `422` rejected with a reason, or
`503` try again. You can also upload report files in the dashboard.

## Not supported

`GET /capabilities` on the intake port, with the same token, reports `generic_oidc` as `available`
and lists these as `unavailable`: mailbox polling, SMTP listening, alert email, the SMTP probe, DNS
publication (and with it MTA-STS publishing and pending changes), chat callbacks and blocklist
checks. The Cloudflare MCP and relay Workers are not run. Analytics Engine rollups are discarded.
Logs go to the container output and no telemetry is exported.

The dashboard is the Cloudflare one: some screens still describe features this flavour lacks, and
they answer with an error when used.

## Data

Everything is in the `data` volume. One process owns it: never scale the `trustheader` service or
mount the volume into a second running instance. To back up, stop the services and copy the volume.
To upgrade, back up, pull the source and run the start command again.

## Check

`just compose-acceptance` builds the image, sends a synthetic report through the intake, reads it
back through the authenticated API, recreates the containers and reads it again. It needs Docker,
OpenSSL, `npm ci` and free ports 18787 to 18789, and removes its own volume afterwards.
