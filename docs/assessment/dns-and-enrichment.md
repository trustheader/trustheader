---
kind: explanation
reader: operator
---

# DNS resolution and enrichment

Every assessment check and every enrichment lookup in TrustHeader goes through one shared DNS
resolution stack: a bounded-concurrency DNS-over-HTTPS resolver, wrapped in a persistent response
cache. This page covers that stack, the reverse-DNS and ASN enrichment built on top of it, and the
sending-platform address-space catalogue. For the checks that consume it, see [Check
catalogue](check-catalogue.md). For dataset licensing, see
[../data-sources/README.md](../data-sources/README.md).

## The resolver

`DohResolver` (`src/shared/resolver.ts`) issues DNS-over-HTTPS queries against two configured
endpoints, `primaryEndpoint` and `secondaryEndpoint`, set via the `DNS_RESOLVER_PRIMARY` and
`DNS_RESOLVER_SECONDARY` configuration keys. The current deployment configuration
(`wrangler.jsonc`) points these at:

| Config key | Value | Operator |
|---|---|---|
| `DNS_RESOLVER_PRIMARY` | `https://dns.google/resolve` | Google Public DNS |
| `DNS_RESOLVER_SECONDARY` | `https://cloudflare-dns.com/dns-query` | Cloudflare DNS |

Two verified platform facts fix this arrangement, both recorded as comments alongside the
configuration in `wrangler.jsonc`:

- **Google's JSON DoH API lives at `/resolve`; `/dns-query` is the RFC 8484 wireformat path and would
  not answer JSON queries.** The resolver's JSON-transport requests must use `/resolve`; a request
  sent to `/dns-query` on the same host will not return the JSON shape the resolver parses. The
  resolver's `wireEndpoint()` helper (`src/shared/resolver.ts:383`) rewrites `dns.google/resolve` to
  `dns.google/dns-query` specifically when wire-transport is requested, precisely because the two
  paths are not interchangeable.
- **A Cloudflare Worker cannot subrequest a Cloudflare-owned IP address (error 1024).** This makes
  `cloudflare-dns.com` unreachable from this runtime, which is why it cannot be configured as the
  primary resolver — it can only serve as the secondary, used for independent cross-checks (for
  example the `dnssec-chain-broken` AD-bit comparison) rather than as the resolver every check
  depends on by default.

### Bounded concurrency

`DohResolver` queues every query through a `ConcurrencyPool` (`src/shared/resolver.ts:155`) capped by
a `concurrency` option, clamped to between 1 and 6 and defaulting to 4. This exists because a Worker
has a fixed subrequest/connection budget, and a full assessment run issues dozens of DNS lookups
across many checks in the same invocation — without a shared pool, those lookups could exhaust the
Worker's available connections before HTTP fetches for other purposes (BIMI logo retrieval, MTA-STS
policy fetches) get a turn. The resolver also coalesces identical in-flight queries — same name,
type, transport, resolver, DNSSEC and checking-disabled flags — into one shared promise
(`src/shared/resolver.ts:244`), so two checks that happen to query the same record concurrently issue
one DNS request between them, not two.

Each query also carries a per-request timeout (default 5,000&nbsp;ms) and a bounded retry count
(default 1, capped at 3), retrying only on a timeout or a retryable HTTP status (408, 429, or 5xx);
a non-retryable HTTP status fails immediately.

## The response cache

`DnsResponseCache` (`src/assessment/cache.ts`) wraps a `Resolver` with a persistent, TTL-respecting
cache in front of it. Its policy has three configured numbers, currently wired in
`src/coordination/handlers.ts` and `src/workers/processor.ts`:

| Policy field | Value | Purpose |
|---|---|---|
| `ttlFloorSeconds` | 3,600 (1 hour) | Minimum TTL a positive answer is cached for, even if the DNS answer's own TTL is lower. |
| `ttlCeilingSeconds` | 86,400 (24 hours) | Maximum TTL a positive answer is cached for, even if the DNS answer's own TTL is higher. |
| `negativeTtlSeconds` | 300 (5 minutes) | Fixed TTL for a negative (no-answer) response, which does not use the floor/ceiling clamp at all. |

A positive JSON response (`Status === 0` with at least one answer) is cached for
`clamp(minimumAnswerTtl, ttlFloorSeconds, ttlCeilingSeconds)` — the smallest TTL among its answer
records, clamped into the configured band. Everything else (`Status !== 0`, or an empty answer set)
is cached as negative for the fixed negative TTL. Wire-transport responses are never cached — only
JSON-transport responses are (`cacheableResponse()`, `src/assessment/cache.ts:171`).

Every cache write also enforces a **hard minimum persisted TTL of 60 seconds**
(`MINIMUM_PERSISTED_EXPIRATION_TTL_SECONDS`, `src/assessment/cache.ts:34`) on the underlying store
entry, independent of the computed in-cache freshness window — the entry's own expiry logic still
uses the computed TTL, but the store is never asked to persist something for less than 60 seconds.

Two entries are written per cached answer: a pointer at `assessment-dns/index/<queryKey>` recording
which of `positive`/`negative` bucket holds the answer and when it expires, and the answer itself at
`assessment-dns/<kind>/<queryKey>` (`pointerKey()`, `responseKey()`,
`src/assessment/cache.ts:225-231`). The query key folds in the normalized name, record type,
`primary`/`secondary` resolver selection, `json`/`wire` transport, and the DNSSEC (`do`) and
checking-disabled (`cd`) flags — two otherwise-identical queries that differ in any of these produce
different cache entries.

In-flight requests are coalesced the same way the underlying resolver coalesces them, keyed
separately for cached versus `queryFresh()` (cache-bypassing) lookups, so a recheck request never
waits behind, or shares an answer with, a normal cached lookup.

**A cache read or write failure fails open.** `read()` and `write()` both catch every error and fall
back to treating the cache as empty (a miss) or simply not persisting the fresh answer, respectively
— the comment in source states the reasoning directly: *"The resolver answer remains useful when the
optional cache is down."* An assessment run does not fail, and does not silently serve stale data,
just because the cache store is unavailable; it falls through to a live resolver query every time.

## Enrichment

Reverse-DNS and ASN enrichment run against source IP addresses observed in stored aggregate reports,
via `enrichObservedSource()` (`src/enrichment/observed-source.ts`).

### Reverse DNS and forward-confirmed reverse DNS

`resolveReverseDns()` (`src/enrichment/reverse-dns.ts`) issues a PTR lookup for an address and then,
for every returned PTR hostname, a forward `A`/`AAAA` lookup to confirm the hostname resolves back to
the original address (forward-confirmed reverse DNS, or FCrDNS). The result is one of four states:

| State | Meaning |
|---|---|
| `confirmed` | A PTR hostname exists and at least one of its forward addresses matches the original IP. |
| `missing-ptr` | The PTR query returned no answer. |
| `forward-mismatch` | A PTR hostname exists but none of its forward addresses match the original IP. |
| `lookup-failed` | The PTR or forward lookup itself failed (DNS error), distinct from a definitive missing-PTR or mismatch result. |

`enrichObservedSource()` derives a boolean-shaped `fcrdns_ok` from this state for storage:
`1` for `confirmed`, `0` for `forward-mismatch`, and `null` (not assessable) for `missing-ptr` or
`lookup-failed` — a lookup failure is never recorded as a mismatch, because the two mean different
things.

### The PTR hostname shape classification — a naming heuristic, not authoritative identity

`classifyHostnameShape()` (`src/enrichment/reverse-dns.ts:209`) looks at the tokens in a confirmed PTR
hostname and buckets it as `outbound-relay` (tokens like `outbound`, `relay`, `mailout`, `smtpout`,
`out`), `mail-transfer-agent` (tokens like `mail`, `smtp`, `mta`, `mx`, including numbered variants
like `mx1`), `address-derived-host` (a first label that looks like an embedded IP address, e.g.
`ip-10-0-0-1` or `host-192-168-1-1`), or `unclassified`. **This is a naming convention heuristic
only** — it reads what an operator chose to call a hostname, not any authenticated or
platform-verified fact about what the host actually is. A hostname can be named anything; this
classification is offered as a hint for triage, never as proof of a sending platform's identity.

### ASN lookup

`enrichObservedSource()` resolves an address's announcing ASN and operator name from a locally-held
IP-to-ASN index (`src/enrichment/asn-index.ts`), behind a 7-day per-IP cache
(`ASN_ENRICHMENT_TTL_SECONDS`, `src/enrichment/observed-source.ts:5`) so that a repeated source
address does not re-scan the index on every message. The result records an explicit
`asn_cache: "hit" | "miss" | "unavailable"` status alongside the lookup, so a caller can distinguish
a genuine cache hit from a cache that failed open. See [../data-sources/README.md](../data-sources/README.md)
for the dataset's licence and refresh source.

### Enrichment runs after storage, and never blocks it

Both reverse-DNS and ASN resolution fail open: `enrichObservedSource()` catches every error from the
reverse-DNS and ASN lookups internally and still writes a result (with `null` fields where a lookup
failed) rather than propagating the failure. Structurally, enrichment is invoked only after a report
has already reached `"stored"` status (`src/storage/report-processor.ts:591`) — storing a report never
waits on, or depends on the outcome of, enrichment.

### The per-message enrichment cap

Enrichment is bounded to **100 distinct source addresses per message**
(`MAX_ENRICHED_SOURCES_PER_MESSAGE`, `src/storage/report-processor.ts:79`). If a single aggregate
report names more distinct source IPs than that, only the first 100 (in encounter order) are
enriched; the remainder are logged as an `operation-failed` / `unavailable` telemetry event naming
the count skipped, and are simply not enriched for that report — they are not retried, and their rows
are still stored with no enrichment data attached.

## The sending-platform catalogue

`src/enrichment/platform-seeds.ts` holds a small, project-authored list of `PlatformSeed` entries —
each one a starting SPF include hostname for a known originating mail platform (for example Google
Workspace's `_spf.google.com` or Microsoft 365's `spf.protection.outlook.com`), never a bundled IP
range. The seed metadata itself is licensed AGPL-3.0-only and generated infrastructure ranges are
excluded by schema — a range source in the catalogue may only be an explicitly email-egress-scoped
publication, never a general infrastructure list.

`expandPlatformSpf()` (`src/enrichment/sending-platforms.ts:97`) resolves a seed's SPF tree live at
refresh time, walking `include`/`redirect`/`a`/`mx`/`ip4`/`ip6` mechanisms to build a flattened prefix
list, bounded by:

| Bound | Default | Config surface |
|---|---|---|
| DNS lookup budget | 40 | `PlatformSpfExpansionOptions.lookupBudget` |
| Maximum recursion depth | 12 | `PlatformSpfExpansionOptions.maxDepth` |

A truncated expansion (lookup budget exhausted, depth limit hit, a cycle, a DNS error, no record, or
an invalid record) is recorded in the result's `truncated` list. `refreshPlatformSpf()`
(`src/enrichment/platform-refresh.ts`) writes a fresh expansion to one shared, non-tenant-scoped
versioned R2 dataset (`PLATFORM_SPF_DATASET_PREFIX = "sending-platform-spf"`) only when the refresh
was **not** truncated and did produce prefixes (or the seed intentionally declares no ranges) — a
truncated or empty refresh keeps the previous snapshot in place rather than replacing good data with
an incomplete result. Entries built this way are marked `verifiedAtRuntime: true`, distinguishing
them from a seed's own `candidate` confidence before any live expansion has run.
