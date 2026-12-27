---
kind: guide
reader: operator
---

# Run TrustHeader with Docker Compose

Run an experimental self-hosted instance with Docker Compose and choose how report mail reaches it.
Keep independent backups: the runtime's local storage is experimental and may change incompatibly.

## Start and sign in

From the repository root, copy the example environment file and fill in `REPORTING_DOMAIN`,
`APPLICATION_BASE_URL`, `INTAKE_TOKEN` and sign-in settings. Keep the file private. Generate a
high-entropy intake token, for example with `openssl rand -hex 32`.

```sh
cp deploy/compose/.env.example deploy/compose/.env
# Edit deploy/compose/.env before starting.
docker compose -f deploy/compose/compose.yaml up --detach --build --wait
```

The image builds for `linux/amd64` and `linux/arm64`. The `migrate` service applies pending database
migrations before the application starts. Configure either Cloudflare Access or generic OIDC, never
both. For Access, set `ACCESS_TEAM_DOMAIN` and `ACCESS_POLICY_AUD` and place the app behind an Access
application. For OIDC, set `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_JWKS_URI`; place the app behind
an authenticating reverse proxy or send bearer tokens to the API. See the [configuration
reference](../operations/configuration.md) for the optional JWT header, token claims and administrator
bootstrap. The app verifies the JWT on every request. Your proxy must overwrite any client-supplied
identity header.

| Setting | Default | Purpose |
| --- | --- | --- |
| `REPORTING_DOMAIN` | Required | Domain for report addresses. |
| `APPLICATION_BASE_URL` | Required | HTTPS application origin used in links. |
| `INTAKE_TOKEN` | Required | Bearer token for the internal intake. |
| `APP_BIND` | `127.0.0.1:8787` | Host binding for the authenticated dashboard and API. |
| `PUBLIC_BIND` | `127.0.0.1:8788` | Host binding for anonymous policy, asset and TLS report endpoints. |
| `INTAKE_BIND` | `127.0.0.1:8789` | Host binding for the internal intake. Keep it private. |
| `PUBLIC_HOSTED_ASSET_ORIGIN` | Empty | Public origin for hosted assets when configured. |

Terminate HTTPS at a proxy and keep the application and public surfaces separate. The anonymous TLS
report endpoint requires `CF-Connecting-IP`; a proxy must set it from the connecting address and
overwrite any supplied value. A tunnel supplies this header.

## Receive report mail

The `intake` service can poll a mailbox or listen for SMTP, or you can use a forwarding Worker or
post directly to the internal intake. These routes pass raw messages through the same ingest handler
and hostile-input checks. You can also upload report files in the dashboard.

### Mailbox polling

Set `IMAP_HOST`, `IMAP_USER` and `IMAP_PASSWORD` in `deploy/compose/.env` to use Internet Message
Access Protocol (IMAP) polling. The poller checks the
declared message size before fetching the body. It saves mailbox checkpoints and accepted message
digests in the `intake-data` volume across restarts and UID validity changes. It retries temporary
intake failures; rejected and oversized messages are checkpointed and are not retried. If a mailbox
is outside `REPORTING_DOMAIN`, set `IMAP_ENVELOPE_TO` to the generated report address.

### SMTP listener

Start with the optional overlay to enable the listener and publish the host port:

```sh
docker compose -f deploy/compose/compose.yaml -f deploy/compose/compose.smtp.yaml up --detach --build --wait
```

The listener checks message size, command length, recipient and connection limits. It replies `552`
for an oversized message and supports STARTTLS when both certificate and key files are available
inside the intake container. Mount those files into the container with a Compose override before
setting their paths. Set `SMTP_REQUIRE_TLS=true` to require STARTTLS; it cannot start without both
files. The overlay maps `SMTP_BIND` on the host to `SMTP_PORT` (`2525` by default) inside the
container.

### Intake settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `MAX_RAW_REPORT_BYTES` | Empty | Tighten the `26214400` byte intake ceiling; a larger value does not raise it. |
| `IMAP_HOST` | Empty | Mailbox server; setting it enables polling. |
| `IMAP_PORT` | `993` for implicit TLS, otherwise `143` | Mailbox server port. |
| `IMAP_TLS_MODE` | `implicit` | `implicit`, `starttls` or `none`. `none` sends mailbox credentials without TLS. |
| `IMAP_USER` | Empty | Mailbox user; required with `IMAP_HOST`. |
| `IMAP_PASSWORD` | Empty | Mailbox password; required with `IMAP_HOST`. |
| `IMAP_MAILBOX` | `INBOX` | Mailbox to poll. |
| `IMAP_POLL_INTERVAL_SECONDS` | `60` | Poll interval in seconds, at least `5`. |
| `IMAP_MARK_SEEN` | `false` | Mark accepted messages seen when `true` or `1`. |
| `IMAP_ENVELOPE_TO` | Empty | Fallback report recipient when message headers do not identify an in-scope address. |
| `SMTP_ENABLED` | `false` | Enable the listener with `true` or `1`; the SMTP overlay sets it to `true`. |
| `SMTP_BIND` | `127.0.0.1:2525` | Host binding used by the SMTP overlay. |
| `SMTP_HOST` | `0.0.0.0` | Listener address inside the intake container. |
| `SMTP_PORT` | `2525` | Listener port inside the intake container and container target port used by the SMTP overlay. |
| `SMTP_HOSTNAME` | `REPORTING_DOMAIN`, or `localhost` | SMTP greeting hostname. |
| `SMTP_TLS_CERT_FILE` | Empty | Certificate path inside the intake container. |
| `SMTP_TLS_KEY_FILE` | Empty | Private key path inside the intake container. |
| `SMTP_REQUIRE_TLS` | `false` | Require STARTTLS before mail when `true` or `1`. |

### Forward or post a message

With Cloudflare Email Routing, you can deploy the [forwarding Worker
example](https://github.com/trustheader/trustheader/blob/main/deploy/compose/forwarder/wrangler.jsonc.example).
Copy the configuration to a private location and adjust its `main` and `$schema` paths for that
location. Set its `REPORTING_DOMAIN` and its `INTAKE_URL` and `INTAKE_TOKEN` secrets. The URL must use HTTPS;
provide a protected route to the internal intake, for example through a tunnel. Route report mail to
the Worker. Its raw size limit can also be tightened with `MAX_RAW_REPORT_BYTES`.

For a direct submission, send `POST /intake` to the private intake with the bearer token, raw message
body and URL-encoded `from` and `to` envelope query parameters. `202` means accepted, `400` means an
invalid envelope or empty or incomplete message, `413` means too large, `422` gives a rejection
reason, and `503` means retry later. `GET /capabilities` on the intake port requires the same token.

## Hosted policies and unavailable features

For hosted MTA-STS, prepare a testing policy in the domain's **Records** view. Route
`https://mta-sts.<domain>` through your TLS proxy to the public port, preserving the host name without
a port suffix. Publish the displayed `_mta-sts.<domain>` TXT record in your DNS and use **Confirm
DNS discovery**. The stored policy is served as soon as it is prepared. See [MTA-STS
enforcement](mta-sts-enforcement.md) for subsequent transitions.

Compose does not provide automated DNS publication, Hosted SPF, managed-record DNS restoration,
pending changes, alert email, SMTP probing, chat callbacks, blocklist checks or the outbound relay.
The dashboard hides or disables unavailable actions. `GET /api/v1/instance` reports the dashboard's
capability map; `GET /capabilities` on the intake port reports mailbox polling and SMTP as available
when configured. Analytics Engine rollups are discarded and telemetry is not exported. Container
output includes structured intake events such as `imap-poll-failed`, `imap-delivery-retry` and
`smtp-delivery-retry`; inspect it with `docker compose -f deploy/compose/compose.yaml logs intake`.

## Back up and upgrade

Worker state is in the `data` volume and mailbox checkpoints are in `intake-data`. Do not scale either
service or mount its volume into a second running instance. Stop both services before copying both
volumes. The following commands use the default Compose project name; if you override it, use the
corresponding volume names.

```sh
docker compose -f deploy/compose/compose.yaml down
docker run --rm -v trustheader_data:/data:ro -v "$PWD:/backup" \
  --entrypoint sh --user root trustheader-selfhost:local \
  -c 'tar -czf /backup/trustheader-data.tar.gz -C /data .'
docker run --rm -v trustheader_intake-data:/data:ro -v "$PWD:/backup" \
  --entrypoint sh --user root trustheader-selfhost:local \
  -c 'tar -czf /backup/trustheader-intake-data.tar.gz -C /data .'
```

To restore, extract each archive into its matching fresh volume and give the files `node:node`
ownership before starting. Keep both backups private. To upgrade, back up, obtain the intended source
release and run the start command again. The migration service applies pending forward migrations to
the existing data volume.
