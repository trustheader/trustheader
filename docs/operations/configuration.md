# Configuration reference

Every knob TrustHeader reads at runtime, and every binding a deployment declares, drawn from
`wrangler.jsonc`'s seven Worker environments (`ingest`, `processor`, `report_auth_dns`, `app`,
`public`, `mcp`, `smtp_probe`) and confirmed against `src/`. The status column states whether the
source actually reads the key — a declared key with no reader is a fact worth knowing, not a detail
to smooth over.

## Variables

### Identity and addressing

| Key                                 | Environments                                    | Default                     | Purpose                                                                                                                                                             | Status                                              |
| ----------------------------------- | ----------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `REPORTING_DOMAIN`                  | ingest, processor, report_auth_dns, app, public | `<reporting-domain>`        | Envelope boundary for inbound mail, generated report addresses, and public TLS-report tenant resolution.                                                            | <span class="status-implemented">Implemented</span> |
| `NOTIFICATION_FROM_ADDRESS`         | ingest, processor, app, public                  | `alerts@<reporting-domain>` | Sender address for outbound notification email. Declared on `ingest` and `public` but only read where outbound email is actually sent (`processor`, `app`).         | <span class="status-implemented">Implemented</span> |
| `DEFAULT_TENANT_ID`                 | ingest, processor, app, public                  | `default`                   | Single-tenant scope constant. `report_auth_dns` does not declare it and instead receives the tenant ID as a static `props` value on its service binding from `app`. | <span class="status-implemented">Implemented</span> |
| `DNS_PROOF_ALLOWLIST`               | report_auth_dns                                 | Empty                       | Exact normalized fixture names allowed for proof-only DNS RPCs during a bounded live-proof window. Empty denies every proof mutation target.                        | <span class="status-implemented">Implemented</span> |
| `HOSTED_SPF_PROOF_PARENT_ALLOWLIST` | report_auth_dns                                 | Empty                       | One exact fixture parent whose durable hosted-SPF target may be removed during a bounded lifecycle proof. Empty denies the teardown.                                | <span class="status-implemented">Implemented</span> |
| `APPLICATION_BASE_URL`              | processor, app                                  | `<app-host>` HTTPS origin   | Canonical origin used to build links in notification email and scheduled-export downloads.                                                                          | <span class="status-implemented">Implemented</span> |

### Ingest limits

See [ingest hardening](../ingest/hostile-input.md) for the hardening rationale behind these ceilings.

| Key                             | Environments              | Default             | Purpose                                                             | Status                                              |
| ------------------------------- | ------------------------- | ------------------- | ------------------------------------------------------------------- | --------------------------------------------------- |
| `MAX_DECOMPRESSED_BYTES`        | ingest, processor, public | `26214400` (25 MiB) | Ceiling on decompressed payload size during hostile-input handling. | <span class="status-implemented">Implemented</span> |
| `MAX_RAW_REPORT_BYTES`          | processor, app, public    | `26214400` (25 MiB) | Ceiling on raw import size for HTTPS ingest and manual import.      | <span class="status-implemented">Implemented</span> |
| `INGEST_RECIPIENT_WINDOW_LIMIT` | ingest                    | `120`               | Bound used when validating the inbound envelope-recipient window.   | <span class="status-implemented">Implemented</span> |

### Retention

| Key                             | Environments   | Default | Purpose                                                                                                                           | Status                                              |
| ------------------------------- | -------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `DETAIL_RETENTION_DAYS`         | processor, app | `730`   | Rolling derived aggregate and TLS detail retention window; daily processor maintenance deletes at most 32 top-level rows per run. | <span class="status-implemented">Implemented</span> |
| `FAILURE_REPORT_RETENTION_DAYS` | processor      | `7`     | Raw-plus-derived failure-report retention window, clamped to 1–365 days at read time (`src/workers/processor.ts:615-625`).        | <span class="status-implemented">Implemented</span> |

### Resolvers

| Key                      | Environments   | Default                                | Purpose                                                                                                                                                                                                          | Status                                                                                                                                                  |
| ------------------------ | -------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DNS_RESOLVER_PRIMARY`   | processor, app | `https://dns.google/resolve`           | Primary DNS-over-HTTPS JSON endpoint for assessment and enrichment lookups.                                                                                                                                      | <span class="status-implemented">Implemented</span>                                                                                                     |
| `DNS_RESOLVER_SECONDARY` | processor, app | `https://cloudflare-dns.com/dns-query` | Secondary resolver endpoint. A Worker cannot subrequest a Cloudflare-owned IP address, so this endpoint is unreachable from the Workers runtime itself and can only serve as a fallback path invoked indirectly. | <span class="status-implemented">Implemented</span> — bound and passed through; its practical reachability is a platform constraint, not a code defect. |

### Feature flags

| Key                    | Environments | Default      | What it gates                                                                                                                                                                                                                                                                                               | Status                                                                                                            |
| ---------------------- | ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `BLOCKLIST_ENABLED`    | processor    | `false`      | Passes `blocklistEnabled` into the assessment orchestrator, which gates the blocklist check.                                                                                                                                                                                                                | <span class="status-implemented">Enabled in this configured deployment; opt-in by default for self-hosters</span> |
| `LOOKALIKE_ENABLED`    | processor    | `true`       | Gates certificate-transparency lookalike-domain observation (`src/coordination/lookalike.ts:64`). Tracked on by default in this deployment; an operator can set it to a falsy value to turn it off.                                                                                                         | <span class="status-implemented">Implemented</span>                                                               |
| `INBOUND_CAPTURE_MODE` | ingest       | Absent (off) | A root-only, tenant-bound structural-capture window in the exact form `tenant=<tenant-id>;issued=<RFC3339 UTC Z instant>;expires=<RFC3339 UTC Z instant>`. It is accepted only when it matches the resolved tenant, the current time is inside the interval, and the interval is no longer than 60 minutes. | <span class="status-disabled">Disabled by default</span>                                                          |

`BLOCKLIST_ENABLED=true` alone is not sufficient. The configured processor resolves `BLOCKLIST_DQS_KEY`
from `BLOCKLIST_DQS_KEY_STORE` first, with a direct secret fallback for self-hosters. If neither is
configured, the check remains absent from the registry rather than reporting misleading skipped coverage.

`INBOUND_CAPTURE_MODE` is deliberately absent from tracked deployment configuration. It is not a
feature rollout and must never be made persistent: see the [inbound structure-capture runbook](../runbooks/inbound-structure-capture.md).

### Direct telemetry export

| Key                      | Environments                                                     | Default      | Purpose                                                                                                                                                                                        | Status                                                                                     |
| ------------------------ | ---------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `OTLP_EXPORT_ENDPOINT`   | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | Absent (off) | HTTPS base URL for optional direct OTLP/HTTP JSON export. The implementation appends the standard `/v1/logs`, `/v1/traces`, and `/v1/metrics` paths.                                           | <span class="status-implemented">Implemented when wired into the Worker entrypoints</span> |
| `OTLP_DEPLOYMENT_RUN_ID` | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | Absent (off) | Release-automation identity in `<workflow-run-id>.<attempt>` form. Direct export includes it as the `dmarc.deployment.run_id` resource attribute so evidence can select one immutable release. | <span class="status-implemented">Implemented when wired into the Worker entrypoints</span> |

### Lookalike-domain observation

| Key                            | Environments | Default           | Purpose                                                                                                                                                                     | Status                                              |
| ------------------------------ | ------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `LOOKALIKE_MAX_DOMAINS`        | processor    | `6`               | Ceiling on domains considered per cron invocation.                                                                                                                          | <span class="status-implemented">Implemented</span> |
| `LOOKALIKE_CT_QUERY_BUDGET`    | processor    | `16`              | Ceiling on certificate-transparency queries per invocation, kept below the community endpoint's free hourly allowance when several domains share one run.                   | <span class="status-implemented">Implemented</span> |
| `LOOKALIKE_COMMUNITY_ENDPOINT` | processor    | `https://crt.sh/` | Certificate-transparency search endpoint this deployment queries for lookalike-domain observation. Named here because naming it is what makes the integration configurable. | <span class="status-implemented">Implemented</span> |

### Disposition

| Key                             | Environments | Default   | Purpose                                                                                                                                                    | Status                                              |
| ------------------------------- | ------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `OUT_OF_SCOPE_MAIL_DISPOSITION` | ingest       | `forward` | `reject`, `drop` or `forward` for envelope recipients outside `REPORTING_DOMAIN`. An unrecognised value throws at read time (`src/workers/ingest.ts:296`). | <span class="status-implemented">Implemented</span> |

## Bindings

| Binding                          | Type                                                          | Environments                                            | Purpose                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                             | D1 database                                                   | processor, report_auth_dns, app, public                 | Tenant-scoped derived detail: reports, findings, domains, alert rules, TLS-report and DMARC-authorisation state.                                                                                                                                                                 |
| `ARCHIVE`                        | R2 bucket                                                     | ingest, processor, app, public                          | Raw-report system of record.                                                                                                                                                                                                                                                     |
| `REFERENCE_DATA`                 | R2 bucket                                                     | processor, app                                          | Refreshable public-suffix list and IP-to-ASN reference data.                                                                                                                                                                                                                     |
| `CACHE`                          | KV namespace                                                  | processor, app                                          | Cache only; not a system of record.                                                                                                                                                                                                                                              |
| `INGEST_QUEUE`                   | Queue producer                                                | ingest, processor, app, public                          | Transports small R2 pointers from receipt to processing. At-least-once delivery.                                                                                                                                                                                                 |
| `INGEST_DLQ`                     | Queue producer and consumer                                   | processor                                               | Dead-letter queue for the ingest queue; retains repeatedly failed work for triage.                                                                                                                                                                                               |
| `TENANT_COORDINATOR`             | Durable Object (`TenantCoordinator`, SQLite-backed)           | processor (owning), app (cross-Worker by `script_name`) | Per-tenant coordination state.                                                                                                                                                                                                                                                   |
| `AUTHENTICATED_API_RATE_LIMITER` | Durable Object (`AuthenticatedApiRateLimiter`, SQLite-backed) | app                                                     | Actually enforces the authenticated API's per-identity rate limit (`src/api/rate-limit.ts`: `limiter.getByName(identityKey).admit()`).                                                                                                                                           |
| `ANALYTICS`                      | Analytics Engine dataset                                      | processor, app                                          | Sampled rollups.                                                                                                                                                                                                                                                                 |
| `EMAIL`                          | Send Email                                                    | processor, app                                          | Outbound notification email, restricted to an allowlist of verified destination addresses declared in `wrangler.jsonc`; both the allowlist and quota-free status depend on every entry being a verified Email Routing destination.                                               |
| `INGEST_RATE_LIMITER`            | Rate limiter                                                  | ingest                                                  | Bounds inbound mail-handling rate (`src/ingest/smtp-admission.ts`).                                                                                                                                                                                                              |
| `TLSRPT_RATE_LIMITER`            | Rate limiter                                                  | public                                                  | Bounds the anonymous TLS-report endpoint's request rate (`src/workers/public.ts:44`).                                                                                                                                                                                            |
| `REPORT_AUTH_DNS`                | Service binding (`WorkerEntrypoint` RPC)                      | app → report_auth_dns                                   | Cross-Worker call to the DNS-authorisation publisher. `report_auth_dns`'s `fetch` handler is hard-coded to return 404; only a Worker holding this service binding can reach its RPC methods. The binding's static `props` value fixes the tenant ID; a caller cannot select one. |
| `ASSETS`                         | Static assets                                                 | app                                                     | Serves the built client bundle; `run_worker_first: true` routes every request through the Worker first.                                                                                                                                                                          |

Secrets Store bindings are listed in the next section.

## Secrets

Every deployment secret follows a **store-first resolution pattern**: `resolveStoreFirstSecret`
(`src/security/access.ts`) checks a Secrets Store binding first, and only falls back to a plain
environment-variable secret when no store binding is configured. A Secrets Store read that fails is
never silently swallowed into the plain-variable path — a broken store binding surfaces as a
configuration error rather than falling through to a stale or absent direct value. See
[security boundaries](../architecture/security-boundaries.md) for how this interacts with request-time authentication.

| Name                           | Store binding                        | Environments                                                     | Required to function                                   | Purpose                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TELEMETRY_SUBJECT_KEY_SECRET` | `TELEMETRY_SUBJECT_KEY_SECRET_STORE` | ingest, processor                                                | No — degrades                                          | HMAC key for opaque reporter/domain telemetry dimensions. Absent, telemetry keyed dimensions are omitted rather than blocked.                                                                                                                                  |
| `WEBHOOK_SIGNING_SECRET`       | `WEBHOOK_SIGNING_SECRET_STORE`       | processor, app                                                   | Yes                                                    | HMAC signing key for generic webhook alert delivery. Generic webhook delivery fails closed and sends nothing when absent or empty.                                                                                                                             |
| `ALERT_CHANNEL_APPROVED_HOSTS` | `ALERT_CHANNEL_APPROVED_HOSTS_STORE` | processor, app                                                   | Yes                                                    | Operator-controlled allowlist of hosts outbound alert channels may target. Resolution is `required: true`; a missing or invalid value throws rather than falling back.                                                                                         |
| `ACCESS_TEAM_DOMAIN`           | `ACCESS_TEAM_DOMAIN_STORE`           | app                                                              | Yes                                                    | Cloudflare Access team issuer origin used by in-code JWT verification.                                                                                                                                                                                         |
| `ACCESS_POLICY_AUD`            | `ACCESS_POLICY_AUD_STORE`            | app                                                              | Yes                                                    | Access application audience tag used by in-code JWT verification.                                                                                                                                                                                              |
| `ACCESS_ADMIN_IDENTITIES`      | `ACCESS_ADMIN_IDENTITIES_STORE`      | app                                                              | No — bootstrap-open applies when absent                | Comma-separated Access identities that receive the configured-admin role. A configured Store value is authoritative; an unreadable or blank Store value fails closed instead of falling back to the direct secret.                                             |
| `REPORT_AUTH_DNS_TOKEN`        | `REPORT_AUTH_DNS_TOKEN_STORE`        | report_auth_dns                                                  | Yes, for external DMARC authorisation publication      | Least-privilege Cloudflare API token, scoped to DNS Read and DNS Edit on the reporting zone only.                                                                                                                                                              |
| `REPORT_AUTH_ZONE_ID`          | `REPORT_AUTH_ZONE_ID_STORE`          | report_auth_dns                                                  | Yes, for external DMARC authorisation publication      | Identifies the reporting zone the token above may write to.                                                                                                                                                                                                    |
| `OUT_OF_SCOPE_MAIL_FORWARD_TO` | `OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE` | ingest                                                           | Only when `OUT_OF_SCOPE_MAIL_DISPOSITION` is `forward` | Verified forwarding destination for mail outside `REPORTING_DOMAIN`. The Store binding is resolved only when the forwarding path executes; self-hosted deployments may retain the direct secret when no Store binding is configured.                           |
| `OTLP_EXPORT_AUTHORIZATION`    | `OTLP_EXPORT_AUTHORIZATION_STORE`    | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | No — direct OTLP stays off without it                  | Complete collector `Authorization` header value. A configured Store binding is authoritative; a deployment without that binding may use the direct Worker-secret fallback. Pair it with `OTLP_EXPORT_ENDPOINT`; never put it in tracked config or diagnostics. |
| `BLOCKLIST_DQS_KEY`            | `BLOCKLIST_DQS_KEY_STORE`            | processor                                                        | Only when blocklist checking is enabled                | Provider DNS-query key, resolved from Secrets Store first; self-hosters may use a direct secret when no store binding exists.                                                                                                                                  |
| `MCP_AUTH_TOKEN`               | `MCP_AUTH_TOKEN_STORE`               | mcp                                                              | Yes                                                    | High-entropy bearer token for the read-only MCP endpoint. An unreadable or blank configured Store binding returns an unavailable response and never falls back to the direct secret.                                                                           |

## Values deliberately not in the repository

- **`OUT_OF_SCOPE_MAIL_FORWARD_TO`** is bound as a secret, never a variable, because it is a real
  mailbox address and this repository is intended to go public. A Secrets Store reference is
  authoritative when configured; the direct Worker secret remains a compatibility path only when
  no Store binding exists. Tracked configuration never assigns the value.
- **D1 database ID and KV namespace ID** are not committed. `scripts/ci/resolve-config.mjs` reads
  `D1_DATABASE_ID` and `KV_NAMESPACE_ID` from the deploy environment, validates each against a UUID or
  namespace-ID pattern, and writes them into every matching `DB` and `CACHE` binding of an ephemeral,
  gitignored resolved configuration file outside the repository. It also strips `ACCESS_TEAM_DOMAIN`
  and `ACCESS_POLICY_AUD` from the `app` Worker's `vars` block if either was ever accidentally
  committed there, since both belong in Secrets Store, not a tracked variable. See
  [deployment](deployment.md) for where this fits in the pipeline.
- **Secrets Store store IDs, custom-domain hostnames, and rate-limiter namespace IDs** in
  `wrangler.jsonc` are this deployment's own infrastructure identifiers and are not reproduced on this
  page; a self-hoster supplies their own. See [self-hosting](../operators/self-hosting.md).

## Cross-references

- Ingest hardening ceilings: [ingest/hostile-input.md](../ingest/hostile-input.md).
- Access JWT verification and the Secrets Store resolution pattern's security role:
  [architecture/security-boundaries.md](../architecture/security-boundaries.md).
- Deployment-time configuration resolution and the preflight gate: [operations/deployment.md](deployment.md).
- Telemetry destinations and sampling: [operations/observability.md](observability.md).
- Full self-hosting bootstrap, including how to create each bound resource: [operators/self-hosting.md](../operators/self-hosting.md).
