---
kind: design
reader: contributor
design_status: approved
---

# Public domain checker decision

This page records a design. For how it works today, see
[Security boundaries](../architecture/security-boundaries.md).

Status: decision record for MSS-0270.
Decision date: 2026-08-26.
Scope: anonymous posture lookup only; this record authorises no route, Worker or data collection.

## Decision

**No-go before the repository is public, and no batch checker.** Do not add a public checker to the
current public Worker or to the authenticated application Worker. Reconsider a single-domain checker
after public release only if it is deployed as a dedicated anonymous Worker with the controls below.
Batch, history, accounts, saved results, reports and any import/ingest feature are explicitly out of
scope.

The potential utility is a disposable explanation of current DNS posture. It does not justify an
anonymous assessment endpoint that can consume authenticated bindings, retain submitted domains, or
create an unrestricted DNS-fan-out service. A no-persistence result is not evidence about a domain's
mail traffic and must never be presented as one.

## Required shape if reopened

The checker is a new, separately deployed public Worker. It has no D1, R2, Queue, KV, Analytics
Engine, Durable Object, archive, notification, DNS-publisher, authenticated-app or tenant-data
binding. It also has `workers_dev` and preview URLs disabled. Its only stateful facility is a
dedicated rate-limiter binding used for admission; that binding's opaque counter key is not a product
record and must never contain the submitted domain or a raw client address.

The one allowed request has exactly one syntactically valid public DNS name. It may return only
bounded DNS-derived findings for that name. It does not follow arbitrary URLs, connect to mail
servers, accept a selector list, enqueue work, trigger an authenticated assessment, or use a client
supplied resolver. The response has `Cache-Control: no-store`; application logging and telemetry
exclude the submitted name and response body.

The check profile is deliberately smaller than the authenticated assessment engine:

| Budget | Mandatory ceiling | Why |
| --- | ---: | --- |
| Domains per request | 1 | Prevents a scanner or batch endpoint. |
| Accepted requests per opaque client key | 6 per 60 seconds | A human retry budget, not a high-volume enumeration allowance. |
| DNS/DoH subrequests | 40 | Covers a bounded basic posture result while preventing recursive-expansion spend. |
| Concurrent external connections | 6 | The platform-wide maximum; implementation uses a smaller bounded pool. |
| Response body | 64 KiB | Prevents response amplification. |
| Persistent product records | 0 | No D1/R2/KV/Queue/analytics write, cache entry or saved history. |

Cloudflare's Worker rate-limiter binding is location-local. It is an admission and cost-brake control,
not proof of a deployment-wide abuse ceiling; a distributed client can reach more than one location.
The implementation therefore needs an independently configured edge abuse control and an operator
cost alert before it is enabled. If either control is unavailable, the Worker returns a configuration
failure rather than serving checks.

## Abuse and privacy boundary

| Risk | Required control |
| --- | --- |
| Domain enumeration and costly recursive DNS expansion | Strict one-domain input, the request and subrequest budgets, closed DNS-name validation, bounded concurrency and no batch input. |
| SSRF, network scanning and SMTP probing | DNS resolution only through the approved resolver; no arbitrary fetch, TCP, redirects, mail probe or caller-selected endpoint. |
| IP-address or submitted-domain retention | Derive a non-reversible rate key at the edge, do not write request identifiers, names or findings to product stores, and remove them from logs/traces. |
| Cross-surface privilege escalation | Use a dedicated Worker with no application/tenant bindings; do not add the route to `app` or the existing policy/report ingress Worker. |
| Misleading posture claims | Return explicit `unknown`, `unavailable` and `skipped` states. A lookup failure or omitted check is never a pass. |
| Cost abuse across locations | Pair the Worker limiter with a deployment-wide edge rule and a cost alert; do not represent a per-location counter as a global budget. |

DNS replies and names remain hostile input. The checker must apply output-size bounds and escape all
rendered values. It must not resolve private address literals, recurse through unbounded SPF includes,
or surface raw resolver diagnostics that contain untrusted text.

## Worker-separation compliance

The current contract permits anonymous policy and TLS-report ingress only in the public boundary and
forbids public paths in `app`. A dedicated checker strengthens that rule: it isolates expensive,
attacker-controlled assessment from both the authenticated dashboard and the report-ingress bindings.
It must have a distinct hostname and no route on the dashboard hostname. No client request can cause
a read of tenant data, raw reports, application audit data or hosted-record credentials.

## Rejected alternatives

| Alternative | Rejected because |
| --- | --- |
| Add a public endpoint to `app` | It breaks the non-convergence rule and makes anonymous traffic reach authenticated dependencies. |
| Add the checker to the existing `public` report-ingress Worker | It unnecessarily co-locates a high-fan-out scan surface with archive and queue admission bindings. |
| Support a submitted list of domains | It changes a human lookup into a scanning service and defeats the rate budget. |
| Reuse authenticated assessment runs or persist public results | It leaks product capacity, makes a public request tenant-adjacent, and creates retention obligations. |
| Use only an IP-keyed Worker limiter as the global abuse control | The documented limiter is location-local and shared-NAT addresses are imperfect client identities. |
| Fetch MTA-STS policies or probe SMTP from the public endpoint | Those are arbitrary network operations outside a bounded DNS posture lookup. |

## Go criteria and proof obligations

This decision becomes go only when all checks below pass against the proposed dedicated Worker:

1. A binding inventory proves it has only the dedicated rate limiter and the approved DNS resolver
   configuration; it has no data, queue, credential or service-binding capability.
2. Route tests reject extra JSON keys, multiple domains, address literals, malformed names,
   unsupported methods and oversized requests before DNS work.
3. Adversarial tests show the 40-subrequest, connection and response-size caps hold for cyclic or
   large DNS answers; unavailable data is rendered as unavailable rather than pass.
4. Tests and a deployed configuration read-back prove no public path exists in `app`, no dashboard
   hostname routes to the checker, and workers.dev/preview addresses are disabled.
5. A log/telemetry inspection proves no raw address, submitted name or response is retained. The
   rate-limiter counter is documented separately as minimal operational control state.
6. A deliberate limiter exhaustion test yields `429` before resolver work. A separate edge-control
   test proves the deployment-wide abuse guard and cost alert are active.
7. A privacy and legal review accepts the anonymous request processing and the public documentation
   accurately states that no result is saved.

## Sources and current constraints

- [Cloudflare rate limiting bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  document the 10/60-second limiter periods, opaque keys and location-local counters; checked
  2026-08-26.
- The repository [Cloudflare Workers design rules](https://github.com/trustheader/trustheader/blob/main/.github/tracker/history/doc-0005%20-%20Cloudflare-Workers-design-rules.md)
  and [domain contract](https://github.com/trustheader/trustheader/blob/main/.github/tracker/history/doc-0004%20-%20Email-security-domain-contract.md) freeze
  the six-connection ceiling, bounded concurrency, unknown-vs-pass semantics and public/app
  separation.
