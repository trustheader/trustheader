# TrustHeader - self-hosted DMARC, SMTP TLS and email-security platform

[![CI](https://github.com/trustheader/trustheader/actions/workflows/ci.yml/badge.svg)](https://github.com/trustheader/trustheader/actions/workflows/ci.yml)
[![Website](https://img.shields.io/badge/website-trustheader.app-003f40)](https://trustheader.app/)
[![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-003f40)](LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/runtime-Cloudflare_Workers-003f40)](wrangler.jsonc)
[![DMARC: RFC 9989-9991](https://img.shields.io/badge/DMARC-RFC_9989--9991-003f40)](docs/assessment/current-rfc-support.md)

TrustHeader is a self-hosted email-security reporting and domain-posture platform running on
Cloudflare Workers. It ingests DMARC aggregate and failure reports and SMTP TLS reports, keeps
original payloads in an immutable R2 archive, runs scheduled DNS and live SMTP posture assessments,
hosts MTA-STS, BIMI and dynamic SPF policies, delivers alerts and compliance evidence packs, and
exposes both an authenticated React console and a read-only MCP endpoint. Worker
and package names keep the project's earlier name, `dmarc-reporties`.

Anonymous mail-infrastructure endpoints (hosted policies, TLS-report HTTPS ingest and chat
callbacks) live on a separate deployable Worker from the Cloudflare Access protected dashboard.
The platform is designed for operators who want explainable findings and an auditable report
history rather than an unexplained score.

This repository is licensed under the GNU Affero General Public License, version 3. The complete
licence text is in [LICENSE](LICENSE). AGPL-3.0 covers network use as well as redistribution:
anyone hosting a modified version for users must make the corresponding source and build
configuration available to those users. The authenticated application exposes `/source` for that
offer.

## What it does

- **Report ingestion and archival:** receives DMARC aggregate and failure reports over Cloudflare
  Email Routing and SMTP TLS reports over both email and the anonymous `POST /v1/tls` HTTPS
  endpoint. Archives accepted raw payloads immutably in R2 before parsing, so derived stores can be
  rebuilt and failures can be triaged. Failure-sensitive raw messages are the privacy exception and
  expire raw-first after the configured bounded window.
- **Hostile-input hardening and parsing:** detects formats by content, unwraps nested compression
  within strict streaming ceilings, rejects XML `DOCTYPE` and `ENTITY` declarations before parsing,
  suppresses duplicates through D1 uniqueness constraints, and preserves non-fatal parser deviations
  and unknown payloads for triage.
- **Domain assessment and live SMTP probing:** runs scheduled and on-demand assessments across
  DMARC, SPF, DKIM, DNSSEC, MX hygiene, MTA-STS, TLS reporting, DANE, BIMI, blocklist, lookalike
  and RDAP registration checks. Outcomes retain `pass`, `fail`, `warn`, `info`, `skipped` and
  `error` as distinct states; a skipped check is never a pass. Live port-25 STARTTLS, certificate
  and DANE checks run through the built-in Cloudflare Container SMTP prober (`smtp_probe`) over a
  private service binding.
- **Source enrichment and inbound analysis:** enriches observed sending sources with bounded
  reverse-DNS, forward-confirmed reverse-DNS and ASN lookups. Supports opt-in, metadata-only
  inbound mail copy analysis without storing message bodies, subjects or local parts.
- **Hosted policies and outbound relay:** hosts MTA-STS policy files and BIMI assets on the
  anonymous `public` Worker, publishes external DMARC report-authorisation and dynamic hosted-SPF
  TXT records through the isolated `report_auth_dns` Worker, and isolates outbound relay sending
  across `relay` and `relay_control`.
- **Dashboard, alerting, compliance and MCP:** serves the full authenticated React console and
  `/api/v1` API from `app`, delivers immediate and digest alerts plus scheduled summary exports,
  generates deterministic point-in-time compliance evidence packs, and serves a read-only
  Streamable HTTP MCP endpoint from `mcp`.

## Architecture at a glance

Both report-receiving paths converge on the same immutable R2 archive and pointer queue before any
parsing runs. The `processor` Worker re-verifies report types from content rather than trusting
edge hints, while public, authenticated, DNS-publishing, SMTP-probing, MCP and relay surfaces stay
split across nine isolated Workers.

```mermaid
flowchart TD
    mail["DMARC and TLS-RPT email (Cloudflare Email Routing)"] --> ingest["ingest Worker"]
    https["SMTP TLS report (POST /v1/tls)"] --> pub["public Worker"]

    ingest -->|"raw stream"| r2["R2 ARCHIVE (immutable)"]
    pub -->|"bounded stream"| r2
    r2 -->|"pointer and metadata"| queue["INGEST_QUEUE and INGEST_DLQ"]
    queue --> proc["processor Worker (harden, unwrap, detect, parse)"]

    proc --> d1["D1 DB (tenant-scoped state)"]
    proc --> kv["KV CACHE (DNS and enrichment)"]
    proc --> ae["Analytics Engine (rollups)"]
    proc --> probe["smtp_probe Worker (Cloudflare Container)"]
    proc --> email["EMAIL alerts and digests"]

    app["app Worker (React console and /api/v1)"] --> d1
    app -->|"service binding"| dns["report_auth_dns Worker"]
    mcp["mcp Worker (read-only /mcp)"] --> d1
    relay["relay Worker"] -->|"service binding"| relayctl["relay_control Worker"]
```

## Quick start

You need Git, Node.js 24 or newer and [`just`](https://just.systems/). No Cloudflare account is
needed. The local harness starts four separate Worker processes (`app`, `ingest`,
`processor` and `public`), disables remote bindings, and persists synthetic D1, R2, KV and Queue
state under the ignored `.wrangler/dx-state` directory:

```sh
git clone https://github.com/trustheader/trustheader.git
cd trustheader
just setup
just build
just run
```

In a second terminal, apply migrations and load the reserved-domain fixture:

```sh
just seed
```

In a third terminal, send the synthetic email fixture (`test/fixtures/dx/email-message.eml`)
through local email ingest:

```sh
just trigger-email
```

The local Worker ports are:

| Surface | Port |
| --- | ---: |
| `app` | `8787` |
| `ingest` | `8788` |
| `processor` | `8789` |
| `public` | `8790` |

To run the client development loop after the local Workers are running:

```sh
npx vite dev
```

### Fast fictional evaluation

The demo dataset uses a dedicated `demo` tenant and reserved example domains and addresses. Seed it
locally with:

```sh
just demo-seed
```

Run the authenticated `app` Worker with `DEMO_MODE=true`. That flag selects only the `demo` tenant
for app reads and adds a persistent fictional-data banner; `DEMO_MODE` stays unset in production.
Remove the fictional dataset with:

```sh
just demo-teardown
```

Remote seed or teardown additionally requires `--remote --confirm-demo-tenant=demo`.

Local configs contain no account, zone or remote-resource identifiers. Do not enable remote
bindings for local development. For production deployment, see
[docs/operators/self-hosting.md](docs/operators/self-hosting.md) for the one-command
`just bootstrap` flow and full manual checklist.

## Current DMARC standards

The implementation targets the May 2026 DMARC standards rather than treating the obsolete RFC 7489
as the current contract:

- [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989.html) defines the core protocol. Current policy
  tags and the bounded DNS tree walk are covered by the
  [record tests](test/assessment/checks/dmarc/record.test.ts) and
  [tree-walk tests](test/assessment/checks/dmarc/discovery.test.ts).
- [RFC 9990](https://www.rfc-editor.org/rfc/rfc9990.html) defines aggregate reporting.
  Current-schema fields and extension preservation are covered by the
  [aggregate parser tests](test/ingest/parse/aggregate.test.mjs) and the
  [extension fixture](test/fixtures/ingest/rfc9990-extensions.xml).
- [RFC 9991](https://www.rfc-editor.org/rfc/rfc9991.html) defines failure reporting. Its field and
  privacy handling are covered by the [failure-report parser tests](test/ingest/parse/failure.test.ts).

The exact implemented and deliberately unimplemented boundaries are recorded in
[Current DMARC RFC support](docs/assessment/current-rfc-support.md).

## Deliberate boundaries and constraints

### Live SMTP probing runs in an isolated Cloudflare Container

The Workers JavaScript isolate cannot open outbound TCP connections on port 25. TrustHeader solves
this with the dedicated `smtp_probe` Worker backed by a singleton Cloudflare Container
(`container/smtp-probe/Dockerfile`) invoked only through a private service binding from
`processor`. Requests are signed and replay-protected, private and loopback targets are refused,
and only passive handshake evidence is collected - the prober never sends test mail or tests open
relays. Self-hosters without Docker can omit `smtp_probe`; dependent checks report `skipped` and
are excluded from the score.

### Reports are observations, not proof of absence

Aggregate and TLS reports describe what participating senders and receivers observed. Silence does
not prove that a domain is healthy, that mail was delivered, or that a certificate is trusted
everywhere. Live-prober evidence is point-in-time evidence and does not replace passive history.
The assessment score shows its derivation and excludes checks that could not run.

### Anonymous and authenticated traffic never share a Worker

Hosted policy files and the TLS-report endpoint must be reachable by unrelated mail infrastructure,
while the dashboard must not be reachable anonymously. The `public` and `app` Workers are separate
deployables with separate host surfaces. The `app` Worker verifies its Cloudflare Access JWT in
code on every request and handler; a hostname-scoped edge Access policy alone is not relied on.

### Input and runtime limits are part of the design

Every ingest payload is hostile input. The pipeline rejects `DOCTYPE` and `ENTITY`, enforces
decompressed-size and container-nesting ceilings while streaming, and treats the queue as
at-least-once and unordered. Raw bodies are never placed in queue messages. DNS queries from
Workers use DNS-over-HTTPS through the shared bounded resolver (`src/shared/resolver.ts`).

## Documentation

| Topic | Document |
| --- | --- |
| Architecture and security boundaries | [Overview](docs/architecture/overview.md), [Data flow](docs/architecture/data-flow.md), [Security boundaries](docs/architecture/security-boundaries.md) |
| Contributing | [Contributing](CONTRIBUTING.md), [Test strategy](contributing/test-strategy.md) |
| Self-hosting and configuration | [Quick start](docs/operators/quick-start.md), [Self-hosting](docs/operators/self-hosting.md), [Configuration reference](docs/operations/configuration.md) |
| API and MCP | [Application API](docs/api/README.md), [MCP access](docs/operators/mcp.md) |
| Operations and runbooks | [Deployment](docs/operations/deployment.md), [Ingest runbook](docs/runbooks/ingest-not-producing-reports.md) |
| Standards and datasets | [Current DMARC RFC support](docs/assessment/current-rfc-support.md), [Reference datasets](docs/data-sources/README.md) |

Never commit secrets, real monitored domains, report addresses, tenant values, account or zone
identifiers, or custom production hostnames to this repository. Tracked `wrangler.jsonc` carries
placeholder identifiers and `.example.invalid` hostnames; live values are injected at deploy time.

## Verification

Run the standing local gate and bundle preflight:

```sh
just check
just deploy-dry-run
```

`just deploy-dry-run` validates all nine Worker environments against the preflight-resolved
configuration without cloud credentials. See [docs/operations/deployment.md](docs/operations/deployment.md)
for the full CI and release pipeline.

## Bundled data and licensing

This repository bundles small project-authored factual catalogues and fetches larger third-party
reference datasets at runtime. The complete inventory, licences, provenance and redistribution
verdicts are in [docs/data-sources/README.md](docs/data-sources/README.md).
