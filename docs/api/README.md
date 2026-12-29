---
kind: reference
reader: integrator
---

# Application API

The authenticated application API uses the `/api/v1` prefix, served by the `app` Worker. Its checked
OpenAPI description is [openapi-v1.json](openapi-v1.json) — read that file, not this page, for exact
request and response shapes. This page is for a caller or reviewer who needs to know how the router
works, what the error and pagination conventions are, and where the authoritative artifact lives.

## Authenticity of this description

A contract test asserts that the OpenAPI artifact's path and method set is exactly `API_V1_ROUTES`
as declared in `src/api/routes.ts`, and fails the build if a route is added to the router without a
matching artifact entry, or vice versa. Treat the artifact as authoritative for the current route set
and shapes; treat this page as authoritative for how to read it.

## Authentication

A request under `/api/v1` is verified against the configured JWT before any dependency is
constructed: `app`'s request handler resolves the authentication environment and verifies the assertion ahead
of routing, so an unauthenticated or misconfigured request never reaches a repository or a database
binding. Handlers reuse that request's verified identity, or verify it when invoked independently,
before touching their own dependencies.
See [Security boundaries](../architecture/security-boundaries.md) for the full mechanism — the
verified claims, the algorithm constraint, the header name, and the three-way failure mapping.

Whether a deployment admits human single sign-on, service tokens, or both is an Access application
policy decision. Compose can also use generic OIDC; see [Docker Compose](../operators/compose.md).
The OpenAPI security scheme describes the Cloudflare Access assertion boundary.

State-changing requests must use an HTTP or HTTPS request URL. If sent, `Origin` must be a single
valid origin matching the request URL, and `Sec-Fetch-Site` must be `same-origin` if present. When both
headers are absent, Cloudflare Access rejects human requests with a `CF_Authorization` cookie.
Generic OIDC treats any non-empty `Cookie` header as a browser session and rejects the request unless
the identity is a service token. If you call the generic OIDC API directly with a bearer token, send
it without cookies to omit both origin headers. A rejected request returns HTTP 403, `access-denied`,
and `Request origin is not permitted`. `GET`, `HEAD` and `OPTIONS` are exempt.

## Versioning

`/api/v1` is the compatibility boundary. An incompatible request or response change requires a new
versioned prefix rather than a silent change to v1. Additive changes must remain optional for
existing callers.

## Route groups

One line per group, not per route — the full route list is `API_V1_ROUTES` in `src/api/routes.ts`
and the artifact.

| Group | Covers |
|---|---|
| Overview | `/api/v1/overview` - the dashboard landing summary. |
| Viewer | `/api/v1/viewer` - verified caller identity and resolved role. |
| Domains | `/api/v1/domains` and `/api/v1/domains/:domain` - monitored-domain CRUD, verification, hosted SPF, MTA-STS transitions, RDAP registration and the delegation-exit bundle. |
| Reports | `/api/v1/reports`, its detail, raw and evidence sub-routes, and the authenticity-override toggle. |
| Failure reports | `/api/v1/failure-reports` tenant-scoped listing/detail and per-report complete raw-plus-derived deletion; domain purge is separately bounded. |
| Report import | `/api/v1/reports/import`, `/api/v1/reports/import-status`, and `/api/v1/reports/reprocess`. |
| Assessments | `/api/v1/assessments` list and trigger, and `/api/v1/assessments/:runId` detail. |
| Inbound analysis | `/api/v1/inbound/*` - opt-in inbound-copy setup, correspondent inventory, header-derived evidence, posture summaries and signals. |
| Compliance | `/api/v1/compliance-evidence` - deterministic point-in-time posture evidence pack export. |
| Export | `/api/v1/export` - the streamed bulk data-exit route (see below). |
| Scheduled exports | `/api/v1/scheduled-exports` CRUD and its artifact sub-route. |
| Product surfaces | `/api/v1/report-surface` and `/api/v1/assessment-surface` - aggregated read surfaces behind the reports and assessments detail pages. |
| Sources | `/api/v1/sources` and its detail, onboarding, decision, history and observation sub-routes, and `/api/v1/source-entities` for named sources, with its single and bulk decision sub-routes. |
| TLS | `/api/v1/tls` - SMTP TLS reporting analytics. |
| MTA-STS & BIMI | `/api/v1/mta-sts/*` and hosted BIMI asset management routes. |
| Alerts | `/api/v1/alerts/rules`, `/channels` (delivery channels), `/history`, `/digests` and `/template-trigger`. |
| Roles & audit | `/api/v1/roles` and `/api/v1/audit` - Access role assignments and append-only audit log reads. |
| Rollout | `/api/v1/rollout` - enforcement rollout state. |
| Diagnostics | `/api/v1/diagnostics`. |

DMARC aggregate message counts in many overview, report, source, rollout, assessment, scheduled
export, SPF activity, authenticity and alerting reads are bounded at `9007199254740991`. A count at
that ceiling may represent a larger total; it is not an exact measurement above the ceiling. Some
pass rates use the underlying weights before bounding the displayed counts
(`src/data/message-counts.ts`).

TLS analytics limits each grouped section to 5000 rows. The response marks `truncated` when a section
is incomplete and `saturated` when a session total was capped at `9007199254740991`; domain-wide
totals remain independent of a truncated time series. TLS policy effectiveness marks `truncated` when
its policy history or report evidence exceeds 5000 rows and cannot evaluate readiness for promotion
from incomplete evidence. Truncated policy history can also make period attribution ambiguous
(`src/features/tls/analytics-repository.ts`, `src/features/tls/policy-effectiveness.ts`).

The incident list returns at most 200 entries and sets `truncated` when older entries are omitted.
The subdomain inventory marks each entry as `monitored`, including deactivated enrolled domains.
Managed-record responses include read-only `history` as well as the latest `records` comparison.

The Reports interface uses the collection route to state whether another archive-index page exists,
and loads the canonical detail together with receipt evidence when an operator chooses **Review
receipt evidence**. That view deliberately omits the archive object key, envelope sender and
provenance event ID. The former object-metadata route was removed: it answered a completed one-time
acceptance question and had no continuing operator decision.

Failure-report domain deletion is bodyless and limited to 16 reports per request. The interface
requires a separate confirmation, applies only the exact selected policy domain, and tells the
operator when another bounded request is required.

## Source decision words

A source decision is `uncategorized`, `authorized`, `forwarder` or `unauthorized` in every response. A
named source can also be `suspicious`. See [Sending sources](../operators/sources.md) for what each one
does.

**Upgrade note.** The address routes under `/api/v1/sources` return these words in `decision`,
`fromDecision`, `toDecision` and the onboarding `resolution`. So do `/api/v1/rollout` and the MCP source
detail. A client that compares a response with an older word stops matching, so change it to the new
word. Requests accept both.

| Older word | Word returned |
|---|---|
| `unreviewed` | `uncategorized` |
| `approved`, `authorise`, `authorised` | `authorized` |
| `third-party`, `mark-forwarder`, `marked-forwarder` | `forwarder` |
| `reject`, `rejected` | `unauthorized` |

`authorised`, `marked-forwarder` and `rejected` were response words only, so a request that sends one is
refused.

## Error vocabulary

Every response — success or failure — carries the envelope `{ apiVersion, status, data }` or
`{ apiVersion, status, error: { code, message } }` (`src/api/http.ts`). The error `code` values in
use:

| Code | HTTP status | Meaning |
|---|---|---|
| `authentication-required` | 401 | No Access assertion, or it was blank. |
| `access-denied` | 403 | Assertion failed verification, caller identity could not be derived for rate limiting, or the request origin was rejected. |
| `rate-limit-exceeded` | 429 | The caller's identity has exceeded its admission; `retry-after` names the wait in seconds. |
| `configuration-error` | 500 | Access configuration (team domain, audience, or the rate-limiter binding) is missing, unreadable, or fails validation. |
| `invalid-request` | 400, 413 or 409 | Request input failed validation, a JSON body exceeded its route's size limit, or a monitored DKIM selector conflicts with a report-observed selector or the registration limit. |
| `method-not-allowed` | 405 | Wrong HTTP method for a matched route; the response carries an `allow` header. |
| `route-not-found` | 404 | No route matched the path. |
| `resource-not-found` | 404 | The route matched but the identified resource does not exist for this tenant — the same status a foreign tenant's resource returns; see [Security boundaries](../architecture/security-boundaries.md). |
| `internal-error` | 500 | Unhandled failure downstream of validation. |

## Limit and cursor semantics

List endpoints that page (reports, assessments, sources, source observations, scheduled exports and
scheduled-export artifacts) accept a bounded `limit` query parameter — an integer from 1 to 100,
defaulting to 50 — and a real, opaque `cursor` parameter for the next page. A cursor is base64url
encoding of a small versioned struct: the resource it was issued for, the policy domain, the page
limit, and a `(timestamp, id)` position. The router rejects a cursor whose encoded resource, policy
domain, or limit disagrees with the request it is presented on, so a cursor cannot be replayed against
a different filter than the one it was issued under. A page response's `nextCursor` is `null` once the
final page has been reached.

## Rate limiting

The whole authenticated surface — not a per-endpoint setting — is rate limited per caller identity,
keyed from the verified JWT's `sub` or, for a service token, `common_name`. See
[Security boundaries](../architecture/security-boundaries.md) for the identity derivation and what
happens when the identity or the rate-limiter binding is missing.

## Data export

The mounted bulk data-exit route and its exact filtering and streaming semantics are documented in
[data-export.md](data-export.md).
