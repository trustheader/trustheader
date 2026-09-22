# Architecture

TrustHeader is an email-security reporting and posture platform for DMARC aggregate reports, DMARC
failure reports and SMTP TLS reports. It receives these reports, keeps the original payload,
normalises the parsed detail, enriches observed sending sources, assesses a domain's DNS and mail
posture, and hosts MTA-STS policy files. This page is the map for a reader who has not seen the
system before.

## Six Workers, one deployable boundary each

TrustHeader is six Cloudflare Workers, deployed from a single `wrangler.jsonc` with six `env` blocks.
The split keeps the anonymous mail/report surfaces separate from the authenticated dashboard and
token-protected MCP surface; `processor` and `report_auth_dns` have no public HTTP surface.

| Worker (`env`) | Responsibility | Reachability |
|---|---|---|
| `ingest` | Email handler for the reporting domain. Admits or rejects inbound mail, archives the raw payload, enqueues a pointer. No HTTP surface. | Anonymous — Email Routing delivers third-party mail to it |
| `processor` | Queue consumer and daily cron. Decodes, parses, stores, rolls up and enriches report data, and runs expiry and maintenance. No HTTP surface. | Not reachable over HTTP |
| `app` | Authenticated dashboard and `/api/v1` report API. | Cloudflare Access, plus mandatory in-code JWT verification |
| `public` | Anonymous HTTPS surface: the SMTP TLS report endpoint (`POST /v1/tls`) and hosted MTA-STS policy responses. | Anonymous — third-party mail infrastructure |
| `mcp` | Read-only Streamable HTTP MCP endpoint for bounded tenant-scoped report and posture data. | Dedicated `workers.dev`; bearer-token protected |
| `report_auth_dns` | Publishes external report-authorisation DNS records. Its `fetch` handler is hard-coded to return 404; it is reachable only through a service binding from `app`. | Not reachable externally |

The public/authenticated separation is a structural guarantee, not a policy preference. The `public`
Worker has no dashboard route and the `app` Worker has no policy-serving or report-ingest route, so
mixing the two surfaces is impossible rather than merely discouraged. `app` additionally verifies its
Access JWT in code on every request, because a Worker is simultaneously reachable at its
`workers.dev` subdomain, preview URLs, routes and custom domains, and a hostname-scoped Access policy
enforces nothing on the others (`wrangler.jsonc`'s `app` env is bound to a single custom domain, but
that is not the only hostname the Worker answers on). The Access JWT boundary and the API surface
itself are documented on their own page, not here.

## Backing services

| Binding | Kind | Used by | Role |
|---|---|---|---|
| `ARCHIVE` | R2 bucket | `ingest`, `processor`, `app`, `public` | Immutable raw-payload archive, the system of record |
| `REFERENCE_DATA` | R2 bucket | `processor`, `app` | Versioned public-suffix and IP-to-ASN reference data |
| `DB` | D1 database | `processor`, `app`, `report_auth_dns` | Tenant-scoped relational report detail, triage, sources, domains, assessment runs |
| `CACHE` | KV namespace | `processor`, `app` | Non-authoritative DNS and enrichment cache |
| `INGEST_QUEUE` / dead-letter queue | Queues | `ingest`, `processor`, `public` | Carries pointers to archived objects from producer Workers to the `processor` consumer |
| `ANALYTICS` | Analytics Engine dataset | `processor`, `app` | Sampled report rollups |
| `TENANT_COORDINATOR` | Durable Object | `processor` (hosts the class), `app` (binds via service reference) | Per-tenant coordination state |
| `AUTHENTICATED_API_RATE_LIMITER` | Durable Object | `app` | Rate limiting for the authenticated API |
| `EMAIL` | Send-email binding | `processor`, `app` | Outbound alert/digest delivery, scoped to an allowlist of verified destination addresses |
| `REPORT_AUTH_DNS` | Service binding | `app` → `report_auth_dns` | The only path that can reach the DNS-publishing Worker |
| Secrets Store bindings | Secrets Store | all Workers that need them | Named secrets (Access team domain, webhook signing key, DNS API token, and others); never a plaintext var |
| `INGEST_RATE_LIMITER`, `TLSRPT_RATE_LIMITER` | Workers Rate Limiting | `ingest`, `public` | Per-Worker admission limits |

## Platform constraints that shaped the design

Two runtime limits of the Workers platform are load-bearing for this architecture, and both are
recorded as comments beside the configuration keys they explain in `wrangler.jsonc`:

- **No outbound TCP on port 25.** The Worker runtime cannot open outbound TCP connections on port
  25, so a live SMTP greeting, STARTTLS negotiation or certificate probe cannot be performed from
  this runtime, under any plan or port substitution (`README.md`). The assessment layer's TLS and
  DANE checks depend on an optional external prober for that evidence; without one they are reported
  as `skipped`, never as a pass.
- **A Worker cannot subrequest a Cloudflare-owned IP.** This is Cloudflare error 1024. It rules out
  `cloudflare-dns.com` as the primary DNS-over-HTTPS resolver from inside this runtime, which is why
  `DNS_RESOLVER_PRIMARY` is set to `https://dns.google/resolve` and `cloudflare-dns.com` is kept only
  as `DNS_RESOLVER_SECONDARY` (`wrangler.jsonc`, `processor` and `app` env blocks).

## System diagram

```mermaid
flowchart LR
    thirdPartyMail["Third-party mail<br/>infrastructure"] -->|SMTP| ingest["ingest Worker<br/>(anonymous)"]
    thirdPartyHttps["Third-party HTTPS<br/>clients"] -->|"POST /v1/tls"| public["public Worker<br/>(anonymous)"]
    thirdPartyHttps -->|MTA-STS policy fetch| public

    ingest -->|archive raw bytes| archive[("R2 ARCHIVE")]
    public -->|archive raw bytes| archive
    ingest -->|enqueue pointer| queue[["INGEST_QUEUE"]]
    public -->|enqueue pointer| queue

    queue --> processor["processor Worker<br/>(queue consumer + cron)"]
    processor -->|read raw bytes| archive
    processor -->|write detail, triage, sources| db[("D1 DB")]
    processor -->|write rollups| analytics[("Analytics Engine")]
    processor -->|DNS + enrichment cache| kv[("KV CACHE")]
    queue -.->|retries exhausted| dlq[["dead-letter queue"]]
    dlq --> processor

    operator["Operator (browser)"] -->|Access-authenticated| app["app Worker<br/>(protected)"]
    app -->|read report detail| db
    app -->|enqueue operator import| queue
    app -->|service binding| reportAuthDns["report_auth_dns Worker<br/>(not externally reachable)"]
    reportAuthDns -->|read/write| db
    mcpClient["MCP client"] -->|Bearer token| mcp["mcp Worker<br/>(read-only)"]
    mcp -->|read-only tenant data| db

    classDef anon fill:#ffe9e9,stroke:#c0392b;
    classDef protected fill:#e9f3ff,stroke:#2166ac;
    class ingest,public anon;
    class app,mcp,reportAuthDns protected;
```

Note what this diagram does *not* show: there is no edge from `public` or `ingest` into `DB`, `CACHE`
or `ANALYTICS` — those Workers only write to R2 and the queue. There is no edge from `app` into
`ARCHIVE` for writing, only reading (the dashboard's export and reprocessing surfaces read the
archive; they do not write raw payloads to it). And there is no edge at all between `public`/`ingest`
and `app` — the only thing that connects the anonymous and authenticated sides of the system is
shared storage, never a request path.

## What is and is not built

Status drawn from `README.md` and cross-checked against source at documentation time.

- Ingest, hostile-input hardening, report archival, decoding and parsing — <span class="status-implemented">Implemented</span>
- Tenant-scoped report storage, duplicate suppression, rollups — <span class="status-implemented">Implemented</span>
- Source enrichment (reverse DNS, forward-confirmed reverse DNS, ASN) — <span class="status-implemented">Implemented</span>
- Hosted MTA-STS policy responses and the anonymous TLS report endpoint — <span class="status-implemented">Implemented</span>
- Authenticated report API — <span class="status-implemented">Implemented</span>
- Assessment orchestration runs the registered checks for active domains from the processor's daily
  schedule and persists the resulting assessment through the tenant coordinator
  (`src/workers/processor.ts:561`, `src/coordination/handlers.ts:382`) — <span class="status-implemented">Implemented</span>
- Authenticated console routes mount the assessment, alert and scheduled-export surfaces in the
  application shell, with their tenant-scoped API routes served by `app`
  (`src/client/app-shell.jsx:439`, `src/api/routes.ts:154`) — <span class="status-implemented">Implemented</span>
- Alert and digest delivery uses the processor's mounted channel-delivery adapter and `EMAIL`
  binding; the authenticated API exposes alert rules, channels, history and digests
  (`src/workers/processor.ts:220`, `src/api/routes.ts:185`) — <span class="status-implemented">Implemented</span>
- External SMTP/STARTTLS/DANE probing — architecturally impossible from this runtime; an optional
  authenticated external-prober seam exists for operators who want that evidence, and dependent
  checks are `skipped` without one — <span class="status-disabled">Disabled by default</span>
- Blocklist checking — implemented but gated off until a deployment supplies its own provider key
  (`BLOCKLIST_ENABLED: "false"` in `wrangler.jsonc`) — <span class="status-disabled">Disabled by default</span>
