---
kind: reference
reader: operator
---

# Observability

Where TrustHeader's telemetry goes, the closed vocabulary its Workers emit against, the API error
taxonomy, and the dashboard and alert definitions the repository carries as code. For debugging a
specific ingest failure rather than reading this reference, start at
[ingest-not-producing-reports](../runbooks/ingest-not-producing-reports.md).

## Destinations

All nine Worker environments (`smtp_probe`, `ingest`, `processor`, `report_auth_dns`, `app`,
`public`, `mcp`, `relay_control`, `relay`) declare an `observability` block in `wrangler.jsonc`.
All nine enable native log export to `grafana-logs` (`head_sampling_rate: 1`, `persist: false`).
The seven Workers that run the direct OTLP exporter (`smtp_probe`, `ingest`, `processor`,
`report_auth_dns`, `app`, `public`, `mcp`) keep native trace export disabled (`enabled: false`) so
direct traces carry `deployment.environment.name` without creating duplicate trace services. The
two relay Workers (`relay_control`, `relay`) do not run the in-code exporter yet and keep native
trace export enabled to `grafana-traces` (`head_sampling_rate: 1`, `persist: false`).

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
   direct-export service (see below), `telemetry.export.mode` equal to `direct`, and
   `dmarc.deployment.run_id` equal to
   the deploying workflow's run id plus attempt, together with the direct-export scope
   `dmarc-reporties.direct-otlp`. The mode and deployment attributes are present on logs, traces and
   metrics and distinguish this deployment's direct path from platform forwarding. Confirm both
   `dmarc.worker.operations` and `dmarc.worker.operation.duration` metrics for each Worker that
   received known traffic. Logs and traces are sampled evidence: query them after enough independent
   operations for the probability below, and record the operation count and query window rather than
   requiring either from one operation.
4. Check the collector's rejected-data and authentication diagnostics if one signal is absent. Do not
   print the authorization value while doing so.

Direct export uses each Worker's deployed `TELEMETRY_SERVICE_NAME` binding (`prd-trustheader-<worker>`),
matching the ingest telemetry service naming. Mimir exposes the operation count as
`dmarc_worker_operations_total`; use the `service_name` label for the production Workers:

```promql
sum by (service_name, dmarc_operation) (
  count_over_time(dmarc_worker_operations_total{service_name=~"prd-trustheader-(ingest|processor)",deployment_environment_name="production"}[1h])
)
```

This query counts samples to check arrival, not the number of successful operations. For queries
that span the service-name cutover, include the historical `dmarc-reporties-ingest` and
`dmarc-reporties-processor` values and keep `service_name` in the grouping. The OTLP metric names
have not changed. The edge-outcome marker is a native log; see the
[inbound capture runbook](../runbooks/inbound-structure-capture.md#check-whether-a-qualifying-copy-reached-the-edge).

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

### Service-graph edges for storage bindings

Direct OTLP `CLIENT` spans for Cloudflare D1, KV and Durable Object bindings emit
`service.peer.name` and `db.system.name` set to the Cloudflare service name (`cloudflare-d1`,
`cloudflare-kv` or `cloudflare-durable-object-sql`) and carry the Worker binding name (`DB`,
`CACHE`, `TENANT_COORDINATOR`) in the span name. They deliberately omit `db.namespace`.

This choice belongs in the emitted span attributes rather than in trace backend configuration:

- Grafana Tempo's `metrics_generator.processor.service_graphs` checks `database_name_attributes`
  in default order (`db.namespace`, `db.name`, `db.system`, `db.system.name`) and resolves the
  database `server` node via `peer.service`, `server.address`, `network.peer.address`, and then
  the matched database attribute without reading `service.peer.name`. On managed Grafana Cloud
  Tempo you cannot edit `database_name_attributes`, and on a shared self-hosted Tempo changing it
  affects unrelated services that expect per-database node names.
- The OpenTelemetry Collector `servicegraph` connector defaults `database_name_attributes` to
  `["db.name", "db.namespace"]` and assigns the matched attribute directly to `server`, ignoring
  `peer.service` and `server.address`.
- Re-introducing deprecated `peer.service` would violate OpenTelemetry semantic conventions
  `v1.43.0` (forcing a span-wide deprecation exemption in Weaver live-check) and still leave the
  OpenTelemetry Collector `servicegraph` connector naming nodes after `db.namespace`.
- Under OpenTelemetry database semantic conventions, `db.namespace` is conditionally required only
  when a database name is available; a Cloudflare Worker `env` binding name is a runtime binding
  identifier rather than a database name.

If you run a self-hosted Tempo or OpenTelemetry Collector release that predates `db.system.name`
in default service-graph attribute lists, include `service.peer.name` and `db.system.name` in
`peer_attributes` and `database_name_attributes`.

Verify live service-graph naming per storage service separately from external HTTPS and R2 edges,
and check operation arrival in the same window so an absence of traffic is not mistaken for a
naming change:

```promql
sum by (client, server, connection_type) (
  increase(traces_service_graph_request_total{client=~"prd-trustheader-.*",server=~"cloudflare-d1|DB"}[1h])
)
```

```promql
sum by (client, server, connection_type) (
  increase(traces_service_graph_request_total{client=~"prd-trustheader-.*",server=~"cloudflare-kv|CACHE"}[1h])
)
```

```promql
sum by (client, server, connection_type) (
  increase(traces_service_graph_request_total{client=~"prd-trustheader-.*",server=~"cloudflare-durable-object-sql|AUTHENTICATED_API_RATE_LIMITER|CHAT_THREAD_STATE|DURABLE_INBOX|INBOUND_ADMISSION_STATE|INBOUND_EXTRACTION_COUNTER|MTA_STS_PUBLICATION_COORDINATOR|RELEASE_PROOF_STATE|SMTP_PROBE_CONTAINER|TENANT_COORDINATOR"}[1h])
)
```

Each query must return positive `increase(...)` on the Cloudflare service label (`cloudflare-d1`,
`cloudflare-kv`, `cloudflare-durable-object-sql`) and zero new increase on the binding label. An
empty result means no sampled traffic reached that storage service in the window (unproven), not
that the naming is fixed. Check external HTTPS (`external-https` and allowlisted hosts) and R2
edges in their own query so healthy outbound traffic never masks missing or misnamed storage edges.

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

When the native tracing provider is supplied, these named spans carry `ingest.correlation_id`,
an opaque key that can link matching spans for the same report. The direct exporter emits different
operation and client spans. Its operation correlation ID is not the named-span schema and does not
establish a receipt-to-storage trace.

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
| `invalid-request`         | 400 (413 when a JSON body passes the size limit of its route; 409 for conflicts such as a concurrent delivery channel change or report disposition override) | The request body or parameters failed validation.                                      |
| `method-not-allowed`      | 405                                                                                                 | The route exists but not for this HTTP method; the response carries an `allow` header. |
| `route-not-found`         | 404                                                                                                 | No handler matches the request path.                                                   |
| `resource-not-found`      | 404                                                                                                 | The route matched but the referenced resource does not exist.                          |
| `internal-error`          | 500 (503 in one case: a temporarily unavailable MTA-STS preview)                                    | An unexpected failure with no more specific code.                                      |

Every response envelope is `{"apiVersion": "v1", "status": "error", "error": {"code", "message"}}` —
the `code` field is what a caller should branch on; the `message` is not guaranteed stable text.

## Apply the Grafana alerts and dashboard

Worker releases do not apply Grafana configuration. After releasing changes to the operational
rules (`src/observability/alerts.ts`) or dashboard (`src/observability/dashboard.ts`),
re-apply them from the released checkout. The recipe manages the **TrustHeader** top-level folder
(UID `trustheader`), its **TrustHeader operations** alert group and the **Ingest diagnostics**
dashboard. Grafana evaluates these operational rules independently of D1 product alerts. The old
per-domain Grafana no-report template is retired and is not applied.

The **SMTP admission budget exhausted** warning (UID `dmarc-ingest-smtp-admission`) fires when a
`smtp-admission-exhausted` log event appears in the last `5m`. The ingest Worker emits this warning
with `outcome` set to `rejected` when a sender or recipient budget rejects mail before archival or
queueing. Check receipt and rejection rates against the configured
[SMTP budget](limits.md#admission-and-api-rate-limits) before changing limits. When no data is
available, the rule is OK; a query error is reported as an error.

1. Run `just setup` in the checkout if the locked dependencies are not installed. Verify the
   intended Grafana stack and API origin privately. Use the API origin itself, not a browser URL
   that redirects to another host. Provide these variables in the operator's shell through private
   configuration, with shell tracing off:

   | Variable | Set to |
   | --- | --- |
   | `GRAFANA_PROVISION_ORIGIN` | The verified HTTPS API origin, without a path or trailing slash. |
   | `GRAFANA_PROVISION_TOKEN_FILE` | The absolute path to the protected service-account token file. Use an account that can read the existing contact point and the Loki and Tempo data sources, read the folder and its resources, and create or update the managed rules and dashboard. Folder creation permission is only needed on the first apply if the folder does not exist. Scope writes to this folder where the stack allows. |
   | `GRAFANA_PROVISION_CONTACT_POINT` | The exact Grafana contact point name for the owner's existing operational notifications. Copy it privately from **Alerting > Contact points**. This is the name, not a recipient address or webhook URL. |

2. In an interactive terminal run `just grafana-provision`. Approve the confirmation only after
   verifying the stack and contact point. Do not bypass it. Run only one apply at a time, and do not
   move or edit these resources during an apply. The recipe verifies the existing contact point and
   data sources before writing. It does not create or edit contact points or notification policies.
   The rules are enabled on apply, so Grafana can send normal notifications if a condition is met.
3. Record the redacted read-back summary. It lists the folder, dashboard and rule UIDs, confirms
   routing to the configured point and reports the number of writes. A second confirmed apply on
   the same release should report `"writes":0`. If a write fails partway through, check the reported
   operation and re-apply after correcting the cause; there is no automatic rollback. If a UID is
   already used outside the named folder or group, stop and inspect it rather than moving or
   overwriting the other resource. If a folder with the same name and a different UID already
   exists, resolve that conflict manually before retrying.
4. For the first rollout, verify that the rule evaluations are not in error. Separately, open the
   existing contact point with **Edit**, choose **Test**, and send one predefined test notification
   without saving any changes. Confirm the owner received it. This proves delivery from Grafana;
   it does not prove that any particular alert condition fired. Record the outcome without the
   contact point name or destination. The recipe itself does not send a test.

## Where to look first when ingest looks wrong

In **Ingest diagnostics**, start with the report stats, then use the throughput and failure panels
to see when a change began. The Loki panels select the production ingest and processor services
for `ingest.metric`. They also include the fallback names for this same event schema so that a lookback
across the cutover retains those counts. Do not treat historic matches as proof of current traffic.

**Production ingest Worker traces** searches Tempo by the production `resource.service.name`
values. Use it to inspect spans from either Worker, not to follow a report from receipt to storage.
Do not add the legacy service names as a fallback for this view or use the old named-span filters
for direct OTLP operation spans.

For an inbound copy, use **Inbound capture edge outcomes** and the
[inbound capture runbook](../runbooks/inbound-structure-capture.md#check-whether-a-qualifying-copy-reached-the-edge).
For operation-counter arrival use the [Mimir query above](#verify-arrival) in the configured metrics
data source. The dashboard's report counts are from Loki and do not substitute for that check.
For report triage in the application, see
[ingest-not-producing-reports](../runbooks/ingest-not-producing-reports.md).

## Cross-references

- Generated OpenTelemetry semantic conventions (metrics, spans, resources and custom attributes): [telemetry.md](../telemetry.md).
- Every configuration key and secret referenced above: [operations/configuration.md](configuration.md).
- Where these Workers are deployed from: [operations/deployment.md](deployment.md).
- Ingest hardening this telemetry observes: [ingest/hostile-input.md](../ingest/hostile-input.md).
- Ingest triage runbook: [runbooks/ingest-not-producing-reports.md](../runbooks/ingest-not-producing-reports.md).
