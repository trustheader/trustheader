---
id: doc-0003
title: Platform feasibility and capability findings
type: specification
created_date: '2026-08-17 15:29'
updated_date: '2026-10-15 17:56'
---
# Platform feasibility and capability findings

Research findings from the 2026-08-17 assessment session, recorded so no future session re-derives
them. Every number here was verified against live vendor documentation or primary RFC text on that
date. Where a fact could not be verified it is marked UNVERIFIED rather than guessed.

**Feature comparisons are deliberately vendor-neutral.** Where a capability is described as "common
in other tooling", that is a statement about the product category, not an endorsement or a citation
of any specific product.

---

## 1. Verdict

A Cloudflare-Workers-native email-security reporting and posture platform is **feasible in
substantially full scope**. One capability is blocked in Worker isolates but available through the container runtime (live SMTP probing, §5.1);
two more are constrained by licensing and by protocol design rather than by Cloudflare (§5.3, §5.4).
Everything else in the intended feature set is achievable with GA primitives.

The single largest surprise in the research was favourable: Cloudflare shipped a real third-party
**OAuth** mechanism in June 2026, so the future "manage my DNS records for me" capability does not
require users to paste long-lived API tokens.

---

## 2. Standards baseline — CORRECTED

**RFC 7489 is obsolete.** DMARC was re-standardised in May 2026 and promoted from Informational to
Proposed Standard. Any session working from RFC 7489 as the operative spec is working from a
superseded document.

| RFC | Scope |
|---|---|
| **RFC 9989** | DMARC core protocol — policy record, alignment, organisational-domain discovery |
| **RFC 9990** | DMARC aggregate reporting — the XML schema and transport; the parser target |
| **RFC 9991** | DMARC failure reporting |

RFC 9989 obsoletes RFC 7489 and RFC 9091. Note that RFC 9797 and RFC 9798 are unrelated documents
(MAC address randomisation; LISP/PIM multicast) — a plausible-looking guess that is wrong.

### What changed that affects this product

- **`pct` removed entirely.** No per-message sampling exists going forward. Replaced in purpose (not
  in mechanism) by a binary `t=` testing tag — `t=y`/`t=n`. Do not model `t=` as "the new `pct`";
  it is all-or-nothing, not probabilistic.
- **Public Suffix List replaced by a bounded DNS tree walk** (RFC 9989 §4.10): walk up labels from
  the full domain, truncate to 7 labels if the domain has 8 or more, hard cap of 8 DNS queries as an
  explicit DoS mitigation. A `psd=y`/`psd=n` record found mid-walk terminates it.
- **New `np` tag** — policy for *non-existent* subdomains, distinct from `sp` which now covers only
  subdomains that actually exist. Falls back to `sp`, then `p`.
- **New `psd` tag** — flags a domain as a Public Suffix Domain operator.
- **DKIM `<selector>` is now mandatory** in aggregate reports. It was optional before.
- **A real XML namespace exists for the first time**: `urn:ietf:params:xml:ns:dmarc-2.0` on the root
  `<feedback>` element. RFC 7489 had none.
- **New `pass` value on the disposition enum** (`ActionDispositionType`), which finally disambiguates
  "policy said none, so it was delivered" from "the message actually passed". Under the old 3-value
  enum these were indistinguishable.
- **New report fields**: `discovery_method` (`psl` | `treewalk`) exposes which org-domain algorithm
  the receiver used — useful for tracking receiver migration live; `generator` identifies the
  reporting software; `testing` mirrors the `t=` tag.
- **`<record>` cardinality is now MUST-be-at-least-one.** Legacy zero-record reports remain common
  regardless; accept them.
- **The `!` report-size-limit URI modifier** (`rua=mailto:x@y!10m`) is now explicitly obsolete
  syntax, with reporters told to ignore it. No replacement size-negotiation mechanism exists.

### The binding design constraint

**Real senders will emit RFC-7489-shaped XML — unnamespaced, `pct`-bearing, selector-optional — for
years.** The parser must handle both schema generations indefinitely. This is a permanent design
constraint, not a migration with an end date. Detect generation by structural cues, not by namespace
presence alone: a namespace-strict parser configured for `dmarc-2.0` will silently fail to match the
overwhelming majority of reports currently in circulation.

### Adjacent standards

| Standard | RFC | Status for this product |
|---|---|---|
| SPF | 7208 | Stable |
| DKIM | 6376; Ed25519 in 8463 | Stable |
| ARC | 8617 | Not assessable from DNS alone — needs message headers |
| SMTP TLS Reporting | 8460 | Stable; 11-value result-type registry unchanged since 2018 |
| MTA-STS | 8461 | Stable; two errata noted in §6 |
| SMTP DANE | 7672 | Stable |
| Null MX | 7505 | Stable |
| NSEC3 parameters | 9276 | Iterations MUST now be 0 — supersedes older guidance |
| DNSSEC algorithms | 8624, 9905 | RSASHA1 and RSASHA1-NSEC3-SHA1 deprecated |
| BIMI | Not an RFC | Still industry-consortium drafts. Re-verify draft numbers at implementation time |

---

## 3. Cloudflare platform constraints

### 3.1 Inbound email

| Limit | Value | Behaviour on exceed |
|---|---|---|
| Inbound message size | 25 MiB | Rejected at SMTP receipt — sender's MTA sees a normal SMTP rejection, not a silent drop |
| Inbound rate | Unlimited, Free and Paid | — |
| Routing rules per domain | 200 | — |
| Destination addresses per account | 200 | Verified addresses, shared across domains |
| Domains per zone (routing + sending) | 30 | Includes the apex |

**The receiving domain must be on Cloudflare DNS.** This is the constraint that shapes the ingestion
architecture (§7). Subdomains are supported and get their own provisioned records.

Worker-routed rules need **no** destination-address verification; only "send to an email address"
rules require the confirmation-email flow.

Messages are rejected before reaching the Worker if they fail SPF *and* DKIM, or if the source IP is
on a blocklist Cloudflare consults. Reports arriving from a misconfigured reporter may therefore
never reach the handler at all — a real, silent source of missing data.

### 3.2 Worker runtime

| Limit | Free | Paid |
|---|---|---|
| CPU per invocation | 10 ms | 30 s default, configurable to 300,000 ms |
| Memory per isolate | 128 MB | 128 MB — same on both |
| Subrequests per invocation | 50 | 10,000 default, configurable to 10,000,000 |
| **Simultaneous open connections** | **6** | **6** |
| Script size | 3 MB | 10 MB |
| Cron triggers per account | 5 | 250 |

**The 6-simultaneous-connection cap is the real throughput constraint** for the assessment engine,
not the subrequest count. It is shared across `fetch()`, KV, Cache, R2, Queues and TCP sockets
together. An assessment run doing dozens of DNS lookups needs a bounded-concurrency worker pool, not
an unbounded `Promise.all()`.

The 10 ms Free-plan CPU limit is not survivable for a handler that decompresses and parses a report.
This project requires Workers Paid.

### 3.3 Storage primitives

| Primitive | Key limit | Disqualifier for this workload |
|---|---|---|
| D1 | **10 GB per database** (Paid) | Hard cap. Reached well inside a 24-month full-detail retention target |
| Analytics Engine | 1 index field capped at **96 bytes**; **3-month hard retention** | Retention alone disqualifies it as system of record |
| R2 | 5 GiB single PUT, ~5 TiB multipart | None material at this scale |
| Durable Objects (SQLite) | 10 GB per object | Not an analytical store |
| Queues | **128 KB per message** | Cannot inline raw reports; must pass R2 pointers |
| KV | 25 MiB value; 1 write/sec/key; no CAS | No query or index; wrong tool for detail rows |

D1 rows-read billing counts **scanned** rows, not returned rows. An unindexed scan on a large table
bills for the whole table.

Analytics Engine sampling is per-index-value and the trigger threshold is undocumented. With only
one index field, whatever is chosen as the index becomes the sampling unit. Any count presented as
exact must use `SUM(_sample_interval)`, not `COUNT(*)`.

### 3.4 Observability

Cloudflare supports OTLP export over **HTTP/protobuf only** — binary gRPC OTLP is not supported.
Configuration is two-part: create a named destination in the dashboard, then reference it by name
from the Worker's `observability` block. Logs and traces have independent `enabled` flags — enabling
one does not enable the other, and a typo deploys silently with the signal off.

`persist` defaults to `true`, meaning data is stored in the Cloudflare dashboard *and* forwarded.
Set `persist: false` per-signal to pay only the external provider.

---

## 4. Capability matrix

### 4.1 Fully replicable

| Capability | Notes |
|---|---|
| Aggregate report ingestion, parsing, storage, analytics | Both schema generations |
| TLS-RPT ingestion | Both `mailto:` and `https:` POST delivery |
| SPF assessment | Full RFC 7208 semantics including the 10-lookup and 2-void-lookup limits |
| DKIM key inspection | RSA modulus size via DER parse; Ed25519 well-formedness; WebCrypto import |
| DMARC record validation | All tags, both RFC generations |
| MX hygiene | Presence, null MX, CNAME target, IP literal, resolution, IPv6, SPOF |
| DNSSEC posture | DS/DNSKEY/RRSIG inspection, algorithm and key-size grading, NSEC3 parameters |
| DANE/TLSA structural validation | Record presence, usage/selector/matching triple, DNSSEC prerequisite |
| BIMI record validation | Record syntax, SVG fetch, DMARC enforcement prerequisite |
| MTA-STS policy generation, serving, validation | Including hosted for third-party domains — see §6 |
| Hosted DMARC record via CNAME delegation | Same delegation mechanism as hosted MTA-STS |
| Sender identification | PTR/FCrDNS, ASN, SPF-include expansion |
| Alerting, digests, scheduled reports | Cron triggers plus the outbound email product |
| Guided policy rollout | Pure application logic over ingested data |
| Single-user auth | Cloudflare Access, JWT verified in-code |
| Future DNS record management | Via Cloudflare OAuth — see §8.3 |

### 4.2 Constrained but useful

| Capability | Constraint | Mitigation |
|---|---|---|
| DNSSEC chain validation | Full independent cryptographic verification needs hand-rolled DNS wire parsing and RFC 4034 canonicalisation | AD-bit plus targeted DNSKEY/DS/RRSIG queries plus the `cd=0`/`cd=1` differential gives ~90% of diagnostic value. See §5.2 |
| DKIM selector discovery | Selectors are not enumerable from DNS by design | The `<selector>` field in ingested aggregate reports is authoritative. Wordlist sweep is the fallback for domains with no report history |
| BIMI VMC validation | No browser trust store in the runtime | Parse the certificate and check expiry/subject; cannot fully validate the chain |
| MX TLS/certificate inspection | Port 25 is blocked in Worker isolates but available from a container — see §5.1 | Use the authenticated container prober; passive TLS-RPT data remains the no-prober fallback |
| ARC assessment | Requires message headers, which aggregate reports do not carry | Infer forwarding from report patterns instead |

### 4.3 Beyond the originally-scoped feature set

Capabilities the research surfaced that belong in a comprehensive product. The first two are
load-bearing rather than nice-to-have.

- **`_report._dmarc` external-authorisation auto-provisioning.** When the report address is at a
  different domain than the policy domain, spec-compliant receivers require an authorisation TXT
  record. Critically, **that record lives in the destination zone — the one this platform controls —
  not the customer's**, so it can be provisioned automatically at onboarding with zero customer DNS
  action. The query name is `<policy-domain>._report._dmarc.<destination-domain>` and the value must
  begin with `v=DMARC1`. Getting the direction backwards is the easy mistake. A missing record
  silently zeroes that domain's report volume with no error anywhere.
- **Report-channel authenticity verification.** The ingest address is published in DNS, so anyone can
  mail fabricated report XML to it. Research found essentially nothing in the product category that
  validates report provenance before trusting the contents. Genuine differentiator and a real abuse
  surface.
- **MX certificate expiry monitoring** — a verified category-wide gap, and conceptually simple.
- **Bulk-sender compliance checking** against the concrete external mandates in §9.
- **Historical backfill import** — common in self-hosted tooling, absent from hosted offerings.
- **A named new-sender onboarding workflow** — every tool allows tagging a source; none surveyed
  frames "a new sender appeared, here is a guided process to authorise or reject it" as a first-class
  flow, despite it being one of the most frequent real actions.
- **DNS drift and policy-downgrade alerting** — detecting enforcement being weakened back toward
  `p=none` is rarely a named alert type anywhere.
- **Typosquat monitoring via Certificate Transparency logs.**
- **Parked-domain hardening** — null MX plus `p=reject` plus an empty SPF record.
- **ARC-aware forwarding detection** — most tooling approximates this with a DKIM-pass/SPF-fail
  heuristic, which both over- and under-counts.

---

## 5. Structural blockers

### 5.1 Outbound port 25 — split runtime capability

The Worker isolate still blocks outbound TCP on port 25. The error is explicit: `Connections to port
25 are prohibited`. No plan tier or opt-in lifts that restriction inside the isolate, and ports 465
and 587 remain authenticated submission services rather than substitutes for MX delivery.

The container runtime is different. On 2026-08-18 an isolated `lite` container with internet
access enabled opened a raw TCP connection to a public external MX on port 25. The probe sent no
SMTP bytes and accepted no caller-supplied target. The first HTTP request completed in 2.251 seconds,
including a 525 ms TCP connect; an immediate warm request completed in 0.660 seconds, including a
527 ms TCP connect. This is direct positive evidence that the SMTP prober can remain on the same
platform while staying outside the Worker isolate.

Current pricing requires the paid plan. A `lite` instance allocates 0.25 GiB memory, 1/16 vCPU and
2 GB disk. At the published overage rates, memory and disk accrue while the instance is active, while CPU
depends on actual CPU time. If the allocated 1/16 vCPU were fully utilised for the whole active
period, combined overage would be at most $0.000002015 per second; a 60-second burst would therefore
cost at most $0.000121 after the included allowances are exhausted and before Worker request
charges. A probe that does not saturate its CPU costs less. The measured cold-start premium was
about 1.59 seconds over the immediate warm request. Keep the instance burst-only with a short sleep
timer.

This does not weaken the frozen prober security contract. The container endpoint remains a scanning
primitive: signed requests, tenant target allowlists, public-address resolve-and-pin, replay
protection, concurrency/rate/time ceilings and the ban on relay or mail transactions all remain
mandatory. Passive TLS-RPT evidence remains the no-prober fallback.

### 5.2 DNS resolution is DoH-only

No raw UDP. `connect()` to Cloudflare IPs is blocked. The only practical mechanism is `fetch()` to a
DoH endpoint — either the JSON API or RFC 8484 wireformat. Wireformat remains required for raw RDATA
and typed OPT/EDE parsing. The JSON API is adequate for simple existence and value checks and exposes
EDE diagnostics as human-readable top-level `Comment` values rather than as a structured EDE field.

The `cd=0` versus `cd=1` differential is the definitive broken-chain signal: a name that returns
SERVFAIL with validation enabled but NOERROR with validation disabled has *broken* DNSSEC, which is
strictly worse for the domain than no DNSSEC at all, because validating resolvers worldwide will fail
all of its records.

**EDE JSON result — empirically confirmed 2026-08-18.** A Worker-side query for
`dnssec-failed.org` returned status 2 with validation enabled and status 0 with checking disabled.
Both responses carried a top-level `Comment` string array containing
`EDE(9): DNSKEY Missing no SEP matching the DS found for dnssec-failed.org.`. The response had no
dedicated numeric EDE field. Preserve the comment as evidence for an operator, but use RFC 8484
wireformat and parse OPT option 15 when code needs the EDE information code as structured data.

### 5.3 Blocklist checks are structurally impossible as a default — CONFIRMED

Not a probability. The blocklist operators' own documentation names this exact traffic class.

Spamhaus states that queries arriving via "Amazon, Quad9, Google, Cloudflare or some other
public/open DNS resolver" are detected and answered with a sentinel instead of a real result. A
Worker has no UDP socket, so DoH to a public resolver is the *only* DNS path available, and there is
no way to present as an identifiable private resolver. SURBL returns its own sentinel on the same
basis. URIBL is worse: it applies "split-horizon filtering", returning plausible-but-wrong answers to
blocked queriers — a false negative that looks like real data.

**THE TRAP, and it is severe.** The block sentinels live *inside* `127.0.0.0/8`, the same range as
genuine listings — `127.255.255.254` for "query via public/open resolver", `127.255.255.255` for
excessive volume, `127.0.0.1` on SURBL. Naive code that treats "any answer in `127.0.0.0/8`" as a
listing will read the block sentinel as a positive hit and **flag every single IP it checks**. That
is a worse outcome than not shipping the feature.

The one working escape is Spamhaus DQS, where the key rides inside the query hostname
(`<key>.zen.dq.spamhaus.net`) and therefore survives proxying through any resolver. But registration
is mandatory even on the free tier, so it can only ship opt-in, off by default, bring-your-own-key.
**Never embed a shared key** — in a public AGPL repo it is world-readable and would be revoked, and
it reproduces exactly the aggregated-abuse pattern the policy exists to prevent.

Other lists, briefly: Barracuda requires registering the querying resolver's specific IP, meaningless
for a shared edge. UCEPROTECT levels 2 and 3 list entire allocations and whole ASNs, far too blunt to
classify a single sender. **SORBS is dead** — shut down in 2024, its domain no longer resolves;
remove any reference rather than leaving it as a disabled option.

### 5.4 Dataset licensing under AGPL — RESOLVED

| Dataset | Licence | Verdict |
|---|---|---|
| **iptoasn.com** | **PDDL v1.0, public domain** | **Use this.** No account, hourly updates, ~9 MB gzipped, already sorted range-per-row and directly binary-searchable |
| DB-IP Lite (ASN / Country) | CC BY 4.0, attribution only | Clean fallback and the only acceptable geo source |
| **MaxMind GeoLite2** | Proprietary EULA | **Do not ship.** EULA §6.1 bars third-party disclosure without written consent and forces "substantially similar" downstream restrictions, conflicting directly with AGPL-3.0 §10; §1 subordinates the nominal CC BY-SA grant to the EULA on conflict; §6.3 requires destroying superseded versions within 30 days, which makes any tagged release or image layer non-compliant by construction. Account and licence key required regardless |
| RIPEstat | Service ToC Art. 3.3 | Excluded — bars re-packaging and redistribution, and commercial use without written permission |
| ipinfo.io | Proprietary ToS | Excluded — requires a token, restricts to internal business use, prohibits automated retrieval |
| IPinfo Lite | CC BY-SA 4.0 | Avoid — Creative Commons' own compatibility guidance lists BY-SA 4.0 as one-way compatible with GPLv3 only; AGPLv3 is not listed |

**Recommended shape:** pre-process iptoasn into a binary-searchable index held in R2, refreshed on a
daily cron, loaded once per isolate cold start into a module-scope typed array. Zero subrequests and
zero per-lookup network cost on warm requests. Keep the previous version as an N-1 rollback so a bad
upstream refresh cannot empty the live table. Note the gzipped index exceeds the Free-plan script
size limit, so it must be fetched from R2 rather than bundled.

Team Cymru's DNS-based IP-to-ASN service works through public DoH and carries no anti-public-resolver
mechanism, making it a viable live fallback for cache misses.

### 5.5 Geolocation is mostly noise for this specific job

Honest verdict, recorded so it is not re-litigated: most monitored volume is ESP-sent, and ESP
sending IPs geolocate to the ESP's datacentre, not to the tenant or to anything meaningful about
legitimacy. A UK company sending through a provider's Asia-Pacific region geolocates to India and
looks alarming while being entirely normal. A "sender country differs from expected country"
heuristic misfires hardest against exactly the traffic that is most legitimate, and it invites
country-blocking logic that is both wrong and discriminatory.

Narrow genuine value: an organisation's *own* mail server suddenly sending from an implausible
location is a real compromise signal. That is a different check from decorating ESP rows with flags.

If built at all: DB-IP Country Lite only, rendered de-emphasised, suppressed whenever the row already
matched a known platform, and never an input to scoring, alerting or grouping. Dropping it entirely
is a defensible product decision, not a gap.

---

## 6. Hosted MTA-STS — feasible, with precedent

RFC 8461 §8.2 explicitly describes and endorses third-party policy delegation, with one hard
constraint: the policy endpoint must present a certificate valid for the **customer's** literal
`mta-sts.<their-domain>` hostname, not for a hostname at the provider's domain. There is no
one-wildcard-covers-everyone shortcut.

**Mechanism**: Cloudflare for SaaS Custom Hostnames, with a Worker as the fallback origin (originless
DNS record plus a catch-all `*/*` Worker route), routing per-tenant on the `Host` header.

Plain Workers Custom Domains are **not** interchangeable here — they require the zone to be one you
already own, which defeats the purpose. Custom Hostnames are purpose-built for the opposite case.

**Costs**: 100 custom hostnames included free on Free/Pro/Business, then $0.10/hostname/month, up to
a 50,000 self-service ceiling. A Free zone plan is sufficient. Older "$2,000/month Enterprise"
folklore is stale.

**DCV**: Delegated DCV via a one-time `_acme-challenge` CNAME is the only genuinely zero-touch-forever
method — it delegates all future issuance and renewal to Cloudflare with no further customer action.

### Protocol requirements that constrain the implementation

- **HTTP 3xx redirects MUST NOT be followed** (§3.3). No CDN-friendly-URL rewriting, no http→https
  redirect middleware at the policy path.
- Content-Type `text/plain` is a SHOULD in the RFC but real-world enforcement is inconsistent — treat
  it as mandatory.
- Line endings are genuinely ambiguous in the RFC: the prose says CRLF, the ABNF permits either.
  Errata 6253 flags the contradiction. **Always emit CRLF.**
- The policy `id` is 1–32 alphanumeric characters, no punctuation. Changing it is the *only* signal
  that tells senders to re-fetch. **Write ordering matters**: update the policy body before bumping
  the TXT `id`, or senders may cache the old body under the new id (§8.1).
- Established `enforce` domains tolerate hosting outages gracefully — senders keep using their
  last-known-good cached policy until `max_age` expires.

---

## 7. Ingestion architecture

**Decision: central reporting domain as primary, per-zone routing supported.**

Because Email Routing requires the receiving domain to be on Cloudflare DNS, per-zone-only ingestion
would be fatal for any monitored domain hosted elsewhere. A central reporting domain works for any
monitored domain regardless of its DNS host, at the cost of needing the `_report._dmarc`
authorisation record — which, per §4.3, is provisioned in our own zone anyway.

**Pipeline**: Email Routing → email handler Worker → raw compressed original to R2 → pointer message
to Queue (never the raw bytes; the 128 KB message cap makes inlining unsafe) → parser consumer →
D1 detail rows plus Analytics Engine rollups.

Queue delivery is at-least-once and unordered, so the parser must be idempotent. Dedupe on a D1
UNIQUE constraint, not KV — KV has no atomic compare-and-swap.

There is **no documented retry or dead-letter queue for a failed `email()` invocation**. A Worker
exception surfaces only as an `Error` status in the activity log. This is why the handler must do the
absolute minimum — archive to R2 and enqueue — with all parsing deferred to the Queue consumer, which
*does* have retries and a DLQ.

---

## 8. Application layer

### 8.1 Storage — decision

**R2 (permanent raw archive) + D1 (rolling detail window) + Analytics Engine (rollups).** Three GA
systems. Columnar/Iceberg querying was deliberately deferred.

The argument for landing Iceberg data from day one is that it avoids a future backfill. That argument
is weaker than it appears: **because every raw report is archived in R2 permanently, any future store
can be rebuilt by replaying the archive.** That makes adopting a columnar layer later a replay, not a
migration — and avoids betting v1 on a public-beta query engine whose grammar is still changing.

Carry a `tenant_id` column in every schema from day one. Near-zero cost now; brutal to retrofit.

### 8.2 Public versus protected surface

This product has an unusual requirement: some endpoints **must** be publicly reachable by third-party
mail infrastructure, while the dashboard must be locked down.

| Surface | Access | Enforcement |
|---|---|---|
| Dashboard UI and API | Authenticated | Worker-level Access policy, `workers_dev = false`, JWT verified in-code |
| `mta-sts.<domain>/.well-known/mta-sts.txt` | **Public** | Separate hostname, no Access application at all |
| TLS-RPT `rua=https:` endpoint | **Public** | Separate hostname/route, or a posture-free Bypass policy on the exact path |
| `workers.dev` and preview URLs | Must not be reachable | Disable `workers_dev` |

**The bypass trap is structural, not cryptographic.** A Worker is simultaneously reachable at its
`workers.dev` subdomain, preview URLs, routes and custom domains. A hostname-scoped Access
application enforces nothing on the Worker's *other* live hostnames. Worker-level Access policies
cover every hostname; hostname-level ones do not. Verifying the JWT in code is the only control that
is routing-independent, and is therefore mandatory regardless of Access configuration.

Two documented gotchas: Worker-level Access policies **do not support WebSockets** (403 on upgrade),
and Bypass policies carrying device-posture rules **do not function when a Worker intercepts the
request** — so any Bypass policy here must be posture-free.

There is no first-party Cloudflare package for Access JWT verification; Cloudflare's own documented
example uses the generic `jose` library.

### 8.3 Future DNS management — better than expected

Cloudflare launched self-managed **OAuth applications** (Authorization Code flow, PKCE with S256
required for public clients) in June 2026. Scopes map 1:1 to API-token permission groups, users get a
real consent screen, and access is revocable from their profile. This means delegated DNS management
does not require token-pasting.

Note: there is **no native DNS record rollback or versioning API**. Any "undo" must snapshot prior
record state in the application before writing. Records do carry `modified_on`, which supports an
optimistic-concurrency check to detect a record hand-edited between preview and confirm. The
`/dns_records/batch` endpoint gives atomicity when a fix spans several records.

---

## 9. External compliance drivers

Concrete, externally-enforced mandates worth reporting compliance against:

- **Google bulk sender guidelines** (effective 2024-02-01) — applies above 5,000 messages/day to
  Gmail. Requires SPF and DKIM, a published DMARC policy, From-header alignment, one-click
  unsubscribe on marketing mail, valid PTR and TLS, and a spam rate below 0.30%.
- **Yahoo bulk sender guidelines** — no explicit numeric threshold published. Requires SPF, DKIM, a
  DMARC policy of at least `p=none` that passes, one-click unsubscribe, spam rate below 0.3%.
- **Microsoft high-volume sender requirements** (from 2025-05-05) — above 5,000 emails/day to
  consumer mailboxes. Requires SPF, DKIM and DMARC; non-compliant mail routes to Junk first, then is
  rejected.
- **US CISA BOD 18-01** — federal civilian agencies only, but the most concrete dated mandate: `p=reject`
  required on all second-level domains by 2018-10-16.

Verified **negatives**, worth recording because they are commonly asserted incorrectly:

- **EU NIS2 does not name DMARC, SPF, DKIM, phishing or spoofing anywhere in Article 21(2).** It is a
  general risk-management mandate that DMARC posture can be mapped into as supporting evidence, not a
  technical mandate naming the protocols.
- **UK Cyber Essentials contains no email-authentication requirement.** Its five control themes are
  firewalls, secure configuration, update management, user access control, and malware protection.
- **PCI DSS 4.0 Requirement 5.4.1** is widely cited as an anti-phishing requirement but could not be
  verified against primary text. Treat as UNVERIFIED.

---

## 10. Known traps for implementers

Consolidated from primary sources — issue trackers of mature parsers, RFC errata, and vendor docs.
Each of these has caused a real production defect somewhere.

1. **Never trust the declared Content-Type or filename extension** for compression format. Sniff
   magic bytes: `1f 8b` gzip, `50 4b 03 04` zip, `<?xml`/`<feedback` raw.
2. **`.zip` is routine despite being off-spec** by the RFC filename ABNF. Native `DecompressionStream`
   handles gzip only; ZIP needs a pure-JS library.
3. **At least one large reporter appends trailing CRLF bytes after a valid gzip stream**, which strict
   decoders reject outright. Test the decompressor against this case explicitly.
4. **Reject any payload containing `<!DOCTYPE` or `<!ENTITY` before it reaches an XML parser.**
   Legitimate reports never use either. This closes entity-expansion attacks generically. Enforce a
   decompressed-size ceiling separately, to close compression bombs that do not use XML entities.
5. **XML parser choice matters.** The most popular option has a repeated pattern of entity-expansion
   CVEs *including several incomplete fixes*. Prefer a minimal parser that does not process DTDs at
   all, and disable entity processing regardless of choice.
6. **`policy_evaluated` is not `auth_results`.** The former is DMARC's aligned verdict; the latter is
   the raw protocol result. Compute every pass-rate metric from `policy_evaluated`. Re-deriving it
   from `auth_results` plus a naive domain comparison systematically over-counts failures.
7. **DMARC compliance is OR logic** — either aligned mechanism passing is sufficient.
8. **Always weight by `count`**, never by row. One row can represent thousands of messages.
9. **`auth_results/dkim` repeats.** Multi-signed mail is normal. Model it as a list; never
   cartesian-join it against the SPF result.
10. **`org_name` is not a stable join key.** It is self-declared free text and varies for the same
    underlying organisation. Key on contact-email domain or on enrichment of the source IP.
11. **`report_id` uniqueness is not guaranteed** despite the spec's MUST. At least one major reporter
    sends duplicates. Dedupe on the tuple of org, report_id and date range.
12. **`reason/type` must be parsed as an open string.** At least one major reporter emits `arc`, which
    has never existed in either RFC's formal enum. A closed enum will reject real reports.
13. **Lowercase-normalise every enum field on ingest.** Mixed case has silently split analytics into
    duplicate buckets in real deployments.
14. **Store `fo` as a string, never an integer.** Real senders emit combinations like `1:d`.
15. **Fields carrying an optional `lang` attribute arrive as objects, not strings.** Unwrap
    defensively and unconditionally.
16. **Empty-but-present elements are common** — treat as absent everywhere.
17. **Validate `begin <= end`** and bound both. Garbage timestamps are documented across mature
    parsers' bug histories.
18. **Zero-record reports are routine**, not corruption.
19. **Normalise IPv6 on ingest.** The schema permits compressed and expanded forms; do not validate
    shape strictly. Expect IPv4-mapped IPv6 from dual-stack hosts.
20. **Disambiguate report type before parsing.** TLS-RPT JSON and failure reports land in the same
    inbox as aggregate XML and get misidentified by naive pipelines.
21. **Never pass a sender-controlled filename through a shell glob.** Bracketed filenames from at
    least one reporter match nothing against a glob character class and vanish silently.
22. **Aggregate reporting is best-effort, not a census.** Roughly 80% coverage is the commonly cited
    figure. Build analytics that tolerate gaps.
23. **Blocklist sentinel codes share the `127.0.0.0/8` range with real listings.** Any DNSBL code
    must exclude the sentinels explicitly or it will report every checked IP as listed. See §5.3.
24. **A service can be dead while every health check passes.** The public Certificate Transparency
    firehose resolves, returns HTTP 200, and completes a WebSocket upgrade — while delivering data
    hundreds of days stale and zero live frames. Validate data *freshness*, not connection success,
    for any streaming dependency. Two other services in this space are outright dead: a widely-cited
    blocklist shut down in 2024 and no longer resolves, and a commonly-referenced BGP API host does
    not resolve either.
25. **`request.cf.asn` describes only the Worker's own inbound connection.** It cannot be repointed
    at an arbitrary IP parsed from a report. There is no built-in arbitrary-IP enrichment.
26. **An IP identifies the platform, never the tenant.** SPF-derived ranges are shared across a
    provider's entire customer base, and the same ranges appear inside several other vendors' SPF
    trees because those vendors build on top of them. Resolve longest-prefix-first and record which
    tree contributed a prefix, or attribution will be confidently wrong. The per-tenant signal that
    *does* exist is in the report already: the DKIM `d=` domain, and where present the selector,
    which for some platforms resolves to an account-specific target.
27. **Concatenate multi-string TXT records with the empty string, not a space.** RFC 7208 §3.3 is
    explicit, and at least one major provider splits a CIDR literal across a string boundary — a
    space-joining client silently corrupts the prefix.

---

### Enabling Email Routing on a zone publishes apex MX, and the catch-all is zone-wide

**Live-verified 2026-08-18 against a running deployment.** An earlier campaign constraint said "apex
MX records stay unpublished" and was carried into three separate run briefs. **It was
unenforceable**: the apex had MX records published, apparently as a consequence of enabling Email
Routing on the zone rather than by any deliberate action.

The combination that bites:

- the catch-all rule matches `all` and cannot be scoped to a subdomain — Email Routing matchers are
  exact addresses, not wildcards or domain patterns, so there is no per-subdomain catch-all;
- apex MX therefore makes **every address anywhere in the zone** deliverable into the catch-all;
- if the catch-all routes to an ingest Worker that does not check the recipient, all of that mail is
  consumed as report input. Legitimate mail to a human is silently swallowed and never delivered,
  and arbitrary third-party mail lands in the archive.

**The Worker must gate on the envelope recipient itself.** Do not rely on DNS or routing
configuration to keep non-report mail out — the platform publishes apex MX for you and the catch-all
is deliberately broad because per-domain report addressing needs it to be. Specific routing rules are
evaluated *before* the catch-all, so an address that must reach a human can be excepted, but that is
an addition on top of the Worker gate and never a substitute for it.

Tracked as MSS-0149.

## 11. Failure reports are near-dead

Worth stating plainly so effort is allocated correctly. Microsoft's own documentation states
Microsoft 365 does not send failure reports even when a valid `ruf=` address exists. Google's
documentation does not mention `ruf` at all. RFC 9991 itself concedes that many large providers limit
or entirely disable generation.

Build failure-report support for completeness, late. Do not build volume assumptions around it.

RFC 9991 adds a **new mandatory rate-limit MUST** on report generators and substantially hardened
privacy language. Failure reports may carry full message content including recipient addresses;
redaction is optional under the RFCs, so a platform receiving them must apply its own retention and
minimisation policy rather than storing whatever arrives.

---

### 11.1 Inbound analysis channel findings

Verified 2026-08-24 from provider documentation; re-verify at implementation because provider
licensing, scopes and message-copy behaviour can change.

- Microsoft 365 journaling is available on every Exchange Online plan, requires an external SMTP
  journal target and delivers the original message as an unaltered `message/rfc822` attachment. An
  `External`-scoped journal rule does not fire for self-spoofed mail; use `Global` scope and filter
  outbound copies in the receiving pipeline.
- Google Workspace dual delivery is inbound-only and is available on all Business editions.
- Gmail's `gmail.metadata` scope is RESTRICTED and carries an annual CASA audit requirement.
- Whether Microsoft Graph `Mail.ReadBasic` includes the authentication headers needed here is
  undocumented. `exchangeMessageTrace` carries no authentication data, and EWS is disabled from
  October 2026, so neither is a proven substitute for copy ingest.
- The Microsoft 365 `Authentication-Results` dialect omits the authserv-id, interleaves identifiers,
  emits a bare `action=` and uses non-registry results including `bestguesspass` and `compauth` with
  numeric reason codes. Parsers must preserve these as documented deviations rather than force them
  into a closed enum. Real headers read from a tenant mailbox on 2026-10-04 (40 plain, 12 ARC) all
  led with the authserv-id `mx.microsoft.com 1` and showed no interleaving; the bare `action=` and
  `compauth` with `reason=100` were universal, and an unsigned message carries `header.d=none`. The
  omission and interleaving deviations stay supported because the documentation describes them.
- Google's `mx.google.com` authserv-id is third-party-corroborated only, not established by primary
  provider documentation. ARC is advisory under RFC 8617 and does not establish channel provenance.
  Real headers read from a tenant mailbox on 2026-10-04 (30 messages) all used `mx.google.com` and
  were conformant RFC 8601. Google reports the DKIM signer only as `header.i=@domain` (no
  `header.d`), and emits a non-registry `dara` method. Upstream hops can add their own plain header
  (for example a submission server's own identifier followed directly by an authenticated-user
  property and `auth=pass`), which is not RFC 8601 conformant and is correctly rejected.

Loop 99 production capture established a narrower real-route fact: three Google Workspace
inbound-only dual-delivery copies were direct messages with the outer header boundary selected.
The trusted channel join and captured structure showed plain `Authentication-Results`,
`ARC-Authentication-Results` and three `ARC-Seal` headers. Two structural variants had approved
header order lengths 10 and 11; both had two plain authentication headers, three ARC authentication
headers and two `Received-SPF` headers, and the longer variant also had `List-Id`. The retained
fixture uses only header names and order with fictional values. No captured header value or verdict
syntax was retained, so this is header-survival evidence, not proof of original-hop trust, verdict
quality or parser correctness for the real values. No Microsoft 365 journal wrapper appeared during
this window, leaving its attachment format and plain/ARC survival unverified by Loop 99. The
provider-documented `External` versus `Global` journal scope behavior was not retested: no
self-spoof was sent because the enabled multi-channel setup made the receipt-to-signal result
unassessable. Explicit product capture disposition is also pending; expiry removed the observed
capture rows but no disposal POST/readback was completed.

Loop 105 production capture (2026-10-04) supplied the Microsoft 365 journal shape. Two captured
structures from the journalled mailbox were multipart journal reports carrying the original as a
`message/rfc822` part (the outer multipart subtype is not captured), so the embedded header boundary
was selected. The embedded original
kept one plain `Authentication-Results` and one `Received-SPF` and carried no ARC headers. The outer
journal envelope carried its own plain `Authentication-Results`, `Received-SPF`, one `ARC-Seal` and
one `ARC-Authentication-Results`; that ARC hop belongs to journal delivery and says nothing about the
original. The retained fixture `test/fixtures/ingest/inbound/microsoft-journal-wrapper.json` keeps
names and order only. One journalled send produced two journal structures (explained below). No
Google dual-delivery copy reached the product in that window although the Google mailbox accepted
the messages (explained below), so the Google route's captured shape is still Loop 99's alone. The window was explicitly
disposed: before, deleted and after counts 2, 2 and 0, read back identically. Journal scope behaviour
for self-spoofed mail remains untested.

Provider-side delivery evidence (2026-10-04, read-only provider message trace and audit log) explains
both Loop 105 anomalies and adds one larger loss. Raw values are held only in the private evidence
root.

- **Journal doubling.** A `Global` journal rule writes one journal report per delivered copy of a
  message. A tenant transport rule that copies every message to a second, external address makes
  every journalled message arrive twice: distinct report Message-IDs and sizes, one original
  Message-ID, sent seconds apart. Production evidence showed about 2,106 journal rows for about
  1,060 messages. The product cannot itself duplicate (per-invocation receipt ID, idempotent insert)
  and has no merge yet (MSS-0450).
- **Journal reports for enforcing senders are rejected at the receiving edge.** Over three days,
  54 of 62 journal reports were refused by the receiving email service's MX with
  `550 5.7.1 DMARC checks failed` before the Worker ran: every report whose original sender
  publishes `p=reject`, and none of those for `p=none` senders. The journal route therefore observes
  only non-enforcing senders until MSS-0451 is fixed. Each refusal also bounces to the tenant's
  journal undeliverable address.
- **Google dual delivery of rig mail is rejected on SPF.** The audit log shows the routing rule fired
  for every rig message and the copy was sent, then refused by the receiving MX with
  `550 5.7.1 <google ip> isn't allowed to send email for <envelope sender>`. Dual delivery re-sends
  the original with its original envelope sender from Google's servers. The rig domain publishes
  `-all` SPF naming only the rig host and does not DKIM-sign, so SPF hard-fails and nothing else
  aligns; Google's ARC seal does not prevent the refusal. Why Loop 99's rig copies arrived is not
  established from evidence.

**Mail-rig capture procedure: what a sender must satisfy for a Google-route copy.** The rig message
must authenticate after forwarding: a DKIM signature aligned with the header From domain, and an SPF
record on the envelope domain that does not hard-fail third-party hosts (`~all` or no `-all`), until
a controlled send shows which of the two the receiving edge actually requires. A rig domain with
`-all` SPF and no DKIM cannot produce a Google-route copy. Before any capture window, read the
provider audit log for a prior rig send rather than inferring from the product side.

## 12. Cost model

Estimated for a **small deployment monitoring fewer than 10 domains**, at roughly 10–20 reports per
day per domain and 20–50 detail rows per report. Figures verified against published pricing on
2026-08-17.

| Component | Estimated usage | Included allowance | Cost |
|---|---|---|---|
| **Workers Paid base** | — | — | **$5.00/mo** |
| Worker requests | <50k/mo | 10M/mo | $0 |
| Worker CPU | <1M ms/mo | 30M ms/mo | $0 |
| Container prober | Burst-only `lite` instance | 25 GiB-hours memory, 375 vCPU-minutes and 200 GB-hours disk | $0 at this scale; maximum $0.000121 per 60-second burst beyond the allowance at 100% allocated CPU, with actual CPU cost lower |
| D1 storage | ~1.1 GB at 24 months | 5 GB | $0 |
| D1 rows written | ~500k/mo | 50M/mo | $0 |
| D1 rows read | ~10M/mo | 25 **billion**/mo | $0 |
| R2 storage | ~2.2 GB at 24 months | 10 GB-month | $0 |
| R2 operations | <10k/mo | 1M Class A, 10M Class B | $0 |
| Queues | ~14k ops/mo | 1M/mo | $0 |
| KV | ~10k writes/mo | pay-per-use | ~$0.05 |
| Analytics Engine | ~160k points/mo | 10M/mo, **not currently billed** | $0 |
| Durable Objects | light, no held connections | 1M req, 400k GB-s | $0 |
| Email Routing (inbound) | unlimited on every plan | — | $0 |
| Email Sending (digests) | ~100/mo | 3,000/mo | $0 |
| Custom hostnames | <10 | 100 free | $0 |
| Access | 1 user | 50 users free (UNVERIFIED — see §12.1) | $0 |
| Static assets | Every dashboard request traverses in-code authentication | Worker request allowance | $0 at this scale |
| Workers Logs | minimal | 20M events/mo | $0 |

**Total: about $5/month**, and the $5 is the Workers Paid plan itself.

**The paid plan is a floor, not a choice.** The Free plan caps CPU at 10 ms per invocation, which is
not survivable for a handler that decompresses and parses a report. This is the one place the plan
tier is load-bearing rather than a convenience.

### 12.1 Not included in the table

**External telemetry ingest.** Logs and traces are exported to an external OTLP destination, so that
cost belongs to the destination and depends entirely on its own allowances. Setting `persist: false`
per signal avoids paying twice by also storing in the Cloudflare dashboard.

**The Access free-tier user count** is well corroborated but was not confirmed from a
Cloudflare-owned pricing page during research — their pricing tables render client-side. Verify
before relying on it.

### 12.2 Sensitivity

These are order-of-magnitude estimates, not measurements. Every volume figure in this document is an
estimate and should be replaced with real data once reports are arriving.

**The dominant uncertainty is records per report, and it does not scale with mail volume — it scales
with unique source IPs.** A domain sending through one provider produces a handful of rows per
report. A domain with several providers, many forwarding paths, or one under active spoofing can
produce one to two orders of magnitude more from the same receiver.

Even so the headroom is very large. The binding constraint is **D1's 10 GB hard per-database cap**,
and at roughly 1.1 GB over 24 months a deployment would need about 20× this volume to approach it.
That is what the rolling detail window exists for, and it is far over the horizon at this scale.

### 12.3 The two ways this actually gets expensive

Neither is about volume. Both are violations of a rule in the Workers design rules doc.

**Holding a connection.** An outbound WebSocket bills for wall-clock duration, because hibernation
only applies when the Durable Object is the *server*. One month of held connection consumes most of
the included duration allowance on its own — for a single socket. See design rule 2.

**A query that scans.** D1 bills rows *scanned*, not returned. A dashboard query with no usable index
scans the whole table on every page load: cheap at ten thousand rows in development, quietly not
cheap at four million in production. Index design here is a cost decision, not a latency one. See
design rule 8.

### 12.4 Analytics index length conflicts with the frozen sampling key

Current platform limits, reverified on 2026-08-17, allow exactly one index per data point and cap
that index at 96 bytes. The original `{tenant_id}:{policy_domain}` contract can exceed the cap.

**Resolved in MSS-0143:** preserve every legacy index at or below 96 UTF-8 bytes byte-for-byte. For
longer values, derive the versioned 74-byte index
`sha256-v1:{hex_sha256(length_prefixed_tenant_and_policy_domain)}`. Length-prefixing makes the two
inputs unambiguous; the full SHA-256 digest avoids truncation collisions while keeping the original
tenant/domain pair as the sampling unit. Existing queries retain their historical identity,
over-limit keys had no writable legacy history, and `_sample_interval` weighting does not change.

## 13. Open questions

Carried forward deliberately. Each is a task on the board.

**RESOLVED since the initial assessment:**

- ~~Whether blocklist checks are viable given the public-resolver problem.~~ **Answered: no, not as a
  default.** See §5.3. Ships opt-in with a user-supplied key or not at all.
- ~~Which IP-to-ASN and geolocation datasets are AGPL-redistributable.~~ **Answered: iptoasn.com
  (public domain) for ASN, DB-IP Lite (CC BY 4.0) for geo if geo is built at all.** See §5.4 and §5.5.

- ~~Whether the platform container runtime permits outbound TCP on port 25.~~ **Answered: yes, empirically.** See §5.1.

- ~~Whether the DoH JSON API surfaces Extended DNS Error codes, or whether wireformat is required.~~
  **Answered: the JSON API exposes a human-readable `Comment` string array, while wireformat is
  required for typed OPT/EDE code parsing.** See §5.2.

**Still open:**
- Whether an unhandled exception in the email handler produces any SMTP-level signal to the sender,
  and whether `250 OK` is returned before or after the handler runs.
- Whether Email Routing modifies or re-encodes attachments before the Worker sees `message.raw`.
- Real report volume and per-report record cardinality — all §3-adjacent sizing figures are
  order-of-magnitude estimates, not measurements. Validate against real data before finalising
  partitioning and retention.

## Wave 44 corrections: signature bytes, replay leases and evidence populations

Focused source and live read-only evidence, 2026-09-05. These findings refine the Wave 43
interpretation without changing the frozen queue or archive contracts.

- ARC authentication: a standards-valid signature can fail if the final emptied signature header
  contributes a terminal CRLF to the verification input. The fetched RFC 6376 section 3.7 rule
  applies to the final AMS and seal signature header. Two exact SMTP archives passed an independent
  verifier while the repository verifier failed. A standards-correct signing fixture first made
  seven expected-pass cases fail; omitting the terminal CRLF in both verification paths made the
  focused suite and both real archives pass. Stored historical report authenticity does not change
  merely because verification source is repaired: the supported reprocess path deduplicates existing
  report rows before resolving authentication. Do not claim a local verdict repaired stored provenance.
- A report count is not a report primary key. The two intended natural SMTP arrivals were resolved
  through receipt events and exact archive-key joins; literal sequential report IDs returned no rows.
  Keep ingest origin attached to every comparison: operator-upload content proves parsing, while
  SMTP-origin receipt and archive joins prove delivery.
- Aggregate report rows cannot populate inbound-copy correspondent or dual-HMAC projections.
  Those require an enabled inbound channel and a qualifying direct-copy or journal envelope.
  Zero channels and zero inbound evidence explain an empty projection without implying that the
  aggregate SMTP path failed. No report-to-inbound correlation is present to infer that join.
- The existing pre-resolution lease is a child of the archive row with ON DELETE CASCADE. An actual
  schema SQLite reproduction showed that claim, enqueue, then archive deletion removes the lease;
  unresolved re-parking can then be claimed at the next five-minute cycle. Keeping the parent row
  instead leaves a nested consumer claim busy. A lease-preserving consumer handoff must be resolved
  within an approved contract before this sequence can claim the settled fifteen-minute throttle.
  No archive column, queue field, terminal state or migration was introduced to conceal this conflict.
- Selector rows-read budgets must measure the selected domain rather than every DKIM row in a tenant.
  Report-first indexed lookups reduced the exact gate scope from 774 to 122 reads (both results empty).
  A separate populated control reduced 884 to 308 reads with identical 37-row results and no writes.
  A preceding CI failure at the same 774 reads predated this wave's browser activity, excluding its
  synthetic residue as the cause of that observed breach. The budget and returned surface were retained.

## Wave 45 operational read-backs (2026-09-06)

- A relay proof accepted for the credential's sole enrolled proof mailbox is not a stored-report proof at another environment. The current aggregate-proof endpoint accepts an empty object and derives both the receiver and policy domain from the credential. It has no arbitrary staging-recipient input. The received, unchanged proof message can cross the existing explicit SMTP rig helper to staging, but staging still requires its policy domain to be actively monitored. In the Wave 45 read-back the message reached an SMTP receipt and unmonitored-domain triage with no report rows. Existing domain creation always reconciles authorization DNS; it has no no-publish switch. Do not repair this cross-environment proving gap by silently enrolling a real domain, changing DNS, altering the proof XML, or relabelling the triage receipt as a stored report. Resume with an owner-approved monitored-domain/DNS arrangement or a supported proof contract that explicitly resolves the environment boundary.

- A scheduled handler branch does not establish an installed trigger. The processor had a canonical five-minute retained-reconciliation branch in source, but remote trigger read-back exposed only its daily schedule. The tracked configuration also contained only that daily schedule, so exact desired-versus-deployed equality was green while the intended handler was unreachable automatically. Verify the configured cron set against the operational requirement as well as the deployed set. The Wave 45 drain reuses that existing five-minute handler; its schedule registration belongs to processor configuration and the explicit trigger-deploy/read-back path, not version upload alone.

- Browser contrast measurement must resolve the rendered background. The brand wrapper has a transparent background over an opaque sidebar; interpreting computed transparent RGBA as black reported a 1.28:1 ratio for correctly dark text in the light palette. Walking ancestors to the opaque sidebar resolved the measurement without reducing the AA threshold. Keep the selected theme preference separate from the concrete rendered palette: System remains the selector/storage value while the rendered root attributes are Light or Dark.

## Wave 50: incoming Worker event flags do not provide a loss denominator

Live read-only through the production ingest Worker bindings, source 8b1146c2d868dd5c5830449dc58f8bd554ec8b5f and runtime 34170836802.1, on September 8. Resolve the reporting host and enabled inbound target privately, then select its longest-suffix matching zone. The bound database has 2019 inbound rows and receipt-observed channel state; a discarded preliminary lane result used inconsistent resource state and is not evidence.

Live GraphQL schema exposes `isLastEvent` (last event for this email), `sampleInterval` (adaptive sampling interval), `eventType`, `action`, and `status`. Zone dataset settings return enabled, maxDuration 2678400 seconds, notOlderThan 2678400 seconds (31 days), and maxPageSize 10000. These are query limits, not a guarantee of complete message coverage.

For [2026-09-06T00:00:00Z, 2026-09-08T00:15:56.506Z), `emailRoutingAdaptive(limit:10000, filter:{to:resolvedTarget, datetime_geq:start, datetime_lt:end})` returned 4868 rows: 2839 deliveryFailed, 2021 dropped, eight error. Every row was incoming, Worker action, isLastEvent 0 and sampleInterval 1. The result was untruncated. No exact-target final-event denominator exists in this response.

Discriminating controls used the same zone and interval. Omitting the target filter returned 4877 rows: the above population, seven further incoming Worker dropped/nonfinal events and two outgoing newEmail delivered/final events. Thus the final-event filter has a positive control. Four separate reporting recipients on the bound reporting host supplied the seven incoming control events; all seven correlated within two seconds with seven bound-D1 SMTP receipt timestamps. Successful receipt therefore appears as dropped and nonfinal on this receiving route. Neither dropped nor deliveryFailed alone identifies lost mail or an authentication rejection. The controls identify the present projection limitation; they do not prove a universal impossibility for every route or future provider implementation.

Re-run control SQL: `SELECT received_at FROM ingest_receipt_event WHERE ingest_origin='smtp' AND received_at>='2026-09-06T00:00:00Z' ORDER BY received_at`. Match reporting-host event timestamps privately; retain aggregate counts only. Re-run the provider query with the same fields plus `datetime`; use a separate whole-zone alias with `isLastEvent:1`. Retain no targets, subjects, message IDs, error details or header values.

Worker admission evidence is a separate stage. The last observed event at 2026-09-07T18:45:18.112Z admitted a message with 8967 of 10000 messages and 2480817742 of 2621440000 derived bytes remaining. That historical event does not prove present channel activity. Upstream forwarding bypass, pre-Worker authentication loss, and Worker admission rejection remain separate unquantified populations here. Stored survivors cannot supply any missing denominator. Do not publish a loss rate from this dataset until a receiving-route final-event projection is demonstrated against persisted positive controls and independently classifies the claimed loss stages.

Current documentation: https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-email-routing/ and https://developers.cloudflare.com/email-service/observability/metrics-analytics/ describe raw and aggregated adaptive event queries; they do not establish receiving-Worker final-event completeness.

Wave 50 admission-stage follow-up: zero new persisted inbound rows did not mean zero Worker activity. A native invocation query after the last receipt returned ten exceptions through September 8 00:30Z and eleven on a subsequent read, sample interval one. Existing exported exception metadata supplied twelve distinct traces with `inbound-non-message-part-too-large`, from September 7 19:39:06.273Z through September 8 00:01:08.170Z. The 64 KiB non-message MIME-part guard is in `src/ingest/inbound/headers.ts`; extraction precedes admission/outcome logging in `src/ingest/inbound/edge.ts`. Eleven traces predate the opening v0.22.0 read-back and one follows it. These are Worker parsing-limit failures, not proof of budget exhaustion or pre-Worker authentication rejection. Native count versus exported trace count remains unreconciled; neither is a complete message denominator. The guard remains unchanged.

Re-run native control: `workersInvocationsAdaptive(limit:1000,filter:{scriptName:resolvedIngestRole,datetime_geq:"2026-09-07T18:45:19Z",datetime_lt:end}){dimensions{status} sum{requests errors} avg{sampleInterval}}`. Compare the positive-control interval 17:30:00Z through 18:45:19Z on September 7, which returned three successes and three exceptions. Exported log queries select that exact production service and interval; project `exception_message`, `exception_type` and timestamp only. Native stored-log queries return no events because logs are exported with persistence disabled, so native emptiness is not exception absence. Never retain the envelope metadata attached to those exported events in public-bound evidence.

Wave 50 exact-window closing control at September 8 01:06Z: re-running the fixed [2026-09-07T18:45:19Z, 2026-09-08T00:30:00Z) interval returned ten native exceptions and twelve distinct exported guard-failure traces. A wider native query ending at 01:05:38Z returned twelve exceptions; this is a different window and does not reconcile the fixed-window discrepancy. Both sources show activity, while the latest admission outcome remains the historical admitted event above. No idle-channel, current-budget-exhaustion or numerical loss claim follows.

Wave 50 later census correction at 2026-09-08T01:24Z: bound production now has 2020 inbound rows, with one new direct copy received at 01:06:56.935Z, before v0.22.1 deployed. The latest admission outcome at 01:06:57.093Z admitted that message: daily messages used 1, remaining 9999; bytes used 59964, remaining 2621380036. The earlier zero-arrival interval and its exception evidence remain valid for their timestamps, but are not the closing population. Four rows now carry the plain projection, including the one new row; each has two plain headers, zero plain malformed verdicts and one combined malformed verdict. This is not enough to identify failing syntax, and it does not supply the missing provider denominator. The final production read-back is source 0d7ebee7f1f71c909c68890b7b56a65d59f3f7fa, run 34176063951.1; the new row predates that rollout.


## Wave 51 measured inbound and reporting boundaries

Completed production-ingest interval [2026-09-07T18:00:00Z,2026-09-08T15:30:00Z): exported telemetry has80 distinct non-message-part-limit exception traces and20 distinct admitted traces; D1 has20 distinct admitted evidence rows. Native Workers analytics has66 scriptThrewException and20 successful invocations, avg.sampleInterval1. This is an exact-window discrepancy14, not explained by export duplicate logs or sampling. The earlier native timestamp-query failure was repaired with the introspected lowercase string scalar and a100-group query. No shared invocation identity proves which instrument loses events. Export-observed rejection share80percent is not end-to-end delivery loss. Rejected MIME structure and correspondent correlation remain unobservable; stored survivors cannot supply them. The64KiB guard is unchanged.

No genuine failure report was observed after owner-published failure destinations. Official Gmail and Microsoft365 documentation states non-emission of failure reports; those two groups account for72 of73 observed aggregate reports. The residual group remains unproven. RFC9991 permits receiver discretion. MSS-0344 therefore accepts focused parser/privacy/retention/role-render and release proof plus a monitored absence census; genuine arrival is additional evidence. Sources: https://support.google.com/a/answer/2466580?hl=en ; https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dmarc-configure?view=o365-worldwide ; https://www.rfc-editor.org/rfc/rfc9991.html . Fetched2026-09-08.

Four monitored domains publish aggregate destinations reaching both staging and production. Staging has193 aggregate identities across them,71 intersect production and122 are staging-only. This retained-corpus difference does not isolate delivery loss. Live retention settings match730 detail days,30 inbound days and7 failure days; full external Access-policy parity remains unproven. The account-scoped Access list succeeds; a prior unscoped error does not prove missing capability. No DNS or routing change was made.

The fresh plain-Authentication-Results cohort has17 rows:13 strict plain successes and4 malformed results. Available shape-only records expose names/order, not token grammar, so they cannot identify a failing grammar fixture. No parser change is justified from this population.


Wave 51 Access follow-up supersedes the earlier unproven-policy comparison: deployed authenticated origins were derived from app Worker bindings. Production has one matching self-hosted Access application, a 24-hour session and three policies; staging has no matching Access application in the account-scoped inventory. This exact-origin comparison does not yet exclude wildcard applications or alternate public destinations; effective Access parity remains unproven pending that match check. Both app roles still require in-code JWT verification; the absent hostname policy is not evidence that anonymous requests pass that verifier. No policy, DNS or routing change was made.


## Wave 57: direct dead-letter routing is a mixed permanent-outcome path

Source mapping at the Wave 57 integration boundary establishes one direct producer call: `src/workers/processor.ts` supplies `env.INGEST_DLQ.send(message)` as `deadLetterSink` to the primary queue consumer. `src/storage/queue-consumer.ts` routes `PermanentQueueFailure` there and acknowledges the original only after the sink succeeds. Transient failures instead retry and reach the platform dead-letter mechanism after retry exhaustion.

This deliberately records unknown/inactive/removed/ambiguous recipient outcomes and malformed, hostile, unsupported or budget-rejected payloads. It also carries real processing failures: `InternalFailure` maps to a permanent `processing-failure` outcome in `src/storage/report-processor.ts`. Therefore direct queue write volume is neither a transient failure rate nor proof that all rejections are benign. Queue aggregates cannot resolve its cause mix.

Ordinary dead-letter consumption creates tenant triage and marks receipt `dead_lettered_at`, which feeds operator diagnostics and telemetry. Pre-resolution rejects use the global pre-resolution archive/lifecycle path and do not create the ordinary tenant triage count. Those evidence populations must remain distinct.

Live read-only verification for 2026-09-08T23:00:00Z through 2026-09-09T00:00:00Z found one primary `DeleteMessage/dlq` and one dead-letter `DeleteMessage/fail`; the live dead-letter consumer has no further dead-letter queue. This establishes terminal queue discard is reachable. Hourly aggregates cannot identify a payload, correlate the two events to one payload, or establish absence of its raw archive bytes. MSS-0238 records this occurrence; its unchecked AC2 is the rejected conditional acceptance-of-silence branch, while AC5 was already checked.

## Wave 61 review: the authenticated write path does not require a browser

Verified against source on 2026-09-16, after Wave 61's whole production chain parked because Chrome
browser control returned an unavailable-token error before tab access. The same signature had already
cost Wave 59 its browser reconnection, so it is a repeated environment failure, not a one-off.

The app Worker accepts a Cloudflare Access **service token** by deliberate design, so an interactive
browser session is not the only way to reach an authenticated write.

- `src/security/access.ts` `verifyAccessJwt` passes `requiredClaims: ["aud", "iss", "exp"]` only. The
  code comment states the reason: a service-token JWT carries no `nbf` and no `email`, and requiring
  either would reject every non-identity caller while adding nothing over `exp`.
- `src/security/roles.ts` `identityKeyFromAccessPayload` returns the `email` claim when present and
  otherwise falls back to `common_name`, which is the service-token identity claim. Nothing in the
  authentication or role path rejects a non-email identity; a service token is assigned a role exactly
  like a user JWT.
- `test/security/access.test.ts` carries an explicit case named for accepting a service token JWT that
  has no `nbf` claim.

The MTA-STS refresh route is `PUT /api/v1/domains/:domain/mta-sts`, declared in
`src/api/modules/mta-sts-initial.ts` and mounted through `src/api/routes.ts`. Its body must be exactly
four keys: `confirmation: "refresh-testing-policy"`, `expectedPolicyId` matching `^[a-f0-9]{16}$`,
a positive safe-integer `expectedRevision`, and `maxAge` between 300 and 31557600. Every request runs
`authenticateAccessRequest`; a `PUT` additionally requires the resolved role to be `admin` or
`operator`, returning 403 otherwise.

The credential type is already proven against production non-interactively: the release workflow's
"Prove authenticated and public production reachability" step runs `scripts/ci/authenticated-smoke.mjs`
with `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers against `/api/v1/domains`. The same
pair drives the deployed Playwright suite through `e2e/harness-environment.mjs` header injection, with
no cookie or `storageState` mechanism at all.

**What this does NOT establish.** The proven production call is a `GET`, which any role satisfies. It
does not show that the CI service token's `common_name` resolves to `admin` or `operator` through
`ACCESS_ADMIN_IDENTITIES` or the `identity_role` table, and a `PUT` under `viewer` returns 403.
Establish the role with one bounded authenticated `GET` before planning any write through it.

**Correction, verified live 2026-09-16: a usable service token IS reachable from a working copy, and
the earlier "no token value is reachable by an agent session" claim was WRONG.** The repository's
gitignored `codex/service-token.env` holds a `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` pair,
and `AGENTS.md` already documents it for the deployed browser suite. Its reach is not
uniform, and the discriminator is the host, not the token:

- Against the **staging** app host it is `admin`: `GET /api/v1/roles`, which rejects anything below
  `admin`, returned 200.
- Against the **production** app host it is `operator`: `GET /api/v1/roles` returned 403 while
  `GET /api/v1/inbound/capture-window`, which requires `admin` or `operator`, returned 200.

`operator` is exactly what `PUT /api/v1/domains/:domain/mta-sts` requires, so every MTA-STS product
write on every monitored domain is reachable without a browser. Two traps sit beside this. The tracked
`wrangler.jsonc` is the staging configuration, so the app host it names is staging and not the
production console; resolve the production host from the protected environment, never from the
repository. And the console sidebar renders the literal strings "Operator" and "Signed in via Access"
unconditionally in `src/client/app-shell.jsx`, so reading them off a page proves the page rendered and
nothing about the session's role. Prove a role with a call whose own handler gates on it.

A service-token call to the product's own API is not a bypass of the no-script-API rule. It is the
same authenticated API the console drives, without the browser. Direct D1 writes and Worker script-API
writes remain forbidden.

## Wave 79 preparation: wrangler under Codex silently loses the stored login

Codex sets `XDG_CONFIG_HOME`, and wrangler then looks for its OAuth state under
`$XDG_CONFIG_HOME/.wrangler` instead of the macOS default where the stored login lives. With no
config found, every account command fails with `In a non-interactive environment, it's necessary to
set a CLOUDFLARE_API_TOKEN environment variable`, and a TTY attempt falls into a fresh OAuth login
that times out. `wrangler whoami` can still look reachable. This is an environment fault, not an
authentication failure, and it is not a reason to park.

Run every wrangler command in a Codex session as
`env -u XDG_CONFIG_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME -u XDG_DATA_HOME npx wrangler ... </dev/null`.
Wave 70 found and used this fix; Wave 78 did not reuse it and parked the staging recreate on the
symptom. Reproduced on 2026-09-22: setting `XDG_CONFIG_HOME` alone reproduces the error, and the same
command without it lists queues and D1 databases non-interactively.

## 2026-12-07 addendum: inbound copy evidence and journal scope

Section 11.1 records two separate historical production captures. The retained fixtures contain
header names and order only. They describe copies that arrived, not all attempts on either route.

- [Microsoft 365 journaling](../../../test/fixtures/ingest/inbound/microsoft-journal-wrapper.json)
  (Loop 105): the outer multipart journal envelope contained a `message/rfc822` part. The embedded
  original was the selected boundary. It contained plain `Authentication-Results` and `Received-SPF`,
  but neither `ARC-Authentication-Results` nor `ARC-Seal`. The outer envelope had all four.
  Outer ARC is not evidence about the embedded original. The capture did not establish the outer
  multipart subtype, byte-for-byte attachment intactness or the presence of unrecorded headers.
- [Google Workspace dual delivery](../../../test/fixtures/ingest/inbound/google-dual-delivery.json)
  (Loop 99): the selected boundary was the outer headers of a direct copy, with no embedded
  wrapper. Plain `Authentication-Results` and `ARC-Authentication-Results` were present, along with
  three `ARC-Seal` headers. This does not establish which hop produced a trustworthy verdict.

The self-spoof scope rule in section 11.1 is setup guidance, not an observation from either capture.
Exchange can classify an anonymous SMTP message as internal when its `MAIL FROM` uses an accepted
domain. An External-only journal rule can therefore miss that case. The expected configuration is
Global scope with downstream outbound filtering. The historical captures did not compare scope
behaviour for a controlled self-spoof under External and Global rules. The empirical scope question
remains open.
