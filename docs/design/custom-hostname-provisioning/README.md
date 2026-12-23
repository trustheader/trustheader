---
kind: design
reader: contributor
design_status: proposed
---

# Custom hostname provisioning for hosted MTA-STS

This page records a design. For how it works today, see
[Self-hosting: add a monitored domain](../../operators/self-hosting.md#9-add-a-monitored-domain-and-publish-dmarc-records).

## Scope and prerequisite

This is the lifecycle design for a hosted MTA-STS endpoint on a customer-owned
domain. It uses Cloudflare for SaaS Custom Hostnames, not Workers Custom
Domains: the latter requires control of the hostname's zone and therefore does
not satisfy this use case.

Provisioning is blocked on **MSS-0095** having live evidence that Cloudflare
for SaaS is enabled for the serving zone, a fallback origin is configured, and
the public Worker catch-all route reaches it. This document does not authorize
creating a hostname, changing DNS, configuring a route, or calling the API.

The examples below use fictional values only. `customer.example` is a customer
domain and `saas-target.example.net` is an illustrative provider target.

## Non-negotiable endpoint invariant

For a customer domain `customer.example`, the only delegated policy endpoint
is:

```
https://mta-sts.customer.example/.well-known/mta-sts.txt
```

RFC 8461 section 8.2 requires the TLS certificate presented there to be valid
for the literal hostname `mta-sts.customer.example`. A provider hostname, a
different customer hostname, or a wildcard that does not cover that literal is
not an acceptable substitute. Derive the requested Custom Hostname exactly as
`mta-sts.<customer-domain>` and retain that value as an immutable part of the
provisioning intent.

## Idempotent lifecycle

Each lifecycle operation is serialized by a per-hostname lease. Concurrent
requests for the same literal hostname join the current operation or receive
its recorded state; they must not issue independent creates or deletes.

### Provision and status

1. Validate and canonicalize the customer domain according to the product's
   domain-input policy. Derive the literal hostname once and keep the original
   requested hostname in the operation record.
2. Query Custom Hostnames filtered by that exact literal hostname.
3. If no record exists, create exactly one Custom Hostname with the requested
   hostname and the intended TLS/DCV settings. Persist the returned opaque
   provider ID, returned hostname, ownership-validation data, SSL state, and
   timestamps in protected operational storage. Do not place tokens or
   validation records in source control.
4. If exactly one record exists, fetch its current details by its opaque ID;
   never create another record merely because an earlier request timed out.
5. If more than one record exists, or a returned hostname differs from the
   requested literal, enter `conflict` and require attended remediation. Do
   not choose a record or mutate either one automatically.
6. Publish the returned ownership-validation instruction to the customer in a
   form that preserves the exact record/value or target supplied by the
   provider. Do not manufacture a generic DNS instruction.
7. On every status refresh, record both ownership `result.status` and
   certificate `result.ssl.status`. A hostname is **ready only when both are
   `active`**, and the intended customer DNS target has independent read-back
   evidence. Any other state is not ready and must not activate hosted MTA-STS
   policy service.

The provider may report ownership as active while certificate issuance remains
pending. That is a useful intermediate state, not a working MTA-STS endpoint.

### Deprovision

1. Record a `retiring` intent and prevent new hosted-policy activation for the
   hostname.
2. Resolve the exact persisted opaque provider ID and fetch it once to confirm
   that its returned hostname equals the intended literal hostname.
3. Delete by that exact ID once. Never delete a broad hostname-search result.
4. Poll the exact ID until the provider reports deletion/not-found (or the
   stored status is `deleted`), then retain the operation, audit timestamps,
   and non-secret outcome evidence for the retention period.

Deletion also removes the associated provider certificate. A delete that times
out is reconciled by checking the exact ID before any further delete request.

## State and failure mapping

| Observed state                                                | Customer or operator action                                                                         | Automatic behaviour                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Ownership pending                                             | Show the returned validation instruction exactly; ask the customer to publish or correct it.        | Continue bounded status observation; never declare ready.           |
| Ownership active; SSL not active                              | Explain that certificate/DCV issuance remains incomplete for the literal MTA-STS hostname.          | Observe status; do not serve or advertise readiness.                |
| `verification_errors` indicates a CNAME-to-zone problem       | Correct the exact CNAME/provider target or validation record required by the response.              | Surface the provider detail; do not substitute another target.      |
| `blocked`                                                     | Treat as an abuse/support or provider-policy escalation.                                            | Stop automated retries pending attended resolution.                 |
| `moved`                                                       | Restore the intended DNS target, then explicitly refresh validation with the original TLS settings. | Do not recreate blindly.                                            |
| `deleted` or exact ID not found while desired state is active | Reconcile intent, audit history, and customer DNS with an operator.                                 | Recreate only after attended reconciliation confirms it is desired. |
| Duplicate/mismatched result                                   | Treat as an ownership or data-integrity conflict.                                                   | Freeze automatic mutation and require operator selection.           |
| API `429`                                                     | Respect `retry-after` and report rate limiting.                                                     | Pause the hostname lease until that deadline.                       |
| Network error or provider `5xx`                               | Report a transient control-plane failure separately from DNS/DCV failure.                           | Use bounded exponential backoff with jitter.                        |

Provider status names are preserved in the stored evidence. UI text may make
them understandable, but it must retain the original provider error detail so
the customer or operator can act on it.

## Observation, retry, and rate limits

Provider-side domain validation is already retried on its own schedule: 75
attempts over seven days, beginning at 60 seconds, with the first ten attempts
growing by 1.05 and later attempts by 1.15, capped at four hours. The service
must observe that process rather than creating a rapid competing poll loop.

- Make an initial status read after a successful create or explicit validation
  refresh. Thereafter use a scheduled, coalesced poll cadence that backs off
  toward four hours; do not poll more frequently just because a user refreshes
  a screen.
- The provider's validation schedule is not an API-retry schedule. Retry
  transport failures and `5xx` responses with a bounded exponential delay and
  full jitter, retaining the operation's retry count and next-attempt time.
- For `429`, `retry-after` is authoritative. Respect it before any local
  backoff, and use `Ratelimit` and `Ratelimit-Policy` response headers to
  reduce future concurrency. The documented client API allowance is 1,200
  requests per five minutes per user/account token; a 429 blocks calls for
  five minutes.
- Use one queue/lease key per literal hostname and a global concurrency limit
  for the credential. Coalesce status reads across callers.
- Do not keep automated provisioning retries alive past the provider's
  seven-day validation window or after a terminal/manual state. Surface a
  precise remediation state instead.

## Evidence boundary for this design lane

### Proven

- RFC 8461 section 8.2 requires a certificate valid for the literal delegated
  `mta-sts.<customer-domain>` endpoint.
- Current Cloudflare Custom Hostname documentation defines readiness as both
  `result.status` and `result.ssl.status` being `active`, supports fetching
  hostname details, and deletes the associated certificate on deprovision.
- The current provider validation cadence and API rate-limit response guidance
  above were checked against primary documentation.

### Unproven

- MSS-0095's live Cloudflare for SaaS, fallback-origin, and catch-all-route
  prerequisite.
- Account quota, credential scopes, and any production Custom Hostname API
  call.
- Creation, deletion, ownership validation, DCV, customer DNS read-back, and
  a certificate for any real customer hostname.
- An end-to-end fetch of a hosted MTA-STS policy through the exact literal
  customer hostname.

## Primary references

- [RFC 8461 section 8.2](https://www.rfc-editor.org/rfc/rfc8461.html#section-8.2)
- [Cloudflare: common Custom Hostname API calls](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/common-api-calls/)
- [Cloudflare: hostname validation statuses](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/validation-status/)
- [Cloudflare: validation backoff schedule](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/backoff-schedule/)
- [Cloudflare API rate limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)
