---
kind: explanation
reader: operator
---

# Security boundaries

This is the first page a security reviewer should read. It covers where the dashboard is and is not
reachable, how a request is authenticated, how a tenant is isolated at the database layer, and how
the authenticated API is rate limited.

## The nine-Worker separation

TrustHeader separates anonymous mail infrastructure, private control-plane Workers and the
authenticated dashboard across nine separate deployable Workers (`wrangler.jsonc`). The `public`
Worker serves hosted MTA-STS policies, hosted BIMI assets, the anonymous `POST /v1/tls` SMTP TLS
report endpoint and signed chat callbacks (`CHAT_PRODUCT` RPC to `app`). The `ingest` Worker
receives mail through Email Routing, not HTTP. The dashboard and `/api/v1` live on `app`, gated by
Cloudflare Access and in-code JWT verification. `mcp` serves read-only `/mcp` over bearer-token
authentication on its dedicated `workers.dev` hostname. `report_auth_dns`, `smtp_probe` and
`relay_control` have no public HTTP surface and are reachable only over private service bindings;
`relay` handles isolated outbound relay traffic on its own custom domain with no D1 or Secrets
Store bindings.

These are separate deployables so that mixing an anonymous route into the authenticated Worker, or a
dashboard route into the anonymous one, is impossible rather than merely discouraged.

!!! danger "Standing rule"
    No route on the dashboard hostname may be served by the `public` Worker, and no public path may
    be served by the `app` Worker, however convenient it looks. The public and authenticated Workers
    never converge. `public` reaches `app` only through the typed `CHAT_PRODUCT` RPC entrypoint for
    signed chat callbacks, never for dashboard or session traffic.

## Why Access alone is not sufficient, and never was

A Cloudflare Worker is simultaneously reachable at its `workers.dev` subdomain, its preview URLs, its
routes, and its custom domains. A hostname-scoped Access policy only covers the hostnames it is
attached to — it enforces nothing on the others. That means an Access application bound to the
dashboard's custom domain does not, by itself, stop a request that arrives at the Worker's
`workers.dev` address.

Two layers close this:

- `wrangler.jsonc` disables preview URLs and disables `workers.dev` for every Worker except `mcp`.
  The app has neither alternate address, so it does not rely on Access to cover them.
- In-code JWT verification in the `app` Worker is mandatory regardless of how Access is configured.
  Even with `workers_dev` and preview URLs disabled, the in-code check is what actually decides
  whether a request is admitted; Access is deployment configuration sitting in front of it, not the
  enforcement point itself.

### The `workers.dev` exception: MCP

The read-only `mcp` Worker serves `/mcp` on its dedicated `workers.dev` hostname, not on the
app or public Worker hostname. It checks `Authorization: Bearer <token>` in code before routing,
using the MCP deployment's secret rather than a Cloudflare Access JWT. Missing or incorrect tokens
are rejected, and missing or unreadable token configuration fails closed. Preview URLs remain
disabled. See [Read-only MCP access](../operators/mcp.md) for client setup and secret handling.

## The verification itself

For a request under `/api/v1`, `app`'s request handler resolves the Access environment and calls the
JWT verifier *before* any dependency wiring or routing happens — before a single repository, D1
binding or coordinator is constructed (`src/workers/app.ts:144-160`). A verification failure at this
point returns immediately; nothing downstream of it runs. Every concrete handler in `src/api/`
(`domains.ts`, `alerts.ts`, `overview.ts`, `export.ts`, and the rest) independently repeats the same
verification against the same resolved Access environment before it touches its own dependencies
(for example `src/api/domains.ts:74`, `src/api/export.ts:78`). Precisely: this is not a single
exclusive gate — it is a first gate ahead of dispatch, and a second, independent check inside every
handler. The outer gate is what determines rate-limit admission and produces the config/auth failure
response for the request as a whole; the inner, per-handler check means no handler is ever reachable
by a code path that skips authentication, including a handler invoked directly rather than through
the router.

The gate is implemented in `src/security/access.ts` using the `jose` library
(`createRemoteJWKSet`, `jwtVerify`). It verifies:

- The token arrives in the `Cf-Access-Jwt-Assertion` header (constant `accessJwtHeader`,
  `src/security/access.ts:9`).
- The signing algorithm is constrained to `RS256` — no algorithm-confusion path exists.
- `aud`, `iss` and `exp` are required claims. `nbf` is validated when present but not required: a
  service-token JWT carries `type`, `aud`, `exp`, `iss`, `common_name`, `iat` and an empty `sub`, with
  no `nbf` at all, so requiring it would reject every non-identity caller.
- The verifier resolves the key by `kid` through a JWKS endpoint derived from the team domain:
  `<team-domain>/cdn-cgi/access/certs`. The resolver is cached per JWKS URL; the cache holds only
  immutable public key material, never request, user, token, response or tenant state.

The team domain and audience are resolved through `resolveStoreFirstSecret`
(`src/security/access.ts:85-114`): a Secrets Store binding is tried first
(`ACCESS_TEAM_DOMAIN_STORE`, `ACCESS_POLICY_AUD_STORE`), falling back to a plain environment binding
(`ACCESS_TEAM_DOMAIN`, `ACCESS_POLICY_AUD`) only when no store binding exists. Both paths are
validated before use — the team domain must be an HTTPS URL with no userinfo, query or fragment,
ending in `.cloudflareaccess.com`; the audience must match a 32–128 character token shape and must
not be all zeroes or a placeholder value (`example.invalid`, `replace`, `placeholder`, or an
angle-bracketed template). A value that fails validation raises the same configuration error whether
it came from the store or the direct binding.

Self-hosted deployments may alternatively configure a generic OIDC provider via `OIDC_ISSUER`,
`OIDC_AUDIENCE`, `OIDC_JWKS_URI`, and an optional `OIDC_JWT_HEADER` (defaulting to
`Authorization: Bearer <token>`, or a custom proxy JWT header name). Generic OIDC mode enforces the
same in-code verification gate with asymmetric signing algorithms only (`RS*`, `PS*`, `ES*`,
`EdDSA`), a mandatory `kid` header, and required `aud`, `iss` and `exp` claims. Whenever an OIDC
JWT carries a non-empty `email` claim, it must also carry strict boolean `email_verified: true`
(failing closed with HTTP 403 `access-denied` otherwise) so unverified self-registered accounts
cannot inherit email-based administrator or stored role assignments; tokens without an `email`
claim still authenticate via their immutable `sub` claim where role resolution is not required.
Configuring both Cloudflare Access and generic OIDC variables, omitting required settings, or
supplying invalid or non-HTTPS URLs fails closed with `AccessConfigurationError` (HTTP 500
`configuration-error`).

### Failure mapping

Three distinct outcomes exist, mapped to three different responses:

| Condition | Exception | HTTP status |
|---|---|---|
| Team domain or audience missing, unreadable, or fails validation | `AccessConfigurationError` | 500, `configuration-error` |
| No `Cf-Access-Jwt-Assertion` header, or it is blank | `AccessTokenMissingError` | 401, `authentication-required` |
| Header present but the token fails verification (bad signature, wrong audience, wrong issuer, expired, algorithm mismatch) | any other error | 403, `access-denied` |

Distinguishing these is safe to expose: none of the three responses reveals anything about the
request's tenant, its data, or which resource was targeted. A configuration failure tells an operator
their deployment is misconfigured; a missing-token response tells a caller it forgot the header; an
invalid-token response tells a caller its assertion did not verify. None of that is information a mail
sender or an unauthenticated caller could not already infer from making the request.

## Tenancy

A tenant is resolved once, from `DEFAULT_TENANT_ID` via `resolveDefaultTenantId`
(`src/data/tenant.ts:26-32`), and threaded through the request as an opaque string. There is no
per-request tenant selection from client input on the authenticated surface: the request cannot
choose a tenant that is not the one the deployment is configured with.

`src/data/tenant.ts` is the single guarded entry point through which tenant-scoped SQL in that module
must pass: `prepareTenantScoped` (`src/data/tenant.ts:64-72`). It calls `assertTenantScopedSql`
(`src/data/tenant.ts:34-43`) before every prepared statement, and that function is a structural guard,
not a per-row access check — it rejects a statement unless the SQL text itself either declares
`tenant_id` as an `INSERT` column or carries a `WHERE ... tenant_id = ?` predicate. It cannot verify
that the bound value is correct, only that the statement is shaped to require one. Every reader in
`createTenantDataAccess` (`findMonitoredDomain`, `listReportsForPolicyDomain`, `findReport`,
`listSources`) binds the tenant ID as the first parameter ahead of any caller-supplied value.

### Isolation proof

The test tree carries an applied, end-to-end tenant-isolation proof rather than only a unit test of
the guard function: `test/security/wave20-tenant-isolation/applied-route-matrix.test.mjs` seeds two
tenants, executes every one of the 53 frozen `/api/v1` routes against both, and asserts that a lookup
by a foreign-but-real identifier (an ID or domain that belongs to the other tenant) and a lookup by an
identifier that does not exist at all return the *same* HTTP status and disclose no more of the
foreign tenant's data than the absent-identifier case does. That equivalence is deliberate: if a
foreign-tenant lookup returned a different status or a different error body than an absent one, the
difference itself would be an existence oracle, letting a caller enumerate another tenant's resources
without ever seeing their contents. `test/security/wave17-tenant-isolation/route-inventory.test.mjs`
proves the inventory covers all 53 routes exactly once and separately pins the handful of routes
(creates and one delivery-triggering action) where a foreign-lookup probe cannot be constructed
safely, together with the documented reason for each.

## Rate limiting

The authenticated surface is rate limited per caller identity, not per IP or globally.
`enforceAuthenticatedApiRateLimit` (`src/api/rate-limit.ts:8-30`) derives the identity key from the
already-verified JWT payload: the `sub` claim if present (`access:subject:<sub>`), otherwise the
`common_name` claim carried by a service-token assertion (`access:service:<common_name>`). If neither
claim yields a usable identity, the request is rejected with 403 `access-denied` before a rate-limit
admission is even attempted — there is no path that rate-limits an unidentified caller.

If the rate limiter binding itself (`AUTHENTICATED_API_RATE_LIMITER`) is missing, the request is
rejected with 500 `configuration-error` rather than silently admitted. A rejected admission returns
429 `rate-limit-exceeded` with a `retry-after` header carrying the admission's advised wait, in
seconds.

## The unreachable Workers

Three Workers have no external HTTP surface and are reachable only over private service bindings:

- `report_auth_dns` publishes external report-authorisation and dynamic hosted-SPF DNS records and
  holds the reporting-zone API token and zone ID. Its `fetch` handler returns 404 to every HTTP
  request (`src/workers/report-authorization-dns.ts`), with no route, `workers.dev` address or
  preview URL. Only `app` can invoke its RPC methods through `REPORT_AUTH_DNS`, with `tenantId`
  fixed at bind time in static `props`.
- `smtp_probe` runs the singleton Cloudflare Container (`SmtpProbeContainer`) for live port-25
  STARTTLS, certificate and DANE checks. It has no routes, no `workers.dev` address and no preview
  URL, and is reachable only through `processor`'s signed `SMTP_PROBE` service binding.
- `relay_control` owns D1 admission and state for outbound relay traffic. It has no routes, no
  `workers.dev` address and no `EMAIL` binding, and is reachable only through `relay`'s
  `RELAY_CONTROL` service binding.
