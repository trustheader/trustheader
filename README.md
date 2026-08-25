# TrustHeader

TrustHeader is the product built in this repository; the repository keeps the load-bearing name `dmarc-reporties`.

This project is an email-security reporting and posture platform for DMARC
aggregate reports, DMARC failure reports and SMTP TLS reports. It keeps the
original payload, parses and normalises report details, enriches observed
sources, and exposes report data through an authenticated API.

It also serves hosted MTA-STS policy files and accepts TLS reports over HTTPS.
Those anonymous endpoints are deliberately separate from the protected
dashboard. The service is designed for operators who want explainable findings
and an auditable report history, rather than a single unexplained score.

The repository is private and under active development. Ingest, hostile-input
hardening, report storage, parsers, source enrichment, the report API and the
public policy/report endpoints are implemented. The authenticated browser is
currently a shell, the assessment checks are not yet connected to their
scheduler, and alert delivery is not yet wired. Treat the architecture below
as the product boundary, not as a claim that every surface is complete.

This repository is licensed under the GNU Affero General Public License,
version 3. The complete licence text is in [LICENSE](LICENSE). AGPL-3.0 covers
network use as well as redistribution: someone hosting a modified version for
users must make the corresponding source and build configuration available to
those users. The authenticated application has a `/source` notice surface for
that offer.

## What it does

- Receives DMARC aggregate and failure reports through the email ingest path,
  and SMTP TLS reports through both email and the anonymous HTTPS endpoint.
- Archives accepted raw payloads immutably, including non-failure-sensitive
  unknown or malformed content, so derived stores can be rebuilt and failures
  can be triaged. Failure-sensitive raw messages are the privacy exception and
  expire with the applicable derived failure and triage rows after the
  configured bounded window. Valid aggregate or TLS children from a mixed
  message remain as derived rows after their shared raw object expires and can
  no longer be rebuilt from that raw evidence.
- Detects formats by content, unwraps nested compression within bounded limits,
  rejects XML entity-expansion constructs, and records non-fatal parser
  deviations instead of silently discarding them.
- Stores tenant-scoped report detail and rollups, with duplicate report
  suppression enforced by the relational database.
- Contains assessment modules for DMARC, SPF, DKIM, DNSSEC, MX hygiene,
  MTA-STS, TLS reporting, DANE, BIMI and related hygiene signals. Their finding
  contract retains `pass`, `fail`, `warn`, `info`, `skipped` and `error` as
  distinct outcomes; coordinator and application integration remain work in
  progress.
- Enriches observed sending sources with bounded reverse-DNS, forward-confirmed
  reverse-DNS and ASN lookups. Enrichment is best effort and does not prevent a
  report from being stored.
- Provides an authenticated report API and dashboard shell plus hosted MTA-STS
  policy responses. Alert and digest delivery remain planned surfaces.

## Current DMARC standards

The implementation targets the May 2026 DMARC standards rather than treating
the obsolete RFC 7489 as the current contract:

- [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989.html) defines the core
  protocol. Current policy tags and the bounded DNS tree walk are covered by
  the [record tests](test/assessment/checks/dmarc/record.test.ts) and
  [tree-walk tests](test/assessment/checks/dmarc/discovery.test.ts).
- [RFC 9990](https://www.rfc-editor.org/rfc/rfc9990.html) defines aggregate
  reporting. Current-schema fields and extension preservation are covered by
  the [aggregate parser tests](test/ingest/parse/aggregate.test.mjs) and the
  [extension fixture](test/fixtures/ingest/rfc9990-extensions.xml).
- [RFC 9991](https://www.rfc-editor.org/rfc/rfc9991.html) defines failure
  reporting. Its field and privacy handling are covered by the
  [failure-report parser tests](test/ingest/parse/failure.test.ts).

The exact implemented and deliberately unimplemented boundaries are recorded
in [Current DMARC RFC support](docs/assessment/current-rfc-support.md). This is
a claim about linked behavior, not blanket conformance with every optional
feature in those documents.

## Deliberate boundaries and constraints

### Live SMTP probing is external

The Worker runtime cannot open outbound TCP connections on port 25. No plan,
setting or submission-port substitution changes that limitation. Consequently,
the Workers cannot perform a live MX greeting, STARTTLS or certificate probe.

The assessment layer has an optional, authenticated external-prober seam for
that evidence. A configured prober can return SMTP, TLS and DANE observations
over the versioned HTTP contract; without one, dependent checks are reported as
`skipped` and are excluded from the score. A skipped check is never a pass.
The platform does not send test mail, perform open-relay tests or issue
arbitrary SMTP commands.

### Reports are observations, not proof of absence

Aggregate reports describe what participating reporters observed. TLS reports
are likewise dependent on senders reporting their failures. Silence does not
prove that a domain is healthy, that mail was delivered, or that a certificate
is trusted everywhere. Live-prober evidence is point-in-time evidence and does
not replace the passive report history.

The assessment score shows its derivation and excludes checks that could not
run. Unknown payloads, parser warnings, partial runs and unavailable
enrichment remain visible rather than being converted into reassuring results.

### Anonymous and authenticated traffic never share a Worker

The policy and report-receiving endpoints must be reachable by unrelated mail
infrastructure, while the dashboard must not be reachable anonymously. The
public and app Workers therefore have separate entrypoints, bindings and host
surfaces. The app verifies its access token in code on every request; an
edge-only hostname policy is not considered sufficient because a Worker can
also be reached through other configured hostnames.

### Input and runtime limits are part of the design

Every ingest payload is hostile input. The pipeline rejects `DOCTYPE` and
`ENTITY`, enforces decompressed-size and container-nesting ceilings while
streaming, and treats the queue as at-least-once and unordered. The email
handler only archives bytes and enqueues a pointer; parsing and derived writes
run in the retryable queue consumer. Raw bodies are never placed in queue
messages or buffered solely to perform a second read.

DNS access is DoH-over-HTTPS through the shared bounded resolver. The runtime
has no raw UDP path and no inbound TCP listener for this service. Persistent
outbound connections are not used for work that can be scheduled or polled.

## Architecture

### Six Workers

| Worker      | Trigger and responsibility                                                                                                                                                                                                                | Public access         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `ingest`    | Email handler. Streams the original message into the raw archive and sends an `IngestMessage` containing only its pointer and envelope metadata.                                                                                          | No HTTP surface       |
| `processor` | Queue consumer. Reads archived bytes, applies hostile-input limits, detects and parses reports, writes detail and rollups, performs bounded enrichment, and records dead letters. A scheduled handler refreshes versioned reference data. | No public surface     |
| `app`       | Authenticated dashboard shell and `/api/v1` report API. Reads tenant-scoped report detail and serves the source-availability notice.                                                                                                      | Protected             |
| `public`    | Anonymous MTA-STS policy serving and `POST /v1/tls` TLS-report ingestion. It archives accepted HTTPS reports and enqueues the same pointer shape used by email ingest.                                                                    | Public by requirement |
| `mcp`       | Read-only Streamable HTTP MCP endpoint for bounded tenant-scoped domains, reports, sources, assessments and alert history.                                                                                                                   | Dedicated `workers.dev`; bearer-token protected |
| `report_auth_dns` | Publishes and reconciles the external report-authorisation DNS records in the reporting zone. `fetch` answers 404 unconditionally; it is reachable only through a service binding from `app`, with its tenant fixed at bind time. | No reachable surface |

The public Worker has no dashboard route, and the app Worker has no public
policy or report-ingest route. Keeping these as separate deployables makes the
boundary structural rather than dependent on a route check.

The local development harness starts four of these (`app`, `ingest`, `processor` and
`public`). `report_auth_dns` and `mcp` have no local surface to exercise and are not run there.

### Storage and delivery split

| Resource                                       | Role                                                                                                                                                        | Retention and authority                                                                                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R2 `ARCHIVE`                                   | Immutable raw archive under `raw/{report_type}/{received_date}/{ulid}.{ext}`. Object metadata carries envelope, message, size, timestamp and digest fields. | System of record. Only non-failure-sensitive aggregate, TLS and unknown objects are permanent. A shared raw object with any failure-sensitive child expires raw-first; its failure-derived rows are cleaned up afterwards. |
| D1 `DB`                                        | Tenant-scoped relational detail: reports, parsed rows, authentication results, sources and triage. The schema also reserves assessment and alert history.   | Rolling detail window. Uniqueness constraints provide durable deduplication.                                                                                                                                               |
| Analytics Engine `ANALYTICS`                   | Sampled report rollups for trend and volume views.                                                                                                          | Derived data. Queries weight `_sample_interval`; a bare row count is not exact.                                                                                                                                            |
| R2 `REFERENCE_DATA`                            | Versioned public-suffix and IP-to-ASN reference data used by the processor.                                                                                 | Mutable, refreshable reference data; separate from raw report evidence.                                                                                                                                                    |
| KV `CACHE`                                     | Bounded DNS and enrichment cache.                                                                                                                           | Non-authoritative. It is never used for counters, locks or deduplication.                                                                                                                                                  |
| Queue `INGEST_QUEUE` and its dead-letter queue | Carries small pointers to archived objects and retry metadata.                                                                                              | At-least-once delivery; processing is idempotent and repeated failures are retained for triage.                                                                                                                            |
| `EMAIL`                                        | Reserved outbound binding for the planned alert and digest delivery surface.                                                                                | Delivery is not wired yet; report evidence remains in the archive and database.                                                                                                                                            |

Every D1 table is tenant-scoped, including single-tenant deployments. The
single-tenant default is a value of `default`, not an excuse to remove the
tenant key from storage or queries.

## Ingest pipeline

Both input paths converge on the same immutable archive and pointer message.
The processor re-verifies the report type; hints supplied by an edge handler
are not trusted as parser authority.

```text
  DMARC aggregate/failure email                  SMTP TLS report over HTTPS
              |                                             |
              v                                             v
       +---------------+                             +---------------+
       | ingest Worker |                             | public Worker |
       |   email()     |                             |   POST /v1/tls|
       +-------+-------+                             +-------+-------+
               | raw stream                                  | bounded raw stream
               +----------------------+----------------------+
                                      v
                           +-----------------------+
                           | R2 immutable archive |
                           +-----------+-----------+
                                       |
                         pointer + envelope metadata
                                       v
                           +-----------------------+
                           | ingest queue / DLQ   |
                           +-----------+-----------+
                                       v
                           +-----------------------+
                           | processor Worker     |
                           | harden -> unwrap ->   |
                           | detect -> parse       |
                           +-----+--------+--------+
                                 |        |        \
                                 |        |         +--> R2 reference data
                                 |        +------------> KV DNS/enrichment cache
                                 +---------------------> D1 report detail and triage
                                          \
                                           +------------> Analytics rollups

                    authenticated dashboard/API
                               ^
                               |
                         +-----+-----+
                         | app Worker |
                         +-----------+
```

The processor records warnings and unknown outcomes alongside the report
pointer. A failure that can be retried stays on the queue; a permanently
unusable message is sent to the dead-letter path with its failure context.

## Local development

### Fast fictional evaluation

The demo dataset uses a dedicated `demo` tenant and reserved example domains and addresses. Seed it
locally with:

```bash
node scripts/demo/manage.mjs seed
```

Run the authenticated app Worker with `DEMO_MODE=true`. That flag selects only the `demo` tenant for
app reads and adds a persistent fictional-data banner; ingest and processor Workers keep their
normal tenant and the demo seed creates no ingest address. `DEMO_MODE` stays unset in production.

Remove the fictional dataset with:

```bash
node scripts/demo/manage.mjs teardown
```

Remote seed or teardown additionally requires `--remote --confirm-demo-tenant=demo`; the explicit
confirmation prevents an accidental remote tenant deletion.

Use Node.js 24 or newer. The local harness starts four separate Worker
processes, disables remote bindings, and persists synthetic D1, R2, KV and
queue state under the ignored `.wrangler/dx-state` directory.

Install dependencies and build the client bundle:

```sh
npm ci
npm run build
```

Start the four local Workers in one terminal:

```sh
node scripts/dev/run-local.mjs
```

In a second terminal, apply migrations and load the reserved-domain fixture:

```sh
node scripts/dev/seed.mjs
```

In a third terminal, send the synthetic email fixture through local email
ingest. The fixture is `test/fixtures/dx/email-message.eml`:

```sh
node scripts/dev/trigger-email.mjs
```

The local Worker ports are:

| Surface   |   Port |
| --------- | -----: |
| app       | `8787` |
| ingest    | `8788` |
| processor | `8789` |
| public    | `8790` |

The fixture uses only reserved `.invalid` addresses. The app still rejects
requests without a valid access JWT; that fail-closed behaviour is expected in
the local configuration. To run the client development loop, start the
repository's frontend development command after the local Workers are running:

```sh
npx vite dev
```

The local configs deliberately contain no account, zone or remote-resource
identifiers. Do not turn on remote bindings for local development.

## Operator setup

Production configuration supplies the resource identifiers and secrets outside
the tracked repository. At minimum, an operator must provide:

- the reporting domain and tenant configuration;
- authenticated access issuer and audience values for the app Worker;
- the raw-report and decompressed-payload ceilings;
- the D1, R2, queue, cache and rollup resources named by the bindings above;
- DNS credentials only where the deployment is authorised to publish external
  report-destination authorisation records; and
- an external SMTP prober if live port-25 evidence is required.

For each monitored domain, publish its generated report address in the domain's
DMARC reporting settings. Central addresses have the shape
`<report-token>@<reporting-domain>`; per-zone routing uses the monitored domain
as the route. Configure TLS reporting to the public `POST /v1/tls` endpoint and
serve MTA-STS policy at `/.well-known/mta-sts.txt` on the public policy hostname.

Never commit secrets, real monitored domains, report addresses, tenant values,
account or zone identifiers, or custom production hostnames to this repository.
The tracked configuration is a shape for deployment; deployment-specific
values belong in the operator's secret and resource configuration.

## Verification

The proportionate repository checks are:

```sh
npm run typecheck
npm run lint
npm test
npm run deploy:dry-run
```

The dry-run command validates all six Worker entrypoints against the pinned
root configuration. A successful bundle does not prove that an external SMTP
prober is configured or that live DNS, mail routing and access policy are
correctly provisioned. It also does not make the unfinished assessment, browser
or alert surfaces complete.

## Bundled data and licensing

This repository bundles small project-authored factual catalogues and fetches
the larger third-party reference datasets at runtime. The complete inventory,
licences, provenance, redistribution verdicts and contribution process are in
[docs/data-sources/README.md](docs/data-sources/README.md). Refreshable reference
data retains the previous good version when a refresh fails.
