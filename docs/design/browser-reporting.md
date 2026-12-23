---
kind: design
reader: contributor
design_status: proposed
---

# Browser reporting ingest

This page records a design. For how it works today, see
[Receiving reports](../ingest/receiving-reports.md).

## Decision

Browser reporting is a **second, public ingest pipeline** for reports generated
by user agents. It is not an extension of the mail parser or `IngestMessage`.
The new pipeline accepts Reporting API batches and the narrowly scoped legacy
CSP format, archives a bounded raw payload, queues a pointer, normalises only
supported report types, and produces tenant-scoped detail and rollup data.

The public `dmarc-reporties-public` Worker owns the HTTP edge route. It remains
separate from the authenticated app Worker: it has no Access session, no
dashboard route, and no mutating operator API. A new non-public browser
processor consumes a dedicated queue. This keeps anonymous browser input out of
both the authenticated Worker and the email parser while retaining the existing
public Worker as the only public HTTP boundary.

This is a next-major-version design. No browser endpoint, binding, migration,
or header-management feature is introduced by this document.

## Standards and endpoint contract

The Reporting API defines named endpoints with `Reporting-Endpoints`; an entry
is a potentially trustworthy URL. It batches reports as a JSON list and POSTs
them with `Content-Type: application/reports+json`. Delivery is deliberately
best effort: user agents choose when and whether to attempt delivery, and a
successful HTTP response only acknowledges receipt of that attempt.

The primary installation shape is therefore an operator-configured, versioned
endpoint URL:

```http
Reporting-Endpoints: security="https://reports.example.invalid/v1/browser/<browser-endpoint-token>"
Content-Security-Policy: default-src 'self'; report-to security; report-uri https://reports.example.invalid/v1/browser/<browser-endpoint-token>/csp
```

`<browser-endpoint-token>` is a server-generated 256-bit base64url value. It
is an opaque routing capability, not a user credential: it is necessarily
published in a site's security headers and must not grant dashboard access or
select a tenant supplied by the caller. Durable state holds only its SHA-256
digest; the plain value is shown once at endpoint creation and can be rotated
without changing the endpoint protocol version. The token is never copied into
queue messages, raw-object metadata, logs, traces, alerts, or user-visible
error messages.

| Source | Configuration | Accepted route and representation |
| --- | --- | --- |
| CSP Level 3 | `report-to security` names a Reporting API endpoint. `report-uri` is optional legacy compatibility; CSP specifies that `report-to` takes precedence where supported. | `POST /v1/browser/<token>` with an `application/reports+json` list containing type `csp-violation`; legacy `report-uri` posts one `application/csp-report` object to `/v1/browser/<token>/csp`. The legacy CSP request is no-CORS and ignores its response. |
| Network Error Logging | The `NEL` `report_to` member names a Reporting API endpoint group. Header generation remains explicit because the current NEL specification still illustrates the older `Report-To` registration form. | The Reporting API route receives type `network-error`; its body records network outcome information. |
| Permissions Policy | A `report-to` parameter names the Reporting API endpoint for a policy-controlled feature. | The Reporting API route receives type `permissions-policy-violation` or `potential-permissions-policy-violation`. |
| COOP and COEP | The HTML Standard gives their `report-to` structured-header parameter a **direct reporting endpoint URL**, rather than a Reporting API group name. | The same versioned route receives the browser-defined COOP/COEP report types. The parser treats these as an allowlisted family rather than assuming a fixed body from another report type. |

`/v1` is immutable. A later incompatible body contract uses `/v2/browser/...`;
the path token stays opaque and version-specific header snippets make the
selected version visible. The public route accepts no query parameters. It
returns `404` for an unknown, inactive, or malformed token and does not
distinguish those cases. It returns `405` with `Allow: POST, OPTIONS` for other
methods, `415` for unsupported media types, and `413` for a body above the
streaming cap.

Reporting API reports use CORS mode, and the Reporting API only sends
credentials to a same-origin endpoint. Endpoint setup therefore records one
canonical protected web origin per token. For a valid token and matching
`Origin`, `OPTIONS` and all successful Reporting API POST responses include the
exact `Access-Control-Allow-Origin`, `Vary: Origin`,
`Access-Control-Allow-Methods: POST, OPTIONS`, and a bounded
`Access-Control-Max-Age`; they never allow credentials or use `*`. A mismatched
or absent origin is rejected before reading a Reporting API body. This makes
cross-origin report delivery work without turning the route into a general CORS
collector. The CSP `report-uri` compatibility route is intentionally separate:
CSP defines it as no-CORS and ignores its response, so it cannot use `Origin`
as an admission authority. It relies on the opaque path, strict media type and
size limits, and the same tenant quota; an Origin value, if present, is
diagnostic only. Any browser behaviour that does not complete the Reporting API
CORS exchange is surfaced as an unsupported-delivery diagnostic, not silently
attributed.

## Public admission and hostile-input posture

Every request is hostile, even though it appears to come from a browser. It
can be sent directly by an attacker, and reports can contain URLs and short
snippets that are sensitive. The public handler follows this fixed order:

1. Match the exact versioned path and validate the fixed-format opaque token.
2. Resolve the token digest to an active tenant endpoint and verify `Origin` for
   the Reporting API route; legacy CSP has the deliberately narrower no-CORS
   exception described above.
3. Apply edge abuse control and the tenant coordinator's byte/batch admission
   before parsing; never make an unauthenticated caller choose a tenant key.
4. Accept only `application/reports+json` on the Reporting API route and
   `application/csp-report` on the legacy route. Ignore parameters only after
   normalising the media type.
5. Stream the body through a 256 KiB raw-byte ceiling. A missing or lying
   `Content-Length` is not a bypass: it is only an early rejection hint.
6. Tee the bounded stream once to R2 while calculating SHA-256. Do not buffer
   it, read it twice, or log it.
7. Enqueue an immutable pointer only after archival succeeds. Parsing,
   decompression (which is not expected for this JSON protocol), validation,
   and all D1 writes occur on the retriable consumer side.

The consumer uses a streaming JSON parser and enforces a maximum nesting depth
of 32, no more than 100 reports per batch, a 64-key maximum per object, bounded
string values, and a fixed total normalised-field budget. A report list is not
trusted merely because it is syntactically valid. The parser rejects duplicate
object keys, non-object list entries, invalid UTF-8, malformed JSON, and a
legacy CSP body that is not an object. It produces a typed permanent rejection
for unsupported or structurally unsafe data, preserving only the safe reason
and aggregate counters.

The edge binding is a first-pressure valve, not the tenant quota: Workers rate
limits are local to a Cloudflare location. It keys on `endpoint-id:origin` and
returns `429` only for a short abuse burst. The global limit is owned by a
per-tenant `BrowserReportingCoordinator` Durable Object. It reserves bounded
byte and batch capacity per UTC window before archival, records actual bytes
after streaming, and is the sole authority for daily byte, batch, parsed-event,
and retained-detail budgets. This avoids an eventually consistent KV counter,
and makes the quota independent of the sender's IP address.

At the tenant's configured event limit, the coordinator returns a sampling
policy while the public handler continues to acknowledge bounded, admitted
batches. Sampling happens in the consumer after structural parsing: only then
are stable event dimensions available for a deterministic decision. This avoids
pretending a body hash is a report-type sample and avoids teaching browsers to
retry deliberately discarded reports. The consumer increments tenant-only
dropped counters for every sampled-out event and the dashboard exposes the
decision. The independent byte and batch ceilings remain hard safety limits:
they return `429` before reading a body and alert operations. A coordinator
outage fails closed with `503`: accepting unbounded anonymous traffic is worse
than a visible temporary loss, and the operator must see that browser delivery
is best effort rather than a census.

Sampling is deterministic within a tenant endpoint, report type, canonical
normalised dimensions, and UTC sampling window. The coordinator supplies an
integer `sampleInterval`; an event is retained when its keyed SHA-256 selection
falls in that interval. Retained detail and rollups carry the interval. Every
count presented from sampled data is weighted by it; the UI always shows the
sampled/dropped state and never calls that estimated count exact. Duplicates
from Queue delivery are idempotent by the immutable receipt ID, but two browser
deliveries with identical content are not assumed duplicate events.

## Storage, rollups, retention, and surfaces

Raw data uses a browser-specific prefix, not the email archive grammar:

```text
browser/raw/{received_date}/{ulid}.json
```

The object metadata is limited to the immutable receipt ID, endpoint ID,
received time, raw byte count, SHA-256, and transport (`reporting-api` or
`csp-report-uri`). It contains no token, origin URL, remote IP, cookie, or
report payload in metadata. Raw browser payloads expire after seven days;
their URLs and CSP samples are useful for short-term investigation but are too
sensitive and high-cardinality to become a permanent archive. Browser raw data
is never available from a public route.

D1 has tenant-scoped `browser_endpoint`, `browser_receipt`, and
`browser_event` tables. Endpoint state includes the origin, token digest,
creation/rotation metadata, and `active | inactive | removed` state.
`browser_receipt` is idempotent by its immutable receipt ID, stores archive
identity and safe outcome counters, and is the only table retaining an R2 key.
`browser_event` stores the report type, endpoint ID, received time, sampling
interval, enforcement disposition where present, and only type-specific,
allowlisted dimensions. It strips URL credentials, fragments, and query values
before persisting a URL-derived dimension; it stores host/origin and an
optional bounded pathname hash rather than a complete page URL. CSP `sample`,
request headers, cookies, and arbitrary JSON extension members do not enter
D1. Detail rows expire after 30 days.

A dedicated browser Analytics Engine dataset supplies the durable aggregate
view. Its sole index is `tenant_id:endpoint_id`, the sampling and quota unit.
Fixed blobs are `report_type`, `outcome`, `document_origin`,
`observed_origin`, `policy_dimension`, `disposition`, and `transport`; doubles
are `event_count`, `dropped_count`, and `raw_bytes`, each accompanied by the
application sampling interval. Queries weight sampled values and do not mix
browser and email measurements. Rollups retain for 13 months, subject to the
platform's available retention configuration.

The authenticated surface is tenant-scoped and has four views:

- Endpoint setup: activate, rotate, deactivate, show exact standards-specific
  header snippets, allowed origin, and last verified receipt time.
- Overview: weighted event trend, report-type and enforcement/disposition
  breakdowns, receipt outcomes, byte/batch quota, sampling interval, and
  dropped-volume visibility.
- Investigation: bounded, redacted 30-day event drilldown grouped by safe
  dimensions; the seven-day raw retrieval action is authenticated and audited.
- Alerts: sustained spikes in a selected type/dimension, elevated malformed or
  rejected input, quota saturation, and endpoint silence only after the
  operator explicitly supplies an expected signal. No zero-volume report is
  called a pass or proof that a site has no browser failures.

## Contract-amendment draft (next major version)

The frozen email-security contract is not changed by this spike. The following
is the proposed additive amendment for review before implementation.

```ts
type BrowserTransport = "reporting-api" | "csp-report-uri";

interface BrowserIngestMessage {
  kind: "browser-report";
  receiptId: string;             // immutable UUID/ULID, queue idempotency key
  tenantId: string;
  endpointId: string;            // opaque durable identifier, never a token
  r2Key: string;
  transport: BrowserTransport;
  receivedAt: string;            // RFC 3339
  rawSize: number;
  sha256: string;
  origin: string;                // verified, canonical protected web origin
  sampling: { interval: number; windowStart: string };
}

type BrowserReportType =
  | "csp-violation"
  | "network-error"
  | "permissions-policy-violation"
  | "potential-permissions-policy-violation"
  | "coop"
  | "coep";

interface BrowserReceiptOutcome {
  status: "accepted" | "sampled-out" | "rejected" | "failed";
  reason: string | null;         // stable safe kebab-case reason; no payload
}
```

`BrowserIngestMessage` deliberately does not extend `IngestMessage`: it has no
envelope identity, email report-type hint, MIME metadata, or report-address
directory result. The public handler resolves browser endpoint identity before
R2 access; the browser processor re-verifies the envelope-free message and
parses only after queue delivery. `browser_event` relationships use
tenant-inclusive foreign keys, as do all existing tenant-owned records.

The amendment also reserves these configuration keys and bindings, with exact
values to be set in the implementation task: `BROWSER_REPORT_RAW_BYTES`,
`BROWSER_REPORT_MAX_BATCH_EVENTS`, `BROWSER_REPORT_RETENTION_DAYS`,
`BROWSER_REPORT_DETAIL_RETENTION_DAYS`, `BROWSER_INGEST_RATE_LIMITER`,
`BROWSER_REPORT_QUEUE`, and `BROWSER_REPORTING_COORDINATOR`. They must not be
added opportunistically by another lane, because the route, quota, queue, and
retention semantics form one public contract.

## Explicit non-goals

- No page crawl, JavaScript inspection, script inventory, resource scan, or
  recommendation that changes a site's CSP, COOP, COEP, Permissions Policy, or
  NEL headers.
- No generic client telemetry collector, real-user monitoring product, click
  analytics, session replay, browser fingerprinting, or user identity storage.
- No attempt to retain full page URLs, query strings, cookies, request headers,
  CSP samples, or arbitrary vendor-specific extension fields in durable detail
  storage.
- No delivery guarantee, coverage percentage, or assertion that zero reports
  means zero browser faults.
- No authenticated API, Access policy, dashboard asset, or customer-specific
  management function on the public ingest Worker.

## Next-major-version work set

1. **Freeze browser endpoint contract and migrations.** Define token creation
   and rotation, origin canonicalisation, tenant-inclusive D1 schema, raw and
   detail retention jobs, and the reviewed contract amendment. Acceptance:
   token/plaintext lifecycle and cross-tenant access are covered by applied
   migration tests.
2. **Implement public browser admission.** Add the versioned routes, strict
   CORS preflight/response handling, streaming size enforcement, R2 archival,
   edge rate binding, and queue failure recovery without touching the
   authenticated Worker. Acceptance: hostile direct HTTP, missing/false
   content length, origin mismatch, oversized body, and archive/queue ordering
   cases are tested.
3. **Implement the global quota and sampling coordinator.** Build the
   per-tenant Durable Object budgets, reservations, deterministic sampling,
   hard-limit behaviour, and operational counters. Acceptance: concurrent
   multi-location admissions cannot exceed the configured global budget and
   sampled rollups weight correctly.
4. **Implement browser parsing and processing.** Build a streaming JSON parser
   registry for the allowlisted formats, legacy CSP adapter, safe
   normalisation, Queue idempotency, and typed permanent failures. Acceptance:
   malformed JSON, depth/cardinality attacks, duplicate keys, unknown report
   types, and real representative reports are exercised.
5. **Implement browser storage, rollups, and retention.** Write D1 detail and
   aggregate projections, Analytics Engine query builders, retention workers,
   raw audit retrieval, and data-minimisation tests. Acceptance: no raw token
   or disallowed sensitive field reaches metadata, logs, detail rows, or
   aggregate dimensions.
6. **Implement authenticated operator surfaces and alerts.** Deliver endpoint
   setup snippets, quota/sampling visibility, redacted investigation, raw
   retrieval audit, and opt-in expectation alerts. Acceptance: tenant scoping
   holds across every read/write, and sampled/dropped results cannot render as
   exact or as a pass.
7. **Run interoperability and operational readiness checks.** Test standards
   header snippets against supported browser delivery behaviour, validate all
   public Worker deployment bindings, set limit defaults from measured traffic,
   and document unsupported behaviour. Acceptance: a staged endpoint proves
   real receipt, CORS handling, quota observability, and expiry without using
   a production monitored origin in fixtures or documentation.

## Evidence

Retrieved 2026-08-24:

- [Reporting API](https://w3c.github.io/reporting/): `Reporting-Endpoints`,
  potentially trustworthy endpoint URLs, `application/reports+json`, POST
  delivery, CORS mode, same-origin credentials, 2xx success, and 410 endpoint
  removal.
- [Content Security Policy Level 3](https://www.w3.org/TR/CSP3/):
  `csp-violation`, `report-to`, deprecated `report-uri`, and legacy
  `application/csp-report` serialization.
- [Network Error Logging](https://www.w3.org/TR/network-error-logging/):
  `report_to` and `network-error` reporting shape.
- [Permissions Policy](https://w3c.github.io/webappsec-permissions-policy/):
  `report-to`, `permissions-policy-violation`, and
  `potential-permissions-policy-violation`.
- [HTML Standard](https://html.spec.whatwg.org/multipage/origin.html): COOP and
  COEP `report-to` structured-header parameters and their reporting endpoints.
- [Workers request-body streaming](https://developers.cloudflare.com/workers/examples/streaming-json/)
  and [Rate Limiting bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/):
  streaming JSON is supported; keyed limits are local to a location and need a
  global coordinator for a tenant-wide quota.
