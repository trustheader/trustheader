---
kind: design
reader: contributor
design_status: built
---

# Provider DNS onboarding

This page records a design. For how it works today, see
[Self-hosting: add a monitored domain](../../operators/self-hosting.md#9-add-a-monitored-domain-and-publish-dmarc-records).

Provider DNS publication is an optional convenience for a self-hosted or
single-tenant deployment where the operator also controls the customer zones.
The raw DNS records remain the primary onboarding flow; when no provider client
is configured, the application displays those records without attempting a
provider or resolver call.

## Credential boundary

The provider token is a secret supplied through the deployment's secret
mechanism. It is never committed, returned by an API, written to logs, or passed
through the provider-neutral publication contract. Configure the token with DNS
record-write access for only the named customer zones it must manage. An
account-wide DNS token is out of scope: broadening a credential to make this
optional flow work is a defect, not a fallback.

## Publication contract

The caller injects a provider client and an independent DNS read-back resolver.
The client lists the token-visible zones and the module chooses the most
specific label-suffix match for the monitored domain. A missing match returns
`zone-not-in-scope`; it does not attempt a write.

Only customer-owned TXT records beneath the monitored domain are considered.
For each supplied record, an existing record with the exact owner name, type,
and value is left unchanged. Unrelated TXT values do not prevent creation.
If the provider already lists a different DMARC policy at that name, publication
stays `unconfirmed`. Merge the reporting address into the existing policy rather
than adding a second record. Receivers discard multiple policies at one name.

Provider success is not confirmation. Every supplied record must subsequently
be observed with its exact value through the independent resolver, and a DMARC
policy must have no conflicting policy at the same name. An absent,
unresolved, mismatching, unavailable, or omitted resolver result is
`unconfirmed`, never `confirmed`.
