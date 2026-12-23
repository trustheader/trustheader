---
kind: explanation
reader: operator
---

# Architecture

TrustHeader is an email-security reporting and posture platform for DMARC aggregate reports, DMARC
failure reports and SMTP TLS reports. It receives these reports, keeps original payloads,
normalises parsed detail, enriches observed sending sources, runs scheduled domain assessments,
delivers alerts and digests, analyses opt-in inbound mail copies, hosts MTA-STS, BIMI and dynamic
SPF policies, and exposes an authenticated dashboard plus a read-only MCP endpoint. This page is
the map for a reader who has not seen the system before.

## Nine Workers, one deployable boundary each

TrustHeader is nine Cloudflare Workers, deployed from a single `wrangler.jsonc` with nine `env`
blocks. The split keeps anonymous mail and policy surfaces separate from the authenticated
dashboard, isolates DNS-publishing, SMTP-probing and outbound-relay capabilities behind private
service bindings, and gives MCP its own bearer-token surface.

| Worker (`env`) | Responsibility | Reachability |
| --- | --- | --- |
| `ingest` | Email handler for the reporting domain. Admits or rejects inbound report and inbound-analysis mail, writes raw report payloads to R2 or extracts bounded inbound metadata, and enqueues pointers. No HTTP surface. | Anonymous - Email Routing delivers third-party mail to it |
| `processor` | Queue consumer and scheduled Worker (`0 12 * * *`, `17 15 * * *` and `*/5 * * * *`). Decodes, parses, stores, rolls up and enriches report data; runs scheduled assessments, lookalike/blocklist/RDAP checks, alerts, digests, exports and retention expiry. | Not reachable over HTTP |
| `app` | Authenticated React dashboard, `/api/v1` API, `/source` notice, `PendingChangeWorkflow`, and daily authorisation-cleanup cron. | Cloudflare Access, plus mandatory in-code JWT verification |
| `public` | Anonymous HTTPS surface: `POST /v1/tls` SMTP TLS report ingest, hosted MTA-STS policies, hosted BIMI assets, and signed chat callbacks (`CHAT_PRODUCT` RPC to `app`). | Anonymous - third-party mail infrastructure and chat webhooks |
| `mcp` | Read-only Streamable HTTP MCP endpoint (`/mcp`) for bounded tenant-scoped report, domain, source, assessment and alert data. | Dedicated `workers.dev`; bearer-token protected |
| `report_auth_dns` | Publishes external DMARC report-authorisation and dynamic hosted-SPF TXT records in the reporting zone. Its `fetch` handler returns 404 unconditionally; reachable only through `app`'s `REPORT_AUTH_DNS` service binding. | Not reachable externally |
| `smtp_probe` | Route-less singleton Cloudflare Container Worker (`SmtpProbeContainer`) performing signed port-25 STARTTLS, certificate and DANE probes. Reachable only through `processor`'s `SMTP_PROBE` service binding. | Not reachable externally |
| `relay_control` | Route-less D1-backed control plane for secure relay admission, policy and state. Reachable only through `relay`'s `RELAY_CONTROL` service binding. | Not reachable externally |
| `relay` | Isolated outbound email relay Worker with its own custom domain, `EMAIL` send binding and fixed `RELAY_FROM_ADDRESS`; holds no D1 or Secrets Store bindings. | Dedicated custom domain; calls `relay_control` over RPC |

The public/authenticated separation is a structural guarantee, not a policy preference. The `public`
Worker has no dashboard route and the `app` Worker has no policy-serving or anonymous report-ingest
route, so mixing the two surfaces is impossible rather than merely discouraged. `app` additionally
verifies its Access JWT in code on every request, because a Worker can be reached through multiple
hostnames and a hostname-scoped Access policy enforces nothing on the others. See
[Security boundaries](security-boundaries.md) for the Access JWT boundary and
[Application API](../api/README.md) for the API surface.

## Backing services

R2 holds the raw archive, D1 holds tenant-scoped state, KV is only a cache, Queues carry pointers to
archived objects, and Analytics Engine holds sampled rollups. See
[Storage and queues](storage.md) for what each holds, and the
[Configuration reference](../operations/configuration.md#bindings) for every binding.

## Platform constraints that shaped the design

Two runtime limits of the Workers platform are load-bearing for this architecture, and both are
documented beside the configuration keys they explain in `wrangler.jsonc`:

- **No outbound TCP on port 25 inside a Worker isolate.** A JavaScript Worker isolate cannot open
  outbound TCP connections on port 25. Live MX greeting, STARTTLS and DANE certificate checks
  therefore run inside the built-in `smtp_probe` Cloudflare Container Worker over the private
  `SMTP_PROBE` service binding. Self-hosted deployments that omit `smtp_probe` (for example without
  Docker) report dependent checks as `skipped`, never as a pass.
- **A Worker cannot subrequest a Cloudflare-owned IP.** This is Cloudflare error 1024. Both DNS
  resolvers therefore use independent, non-Cloudflare networks: `DNS_RESOLVER_PRIMARY` is
  `https://dns.google/resolve` and `DNS_RESOLVER_SECONDARY` is `https://dns.quad9.net/dns-query`
  (`wrangler.jsonc`, `processor`, `app`, `report_auth_dns` and `smtp_probe` environments).

## System diagram

```mermaid
flowchart LR
    thirdPartyMail["Third-party mail<br/>infrastructure"] -->|SMTP| ingest["ingest Worker<br/>(anonymous)"]
    thirdPartyHttps["Third-party HTTPS<br/>clients"] -->|"POST /v1/tls & hosted policy"| public["public Worker<br/>(anonymous)"]

    ingest -->|archive raw bytes| archive[("R2 ARCHIVE")]
    public -->|archive raw bytes| archive
    ingest -->|directory & inbound metadata| db[("D1 DB")]
    public -->|policy lookup & chat state| db
    public -->|hosted BIMI assets| hosted[("R2 HOSTED_ASSETS")]
    ingest -->|enqueue pointer| queue[["INGEST_QUEUE"]]
    public -->|enqueue pointer| queue

    queue --> processor["processor Worker<br/>(queue consumer + cron)"]
    processor -->|read raw bytes| archive
    processor -->|write detail, triage, assessments, alerts| db
    processor -->|write rollups| analytics[("Analytics Engine")]
    processor -->|DNS & enrichment cache| kv[("KV CACHE")]
    processor -->|signed RPC| smtpProbe["smtp_probe Worker<br/>(Container, private)"]
    queue -.->|retries exhausted| dlq[["INGEST_DLQ"]]
    dlq --> processor

    operator["Operator (browser)"] -->|Access-authenticated| app["app Worker<br/>(protected)"]
    app -->|read & write tenant state| db
    app -->|read archives / write BIMI| archive
    app -->|write BIMI assets| hosted
    app -->|enqueue operator import| queue
    app -->|service binding| reportAuthDns["report_auth_dns Worker<br/>(private)"]
    reportAuthDns -->|read & write| db
    public -->|CHAT_PRODUCT RPC| app

    mcpClient["MCP client"] -->|Bearer token| mcp["mcp Worker<br/>(read-only)"]
    mcp -->|read-only tenant data| db

    relayClient["Relay caller"] -->|custom domain| relay["relay Worker<br/>(isolated sender)"]
    relay -->|RELAY_CONTROL RPC| relayControl["relay_control Worker<br/>(private)"]
    relayControl -->|read & write| db

    classDef anon fill:#ffe9e9,stroke:#c0392b,color:#102e2e;
    classDef protected fill:#e9f3ff,stroke:#2166ac,color:#102e2e;
    class ingest,public,relay anon;
    class app,mcp,reportAuthDns,smtpProbe,relayControl protected;
```

Key boundary invariants visible in `wrangler.jsonc`:

- `ingest` and `public` both bind `DB` for narrow, bounded lookups (directory/inbound admission on
  `ingest`, MTA-STS policy lookup and chat state on `public`), while neither binds `CACHE` or
  `ANALYTICS`.
- `public` connects to `app` exclusively through the typed `CHAT_PRODUCT` RPC binding
  (`ChatProductEntrypoint`) for signed chat callbacks; `public` never serves dashboard HTML, session
  cookies or `/api/v1` routes.
- `relay` holds no `DB` or Secrets Store bindings at all; all state checks go through
  `relay_control`.

## What is and is not built

Status cross-checked against source and `wrangler.jsonc`:

- Ingest, hostile-input hardening, report archival, decoding and parsing - <span class="status-implemented">Implemented</span>
- Tenant-scoped report storage, duplicate suppression and rollups - <span class="status-implemented">Implemented</span>
- Source enrichment (reverse DNS, forward-confirmed reverse DNS, ASN) - <span class="status-implemented">Implemented</span>
- Hosted MTA-STS policies, hosted BIMI assets, dynamic hosted SPF and anonymous TLS-report ingest - <span class="status-implemented">Implemented</span>
- Authenticated report API and read-only MCP endpoint - <span class="status-implemented">Implemented</span>
- Assessment orchestration runs the registered checks for active domains from the processor's daily
  schedule and persists the resulting assessment through the tenant coordinator
  (`src/workers/processor.ts`, `src/coordination/handlers.ts`) - <span class="status-implemented">Implemented</span>
- Authenticated console routes mount the assessment, alert, inbound-analysis, compliance-evidence
  and scheduled-export surfaces in the React application shell, with their tenant-scoped API routes
  served by `app` (`src/client/app-shell.jsx`, `src/api/routes.ts`) - <span class="status-implemented">Implemented</span>
- Alert and digest delivery uses the processor's mounted channel-delivery adapter and `EMAIL`
  binding; the authenticated API exposes alert rules, delivery channels, history and digests
  (`src/workers/processor.ts`, `src/api/routes.ts`) - <span class="status-implemented">Implemented</span>
- Built-in Cloudflare Container SMTP/STARTTLS/DANE probing (`smtp_probe`) - <span class="status-implemented">Implemented</span> (opt-in via `--with-smtp-probe` during self-host bootstrap; dependent checks report `skipped` when omitted)
- Blocklist checking - <span class="status-implemented">Implemented</span> (`BLOCKLIST_ENABLED: "true"` in tracked `wrangler.jsonc`; requires `BLOCKLIST_DQS_KEY` via Secrets Store or Worker secret to execute)
- Opt-in metadata-only inbound mail analysis (`INBOUND_ANALYSIS_ENABLED: "true"` in tracked `wrangler.jsonc`) - <span class="status-implemented">Implemented</span>
- Lookalike domain and RDAP registration monitoring - <span class="status-implemented">Implemented</span>
- DKIM2 chain verification - <span class="status-planned">Planned</span> (specification remains draft; see [DKIM2 readiness](../design/dkim2-readiness.md))
