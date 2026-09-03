# Observability

Where TrustHeader's telemetry goes, the closed vocabulary its Workers emit against, the API error
taxonomy, and the dashboard and alert definitions the repository carries as code. For debugging a
specific ingest failure rather than reading this reference, start at
[ingest-not-producing-reports](../runbooks/ingest-not-producing-reports.md).

## Destinations

All seven Worker environments (`smtp_probe`, `ingest`, `processor`, `report_auth_dns`, `app`, `public`, `mcp`)
declare an `observability` block in `wrangler.jsonc`, and every one is configured identically:

| Signal | Destination slug | `head_sampling_rate` | `persist` |
| ------ | ---------------- | -------------------- | --------- |
| Logs   | `grafana-logs`   | `1` (100 percent)    | `true`    |
| Traces | `grafana-traces` | `1` (100 percent)    | `true`    |

`persist: true` retains events in the Cloudflare dashboard in addition to exporting them; `persist:
false` would export without retaining them there. Sampling is currently unthrottled across every
environment — every log line and every trace is exported, not a fraction of them.

**Enabling logs does not enable traces.** They are two independent `enabled: true` switches under one
`observability` key, each with its own `destinations` array. A typo under this key — a misspelled
destination slug, a block nested wrong — is a warning at deploy time, not a build error, so a Worker
can deploy successfully with tracing silently off while logging continues to work. Verify both blocks
after touching a Worker's `wrangler.jsonc` entry, not just one.

The observability source itself (`src/observability/`) is written to target this stack only —
`OBSERVABILITY_STACK = "m7kni"` in `src/observability/telemetry.ts:9` — deliberately, so that reusing
this module for a different stack is a visible, intentional change rather than an accident.

## Direct OTLP export (optional)

The platform observability configuration above remains supported. An operator may additionally turn
on direct OTLP/HTTP JSON export by providing an endpoint, a deployment run identity, and one
authorization source below to **every** Worker environment:

| Name                              | Kind                  | Meaning                                                                                                                                                                                                                |
| --------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTLP_EXPORT_ENDPOINT`            | Worker variable       | HTTPS OTLP base endpoint, for example `https://<collector>/otlp`; the exporter appends `/v1/logs`, `/v1/traces`, and `/v1/metrics`.                                                                                    |
| `OTLP_DEPLOYMENT_RUN_ID`          | Worker variable       | Release-automation identity shaped as `<workflow-run-id>.<attempt>`. It is emitted as the `dmarc.deployment.run_id` resource attribute so collector evidence can be tied to the deployment that produced it.           |
| `OTLP_EXPORT_AUTHORIZATION_STORE` | Secrets Store binding | Preferred complete HTTP `Authorization` header value for the collector. Its asynchronous value is read only inside `ctx.waitUntil()` and must never be put in configuration, logs, diagnostics, or a shell transcript. |
| `OTLP_EXPORT_AUTHORIZATION`       | Worker secret         | Direct-secret fallback for deployments without a Store binding. It is used only when `OTLP_EXPORT_AUTHORIZATION_STORE` is not configured and is subject to the same no-output rule as the stored value.                |

Direct export is **off** unless the endpoint, deployment identity, and one authorization source are
present and non-empty, the endpoint is an HTTPS base URL with no embedded credentials, query, or
fragment, and the deployment identity has the required numeric `<run>.<attempt>` shape. A configured
Store is authoritative: an unreadable or blank stored value suppresses that telemetry batch and
never falls back to `OTLP_EXPORT_AUTHORIZATION`. Any unusable setting leaves the existing platform
mode unchanged and performs no direct network request.

The exporter uses `ctx.waitUntil()` after the application operation has completed. It has no
module-scoped queue: a Worker isolate can serve unrelated requests, so cross-request buffering would
be both unbounded and unsafe. Each request-local batch contains at most 32 operation events and each
signal payload is capped at 64 KiB. Metrics are emitted for the bounded batch; logs and traces use a
10 percent head sample together. This gives a useful operation count/duration series while limiting
log/trace volume. Direct export does not delay the response, and a timeout, failed DNS lookup,
non-success response, or collector outage is discarded without changing application behaviour.

Only closed, privacy-safe fields enter the payload: Worker script name, deployment run identity,
closed operation/outcome, bounded method/status, timestamps, and the already-opaque correlation ID.
The exporter does not send request URLs, raw report data, email addresses, monitored domains, tenant
identifiers, request bodies, response bodies, the endpoint, or either authorization value.

### Verify arrival

1. Bind the same environment-isolated authorization Store entry by reference to every Worker, set
   the endpoint, and let release automation set `OTLP_DEPLOYMENT_RUN_ID`; then deploy the same
   revision to all Worker environments. Inspect binding metadata only. Never read the authorization
   value back for proof.
2. Exercise multiple independent ordinary requests or Worker operations. Their responses are
   request-path proof only; they do not prove telemetry arrived because export is intentionally
   asynchronous.
3. Query the configured collector for resource attributes `service.name` equal to the expected
   Worker script, `telemetry.export.mode` equal to `direct`, and `dmarc.deployment.run_id` equal to
   the deploying workflow's run id plus attempt, together with the direct-export scope
   `dmarc-reporties.direct-otlp`. The mode and deployment attributes are present on logs, traces and
   metrics and distinguish this deployment's direct path from platform forwarding. Confirm both
   `dmarc.worker.operations` and `dmarc.worker.operation.duration` metrics for each Worker that
   received known traffic. Logs and traces are sampled evidence: query them after enough independent
   operations for the probability below, and record the operation count and query window rather than
   requiring either from one operation.
4. Check the collector's rejected-data and authentication diagnostics if one signal is absent. Do not
   print the authorization value while doing so.

The direct signal is operational telemetry, not delivery or request-success proof. A sampled-out log
or trace is expected; a metric point for every operation remains the availability signal. Logs and
traces share one 10 percent decision per operation, so the probability that both remain absent after
`n` independent operations is `0.9^n` (about 0.97 percent after 44 operations). Do not change the
sampling contract to force a proof. Instead, exercise enough ordinary operations for the relevant
Worker, query each signal by the two resource attributes above, and record the operation count and
query window. A missing metric after known traffic is not explained by sampling and requires wiring
or collector diagnostics.

A Worker that received no known operation, a query that could not be run, or an unavailable signal
is unproven. None is a pass, and native platform telemetry must not be substituted for direct-export
arrival evidence.

## Structured telemetry vocabulary

`src/observability/telemetry.ts` defines a closed schema, `dmarc-reporties.ingest.telemetry.v1`, so
the fields below are the complete set — nothing outside them is emitted under this schema.

### Ingest counters

Five bounded counters, all named `dmarc.ingest.reports.*`, unit `{report}`:

| Metric                          | Meaning                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `dmarc.ingest.reports.received` | Reports accepted by the email receipt boundary.                                 |
| `dmarc.ingest.reports.parsed`   | Reports successfully parsed by the queue consumer.                              |
| `dmarc.ingest.reports.deduped`  | Reports identified as already stored.                                           |
| `dmarc.ingest.reports.failed`   | Reports that reached a final processing failure, including dead-letter records. |
| `dmarc.ingest.reports.unknown`  | Reports or payloads that could not be classified.                               |

### Closed dimensions

| Dimension                   | Values                                                                          |
| --------------------------- | ------------------------------------------------------------------------------- |
| `stage` (`IngestStage`)     | `email`, `queue`, `decode`, `parse`, `storage`, `dlq`                           |
| `outcome` (`IngestOutcome`) | `accepted`, `success`, `duplicate`, `failed`, `unknown`, `retry`, `dead-letter` |
| `worker` (`IngestWorker`)   | `ingest`, `processor`                                                           |

A caller cannot introduce a new label value outside these sets — every emission path resolves through
`safeStage`, `safeOutcome` and `safeWorker`, each of which falls back to a safe default (`queue`,
`failed`, or a stage-derived worker) rather than emitting an unrecognised value.

### Named spans

| Span                     | Emitted around            |
| ------------------------ | ------------------------- |
| `receive email`          | Email receipt             |
| `publish ingest queue`   | Queue publish             |
| `process ingest message` | Queue consumer processing |
| `decode report`          | Payload decode            |
| `parse report`           | Report parsing            |
| `store report`           | Storage write             |
| `record dead letter`     | Dead-letter recording     |

Every span and metric carries an `ingest.correlation_id` (validated as a ULID or UUID, or replaced
with a fresh one), so a single report's path from receipt through storage can be traced across the
`ingest` and `processor` Workers by that one opaque ID.

### Reporter and domain pseudonymisation

Where present, `reporter` and `domain` are never logged or added as span attributes in raw form. They
are HMAC-SHA-256 keyed with the `TELEMETRY_SUBJECT_KEY_SECRET` deployment secret
(`opaqueSubjectKey`, `src/observability/telemetry.ts:272`) into a 16-hex-character `reporter_key` /
`domain_key`. Without the secret configured, these keyed dimensions are omitted entirely rather than
falling back to the raw value. See [configuration](configuration.md) for the secret's resolution.

## API error taxonomy

`src/api/http.ts` defines a closed `ApiErrorCode` union. Every API error response carries one of these
codes and the corresponding HTTP status observed at its call sites across `src/api/`:

| Code                      | Typical HTTP status                                                                                 | Meaning                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `authentication-required` | 401                                                                                                 | No Access JWT was presented.                                                           |
| `access-denied`           | 403                                                                                                 | A JWT was presented but verification or authorisation failed.                          |
| `rate-limit-exceeded`     | 429                                                                                                 | The authenticated API rate limiter rejected the request.                               |
| `configuration-error`     | 500                                                                                                 | A required secret or binding is missing, unreadable or malformed at request time.      |
| `invalid-request`         | 400 (409 in one conflict case: an overridden report disposition that changed underneath the caller) | The request body or parameters failed validation.                                      |
| `method-not-allowed`      | 405                                                                                                 | The route exists but not for this HTTP method; the response carries an `allow` header. |
| `route-not-found`         | 404                                                                                                 | No handler matches the request path.                                                   |
| `resource-not-found`      | 404                                                                                                 | The route matched but the referenced resource does not exist.                          |
| `internal-error`          | 500 (503 in one case: a temporarily unavailable MTA-STS preview)                                    | An unexpected failure with no more specific code.                                      |

Every response envelope is `{"apiVersion": "v1", "status": "error", "error": {"code", "message"}}` —
the `code` field is what a caller should branch on; the `message` is not guaranteed stable text.

## Dashboard and alert definitions carried as code

`src/observability/dashboard.ts` and `src/observability/alerts.ts` define one ingest-diagnostics
dashboard and four alert rules as TypeScript, not as anything applied automatically at deploy time.

### `Ingest diagnostics` dashboard

UID `dmarc-ingest-diagnostics`, an 11-panel dashboard covering: stat panels for each of the five
ingest counters; a `Pipeline throughput` timeseries across all five; a `Failures by category`
timeseries grouped by `stage`; two tables breaking every counter down by `reporter_key` and by
`domain_key`; a trace-lookup table joining the `receive email`, `publish ingest queue` and `process
ingest message` spans on a shared correlation ID; and a recent-events log panel scoped to failed and
unknown outcomes only. The default time range is the last 30 days. Its `folderUid` is `null` in
source, and the module's own comment records why: dashboard folder placement is account state, not
something the repository contract freezes — the root integration pass resolves the destination folder
at publish time.

### Alert rules

| Rule                                    | Detects                                                                                                            | Threshold                            | Severity |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | -------- |
| `dmarc-ingest-no-report`                | No `received` counter events for a domain key inside its established reporting interval                            | `< 1` count in that interval         | warning  |
| `dmarc-ingest-unknown-spike`            | `unknown`-outcome reports as a share of received reports, evaluated over a 5-minute window and held for 15 minutes | `> 0.05` (5 percent)                 | warning  |
| `dmarc-ingest-dlq-spike`                | Dead-lettered reports as a share of received reports, evaluated over a 5-minute window and held for 15 minutes     | `> 0.01` (1 percent)                 | critical |
| `dmarc-ingest-dlq-terminal-record-fail` | A DLQ message reached its terminal attempt while D1 recording still failed                                         | `> 0` structured events in 5 minutes | critical |

The no-report rule is a template: `createNoReportAlert` instantiates one concrete alert per monitored
domain key, deriving the query range from that domain's established reporting interval and requiring
an opaque domain key as input.

## Where to look first when ingest looks wrong

Start with the ingest-diagnostics dashboard's five stat panels to see which stage is absorbing
reports, then the pipeline-throughput and failures-by-category timeseries to see when it started. The
correlation-ID trace table lets you follow one specific report from `receive email` through
`process ingest message`. For the step-by-step triage procedure, see
[ingest-not-producing-reports](../runbooks/ingest-not-producing-reports.md).

## Cross-references

- Every configuration key and secret referenced above: [operations/configuration.md](configuration.md).
- Where these Workers are deployed from: [operations/deployment.md](deployment.md).
- Ingest hardening this telemetry observes: [ingest/hostile-input.md](../ingest/hostile-input.md).
- Ingest triage runbook: [runbooks/ingest-not-producing-reports.md](../runbooks/ingest-not-producing-reports.md).
