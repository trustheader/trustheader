---
kind: reference
reader: operator
---

# Configuration reference

Every knob TrustHeader reads at runtime, and every binding a deployment declares, drawn from
`wrangler.jsonc`'s nine Worker environments (`ingest`, `processor`, `app`, `report_auth_dns`, `mcp`,
`smtp_probe`, `public`, `relay_control`, `relay`) and confirmed against `src/`. The status column
states whether the source actually reads the key - a declared key with no reader is a fact worth
knowing, not a detail to smooth over.

## Variables

### Identity and addressing

| Key                                 | Environments                                    | Default                     | Purpose                                                                                                                                                             | Status                                              |
| ----------------------------------- | ----------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `REPORTING_DOMAIN`                  | ingest, processor, report_auth_dns, app, public | `<reporting-domain>`        | Envelope boundary for inbound mail, generated report addresses, and public TLS-report tenant resolution.                                                            | <span class="status-implemented">Implemented</span> |
| `NOTIFICATION_FROM_ADDRESS`         | ingest, processor, app, public                  | `alerts@<reporting-domain>` | Sender address for outbound notification email. Declared on `ingest` and `public` but only read where outbound email is actually sent (`processor`, `app`).         | <span class="status-implemented">Implemented</span> |
| `DEFAULT_TENANT_ID`                 | ingest, processor, app, mcp, public             | `default`                   | Single-tenant scope constant. `report_auth_dns` does not declare it and instead receives the tenant ID as a static `props` value on its service binding from `app`. | <span class="status-implemented">Implemented</span> |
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

| Key                      | Environments                              | Default                            | Purpose                                                                                                                                                                             | Status                                              |
| ------------------------ | ----------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `DNS_RESOLVER_PRIMARY`   | processor, app, report_auth_dns, smtp_probe | `https://dns.google/resolve`       | Primary DNS-over-HTTPS endpoint (converted to RFC 8484 wire format where needed) for assessment, DNS verification and enrichment lookups.                                           | <span class="status-implemented">Implemented</span> |
| `DNS_RESOLVER_SECONDARY` | processor, app, report_auth_dns, smtp_probe | `https://dns.quad9.net/dns-query`  | Secondary DNS-over-HTTPS resolver on an independent non-Cloudflare network. Workers cannot subrequest Cloudflare-owned IPs (error 1024), so both resolvers stay off Cloudflare IPs. | <span class="status-implemented">Implemented</span> |

### Feature flags

| Key                    | Environments | Default      | What it gates                                                                                                                                                                                                                                                                                               | Status                                              |
| ---------------------- | ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `BLOCKLIST_ENABLED`    | processor    | `true`       | Passes `blocklistEnabled` into the assessment orchestrator, which gates the blocklist check. Tracked as `true` in `wrangler.jsonc`; requires `BLOCKLIST_DQS_KEY` to execute.                                                                                                                               | <span class="status-implemented">Implemented</span> |
| `LOOKALIKE_ENABLED`    | processor    | `true`       | Gates certificate-transparency lookalike-domain observation (`src/coordination/lookalike.ts`). Tracked on by default in this deployment; an operator can set it to a falsy value to turn it off.                                                                                                           | <span class="status-implemented">Implemented</span> |

`BLOCKLIST_ENABLED=true` alone is not sufficient. The configured processor resolves `BLOCKLIST_DQS_KEY`
from `BLOCKLIST_DQS_KEY_STORE` first, with a direct secret fallback for self-hosters. If neither is
configured, the check remains absent from the registry rather than reporting misleading skipped coverage.

Inbound structure capture is a tenant-scoped data action, not a Worker configuration variable. An
administrator or operator opens a server-timed window of at most one hour through the authenticated
surface; see the [inbound structure-capture runbook](../runbooks/inbound-structure-capture.md).

### Direct telemetry export

| Key                      | Environments                                                     | Default      | Purpose                                                                                                                                                                                        | Status                                                                                     |
| ------------------------ | ---------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `OTLP_EXPORT_ENDPOINT`   | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | Absent (off) | HTTPS base URL for optional direct OTLP/HTTP JSON export. The implementation appends the standard `/v1/logs`, `/v1/traces`, and `/v1/metrics` paths.                                           | <span class="status-implemented">Implemented when wired into the Worker entrypoints</span> |
| `DEPLOYMENT_ENVIRONMENT_NAME` | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | Absent (attribute omitted) | `production` or `test`, written by `scripts/ci/resolve-config.mjs` from `telemetryEnvironmentName` in `config/deployment-environments.json`. Emitted as the `deployment.environment.name` resource attribute so the Grafana Knowledge Graph can group services by environment. Any other value is dropped. | <span class="status-implemented">Implemented when wired into the Worker entrypoints</span> |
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
| `OUT_OF_SCOPE_MAIL_DISPOSITION` | ingest       | `reject`  | `reject`, `drop` or `forward` for envelope recipients outside `REPORTING_DOMAIN`. Defaults to `reject`; an unrecognised value throws at read time (`src/workers/ingest.ts`). | <span class="status-implemented">Implemented</span> |

## Bindings

| Binding                          | Type                                                          | Environments                                                              | Purpose                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                             | D1 database                                                   | ingest, processor, app, report_auth_dns, mcp, smtp_probe, public, relay_control | Tenant-scoped relational state: reports, findings, domains, alert rules, TLS-report, hosted-policy, inbound-analysis, relay-control and DMARC-authorisation state. Only `relay` omits `DB`.                                                                                    |
| `ARCHIVE`                        | R2 bucket                                                     | ingest, processor, app, public                          | Raw-report system of record.                                                                                                                                                                                                                                                     |
| `REFERENCE_DATA`                 | R2 bucket                                                     | processor, app                                          | Refreshable public-suffix list and IP-to-ASN reference data.                                                                                                                                                                                                                     |
| `CACHE`                          | KV namespace                                                  | processor, app                                          | Cache only; not a system of record.                                                                                                                                                                                                                                              |
| `INGEST_QUEUE`                   | Queue producer                                                | ingest, processor, app, public                          | Transports small R2 pointers from receipt to processing. At-least-once delivery.                                                                                                                                                                                                 |
| `INGEST_DLQ`                     | Queue producer and consumer                                   | processor                                               | Dead-letter queue for the ingest queue; retains repeatedly failed work for triage.                                                                                                                                                                                               |
| `TENANT_COORDINATOR`             | Durable Object (`TenantCoordinator`, SQLite-backed)           | processor (owning), app (cross-Worker by `script_name`) | Per-tenant coordination state.                                                                                                                                                                                                                                                   |
| `AUTHENTICATED_API_RATE_LIMITER` | Durable Object (`AuthenticatedApiRateLimiter`, SQLite-backed) | app                                                     | Actually enforces the authenticated API's per-identity rate limit (`src/api/rate-limit.ts`: `limiter.getByName(identityKey).admit()`).                                                                                                                                           |
| `ANALYTICS`                      | Analytics Engine dataset                                      | processor, app                                          | Sampled rollups.                                                                                                                                                                                                                                                                 |
| `EMAIL`                          | Send Email                                                    | processor, app, relay                                   | Outbound notification email on `processor` and `app` (restricted to an allowlist of verified destination addresses injected at release time via `DEPLOYMENT_PROTECTED_CONFIG`), and isolated relay sending on `relay`.                                                          |
| `INGEST_RATE_LIMITER`            | Rate limiter                                                  | ingest                                                  | Bounds inbound mail-handling rate (`src/ingest/smtp-admission.ts`).                                                                                                                                                                                                              |
| `TLSRPT_RATE_LIMITER`            | Rate limiter                                                  | public                                                  | Bounds the anonymous TLS-report endpoint's request rate (`src/workers/public.ts:44`).                                                                                                                                                                                            |
| `REPORT_AUTH_DNS`                | Service binding (`WorkerEntrypoint` RPC)                      | app → report_auth_dns                                   | Cross-Worker call to the DNS-authorisation publisher. `report_auth_dns`'s `fetch` handler is hard-coded to return 404; only a Worker holding this service binding can reach its RPC methods. The binding's static `props` value fixes the tenant ID; a caller cannot select one. |
| `ASSETS`                         | Static assets                                                 | app                                                     | Serves the built client bundle; `run_worker_first: true` routes every request through the Worker first.                                                                                                                                                                          |

Secrets Store bindings are listed in the next section.

## Drift-controlled inventory

The following rows close the gap between the deployed declarations and the reference above.
Defaults shown as `<configured>` are deployment choices: self-hosters supply a value rather than
copying one from this repository. Every identifier remains a placeholder.

### Additional variables

| Key | Environments | Default | Purpose | Source reader |
| --- | --- | --- | --- | --- |
| `ASSESSMENT_SCHEDULE` | processor | `daily` | Selects the scheduled-assessment cadence: `daily` (12:00 UTC) or `twice-daily` (12:00 and 15:17 UTC). | `src/workers/processor.ts` |
| `AUDIT_RETENTION_DAYS` | processor | `365` | Retains append-only audit events for the configured number of days. | `src/workers/processor.ts` |
| `CORRESPONDENT_ASSESSMENT_BUDGET` | processor | `25` | Caps correspondents considered by each scheduled posture run. | `src/workers/processor.ts` |
| `INBOUND_EVIDENCE_RETENTION_DAYS` | processor, app | `30` | Retains metadata-only inbound evidence for the configured window. | `src/workers/processor.ts` |
| `INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE` | ingest | `<configured>` | Per-tenant inbound-copy admission rate ceiling. | `src/workers/ingest.ts` |
| `INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY` | ingest | `<configured>` | Per-tenant inbound-copy daily cardinality ceiling. | `src/workers/ingest.ts` |
| `DURABLE_INBOX_BYTE_CAPACITY` | ingest | `<configured>` | Maximum bytes retained by the pre-queue durable inbox. | `src/ingest/durable-inbox/object.ts` |
| `DURABLE_INBOX_OBJECT_CAPACITY` | ingest | `<configured>` | Maximum queued objects retained by the pre-queue durable inbox. | `src/ingest/durable-inbox/object.ts` |
| `DURABLE_INBOX_ACTIVE_IDENTITY_CAPACITY` | ingest | `<configured>` | Maximum active identities retained by the pre-queue durable inbox. | `src/ingest/durable-inbox/object.ts` |
| `INBOUND_ANALYSIS_ENABLED` | ingest, app | `false` | Enables inbound-copy analysis only when explicitly set to `true`. | `src/ingest/inbound/edge.ts` |
| `PUBLIC_HOSTED_ASSET_ORIGIN` | app, public | `<public-host>` HTTPS origin | Origin used when the app renders hosted BIMI asset URLs. | `src/workers/app.ts`, `src/workers/public.ts` |
| `RELAY_FROM_ADDRESS` | relay | `<relay-sender-address>` | Fixed sender used by the isolated relay Worker; it is never caller-selected. | `src/workers/relay.ts` |
| `TELEMETRY_SERVICE_NAME` | ingest, processor, app, report_auth_dns, mcp, smtp_probe, public, relay_control, relay | `prd-trustheader-<worker>` | Deployed service name stamped on ingest telemetry and direct OTLP exports across all nine Workers. | `src/observability/otlp.ts` |

### Optional source-read variables

These controls are intentionally absent from `wrangler.jsonc`; the code applies the stated default.

| Key | Default | Purpose | Source reader |
| --- | --- | --- | --- |
| `DEMO_MODE` | `false` | Adds the demo-only response hint when enabled. | `src/workers/app.ts` |
| `RAW_ARCHIVE_RETENTION_DAYS` | Keep forever | Opts aggregate and TLS raw archives into bounded retention. | `src/workers/processor.ts` |

### Additional bindings

| Binding | Type | Purpose | Source reader |
| --- | --- | --- | --- |
| `INBOUND_ADMISSION_STATE` | Durable Object | Tenant-scoped inbound admission reservations. | `src/workers/ingest.ts` |
| `DURABLE_INBOX` | Durable Object | Bounded pre-queue durable inbox. | `src/workers/ingest.ts` |
| `INBOUND_EXTRACTION_COUNTER` | Durable Object | Inbound extraction loss counter. | `src/workers/ingest.ts` |
| `RELEASE_PROOF_STATE` | Durable Object | Public-owned one-shot permit state shared with the processor. Keeps the release probe out of tenant ingest state. | `src/workers/public.ts`, `src/workers/processor.ts` |
| `HOSTED_ASSETS` | R2 bucket | Hosted BIMI assets, never report archive or inbound-copy storage. | `src/workers/public.ts` |
| `PENDING_CHANGES_WORKFLOW` | Workflow | Durable approval-gated pending-change orchestration. | `src/workers/app.ts` |
| `MTA_STS_PUBLICATION_COORDINATOR` | Durable Object | Serializes MTA-STS publication transitions. | `src/workers/app.ts` |
| `PENDING_CHANGE_DETECTOR` | Service binding | After a scheduled assessment the processor calls the app's `PendingChangeDetector` to propose managed DNS changes for approval. Bootstrap attaches this binding after the app is deployed. | `src/coordination/handlers.ts` |
| `SMTP_PROBE` | Service binding | Private processor-to-probe RPC. | `src/coordination/handlers.ts` |
| `SMTP_PROBE_CONTAINER` | Durable Object and Container | Singleton SMTP STARTTLS probe runtime. | `src/workers/smtp-probe.ts` |
| `SMTP_PROBE_SIGNING_IDENTITIES_STORE` | Secrets Store secret | Processor signing-identity reader for probe requests. | `src/coordination/handlers.ts` |
| `SMTP_PROBE_VERIFYING_IDENTITIES_STORE` | Secrets Store secret | Probe verification-identity reader. | `src/workers/smtp-probe.ts` |
| `CHAT_THREAD_STATE` | Durable Object | Callback thread, replay, and rejection state. | `src/workers/public.ts` |
| `CHAT_PRODUCT` | Service binding | Private callback-to-product RPC. | `src/workers/public.ts` |
| `RELAY_CONTROL` | Service binding | Route-less relay admission and state RPC. | `src/workers/relay.ts` |

### Source-reader index

This compact index supplies the source-reader evidence for every pre-existing deployment row above;
the policy check rejects a documented name when neither a deployed declaration nor a source read
remains. It deliberately records source paths, not deployment identifiers or values.

| Declarations | Source reader |
| --- | --- |
| `DB`, `ARCHIVE`, `INGEST_QUEUE`, `INGEST_RATE_LIMITER`, `INBOUND_ADMISSION_STATE`, `DURABLE_INBOX`, `INBOUND_EXTRACTION_COUNTER` | `src/workers/ingest.ts` |
| `DURABLE_INBOX_BYTE_CAPACITY`, `DURABLE_INBOX_OBJECT_CAPACITY`, `DURABLE_INBOX_ACTIVE_IDENTITY_CAPACITY` | `src/ingest/durable-inbox/object.ts` |
| `CACHE`, `REFERENCE_DATA`, `ANALYTICS`, `EMAIL`, `INGEST_DLQ`, `TENANT_COORDINATOR`, `TELEMETRY_SUBJECT_KEY_SECRET_STORE`, `RELEASE_PROOF_STATE` | `src/workers/processor.ts` |
| `WEBHOOK_SIGNING_SECRET_STORE` | `src/workers/processor.ts` |
| `ALERT_CHANNEL_APPROVED_HOSTS_STORE` | `src/alerting/channels/approval.ts` |
| `PENDING_CHANGE_DETECTOR`, `SMTP_PROBE`, `BLOCKLIST_DQS_KEY_STORE`, `SMTP_PROBE_SIGNING_IDENTITIES_STORE` | `src/coordination/handlers.ts` |
| `ASSETS`, `AUTHENTICATED_API_RATE_LIMITER`, `MTA_STS_PUBLICATION_COORDINATOR`, `REPORT_AUTH_DNS`, `PENDING_CHANGES_WORKFLOW`, `HOSTED_ASSETS`, `DEMO_MODE` | `src/workers/app.ts` |
| `ACCESS_TEAM_DOMAIN_STORE`, `ACCESS_POLICY_AUD_STORE` | `src/security/access.ts` |
| `REPORT_AUTH_DNS_TOKEN_STORE`, `REPORT_AUTH_ZONE_ID_STORE`, `DNS_PROOF_ALLOWLIST`, `HOSTED_SPF_PROOF_PARENT_ALLOWLIST` | `src/workers/report-authorization-dns.ts` |
| `TLSRPT_RATE_LIMITER`, `CHAT_THREAD_STATE`, `CHAT_PRODUCT` | `src/workers/public.ts` |
| `SMTP_PROBE_CONTAINER`, `SMTP_PROBE_VERIFYING_IDENTITIES_STORE` | `src/workers/smtp-probe.ts` |
| `RELAY_CONTROL`, `RELAY_FROM_ADDRESS` | `src/workers/relay.ts` |
| `REPORTING_DOMAIN`, `DEFAULT_TENANT_ID`, `OUT_OF_SCOPE_MAIL_DISPOSITION`, `INGEST_RECIPIENT_WINDOW_LIMIT` | `src/workers/ingest.ts` |
| `INBOUND_ANALYSIS_ENABLED` | `src/ingest/inbound/edge.ts` |
| `NOTIFICATION_FROM_ADDRESS`, `APPLICATION_BASE_URL`, `MAX_RAW_REPORT_BYTES`, `PUBLIC_HOSTED_ASSET_ORIGIN` | `src/workers/app.ts` |
| `MAX_DECOMPRESSED_BYTES` | `src/workers/processor.ts` |
| `INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE`, `INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY` | `src/ingest/inbound/admission.ts` |
| `DETAIL_RETENTION_DAYS` | `src/workers/processor.ts` |
| `INBOUND_EVIDENCE_RETENTION_DAYS` | `src/workers/processor.ts` |
| `ASSESSMENT_SCHEDULE`, `AUDIT_RETENTION_DAYS`, `CORRESPONDENT_ASSESSMENT_BUDGET`, `FAILURE_REPORT_RETENTION_DAYS`, `RAW_ARCHIVE_RETENTION_DAYS` | `src/workers/processor.ts` |
| `BLOCKLIST_ENABLED` | `src/coordination/handlers.ts` |
| `LOOKALIKE_ENABLED`, `LOOKALIKE_MAX_DOMAINS`, `LOOKALIKE_CT_QUERY_BUDGET`, `LOOKALIKE_COMMUNITY_ENDPOINT` | `src/coordination/lookalike.ts` |
| `DNS_RESOLVER_PRIMARY`, `DNS_RESOLVER_SECONDARY` | `src/coordination/handlers.ts` |
| `OTLP_EXPORT_ENDPOINT`, `OTLP_EXPORT_AUTHORIZATION_STORE` | `src/observability/otlp.ts` |
| `TELEMETRY_SERVICE_NAME` | `src/workers/processor.ts` |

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
| `ALERT_CHANNEL_APPROVED_HOSTS` | `ALERT_CHANNEL_APPROVED_HOSTS_STORE` | processor, app                                                   | Yes                                                    | Operator-controlled allowlist of hosts outbound delivery channels may target. Resolution is `required: true`; a missing or invalid value throws rather than falling back.                                                                                         |
| `ACCESS_TEAM_DOMAIN`           | `ACCESS_TEAM_DOMAIN_STORE`           | app                                                              | Yes                                                    | Cloudflare Access team issuer origin used by in-code JWT verification.                                                                                                                                                                                         |
| `ACCESS_POLICY_AUD`            | `ACCESS_POLICY_AUD_STORE`            | app                                                              | Yes                                                    | Access application audience tag used by in-code JWT verification.                                                                                                                                                                                              |
| `ACCESS_ADMIN_IDENTITIES`      | `ACCESS_ADMIN_IDENTITIES_STORE`      | app                                                              | No on Cloudflare Workers; required at startup in Docker Compose unless open bootstrap is enabled | Comma-separated Access identities that receive the configured-admin role. A configured Store value is authoritative; an unreadable or blank Store value fails closed instead of falling back to the direct secret.                                             |
| `REPORT_AUTH_DNS_TOKEN`        | `REPORT_AUTH_DNS_TOKEN_STORE`        | report_auth_dns                                                  | Yes, for external DMARC authorisation publication      | Least-privilege Cloudflare API token, scoped to DNS Read and DNS Edit on the reporting zone only.                                                                                                                                                              |
| `REPORT_AUTH_ZONE_ID`          | `REPORT_AUTH_ZONE_ID_STORE`          | report_auth_dns                                                  | Yes, for external DMARC authorisation publication      | Identifies the reporting zone the token above may write to.                                                                                                                                                                                                    |
| `OUT_OF_SCOPE_MAIL_FORWARD_TO` | `OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE` | ingest                                                           | Only when `OUT_OF_SCOPE_MAIL_DISPOSITION` is `forward` | Verified forwarding destination for mail outside `REPORTING_DOMAIN`. The Store binding is resolved only when the forwarding path executes; self-hosted deployments may retain the direct secret when no Store binding is configured.                           |
| `OTLP_EXPORT_AUTHORIZATION`    | `OTLP_EXPORT_AUTHORIZATION_STORE`    | ingest, processor, report_auth_dns, app, public, mcp, smtp_probe | No — direct OTLP stays off without it                  | Complete collector `Authorization` header value. A configured Store binding is authoritative; a deployment without that binding may use the direct Worker-secret fallback. Pair it with `OTLP_EXPORT_ENDPOINT`; never put it in tracked config or diagnostics. |
| `BLOCKLIST_DQS_KEY`            | `BLOCKLIST_DQS_KEY_STORE`            | processor                                                        | Only when blocklist checking is enabled                | Provider DNS-query key, resolved from Secrets Store first; self-hosters may use a direct secret when no store binding exists.                                                                                                                                  |
| `MCP_AUTH_TOKEN`               | `MCP_AUTH_TOKEN_STORE`               | mcp                                                              | Yes                                                    | High-entropy bearer token for the read-only MCP endpoint. An unreadable or blank configured Store binding returns an unavailable response and never falls back to the direct secret.                                                                           |

In the self-hosted Docker Compose flavour, `deploy/compose/config.mjs` requires at least one
non-empty identity in `ACCESS_ADMIN_IDENTITIES` at startup unless `ALLOW_OPEN_BOOTSTRAP=true` (or
`1`) is set; see `deploy/compose/README.md`. Before upgrading an existing Compose deployment, set
at least one administrator identity or explicitly opt in to open bootstrap. Otherwise startup fails,
even if roles are already stored. Cloudflare Workers deployments keep the bootstrap-open
behaviour described in [security/roles.md](../security/roles.md#bootstrap-open-state).

| Setting | Default | Purpose |
| --- | --- | --- |
| `ALLOW_OPEN_BOOTSTRAP` | Empty | Compose-only startup opt-in when no administrator identity is configured. `true` or `1` enables it, ignoring surrounding whitespace and case; startup logs a warning. |
| `OIDC_ISSUER` | Empty | HTTPS issuer URL for generic OIDC sign-in (matched verbatim against `iss`). Mutually exclusive with `ACCESS_TEAM_DOMAIN` and `ACCESS_POLICY_AUD`. |
| `OIDC_AUDIENCE` | Empty | Expected JWT `aud` claim for generic OIDC sign-in. |
| `OIDC_JWKS_URI` | Empty | HTTPS JWKS endpoint used to verify generic OIDC JWT signatures. |
| `OIDC_JWT_HEADER` | `authorization` | HTTP header carrying the OIDC JWT. Defaults to `Authorization: Bearer <token>`; any other valid header name is read as a raw JWT. |

In generic OIDC mode, any JWT carrying a non-empty `email` claim must also carry strict boolean
`email_verified: true`; otherwise verification fails closed with HTTP 403 (`access-denied`) before
email-based role resolution. Tokens without an `email` claim still authenticate using their
immutable `sub` claim where role resolution is not required.

## Values deliberately not in the repository

- **`OUT_OF_SCOPE_MAIL_FORWARD_TO`** is bound as a secret, never a variable, because it is a real
  mailbox address and this repository is
  public. A Secrets Store reference is
  authoritative when configured; the direct Worker secret remains a compatibility path only when
  no Store binding exists. Tracked configuration never assigns the value.
- **D1 database ID, KV namespace ID, Secrets Store IDs and custom-domain hostnames** are not
  committed as live values. Tracked `wrangler.jsonc` carries synthetic placeholder identifiers and
  `.example.invalid` hostnames. During local preflight (`--preflight`), `scripts/ci/resolve-config.mjs`
  writes synthetic placeholder IDs to an ephemeral file outside the repository; during production
  releases (`--deployment-environment production`), it reads live values from
  `DEPLOYMENT_PROTECTED_CONFIG`, validates each identifier, and strips `ACCESS_TEAM_DOMAIN` and
  `ACCESS_POLICY_AUD` from `app.vars` if either was ever accidentally committed there, since both
  belong in Secrets Store. See [deployment](deployment.md) for where this fits in the pipeline.
- **Self-hosted infrastructure identifiers** are supplied by each operator in their own deployment
  configuration. See [self-hosting](../operators/self-hosting.md).

## Cross-references

- Ingest hardening ceilings: [ingest/hostile-input.md](../ingest/hostile-input.md).
- Access JWT verification and the Secrets Store resolution pattern's security role:
  [architecture/security-boundaries.md](../architecture/security-boundaries.md).
- Deployment-time configuration resolution and the preflight gate: [operations/deployment.md](deployment.md).
- Telemetry destinations and sampling: [operations/observability.md](observability.md).
- Full self-hosting bootstrap, including how to create each bound resource: [operators/self-hosting.md](../operators/self-hosting.md).
