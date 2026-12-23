---
kind: design
reader: contributor
design_status: built
---

# Hosted MTA-STS onboarding projection

This page records a design. For how it works today, see
[Enforce or roll back an MTA-STS policy](../../operators/mta-sts-enforcement.md).

This design produces three customer-owned CNAME obligations for a monitored
domain: `_mta-sts`, `mta-sts`, and `_acme-challenge.mta-sts`. The records
delegate only MTA-STS discovery, policy hosting, and certificate-validation
renewal for the literal `mta-sts.<customer-domain>` hostname. They do not grant
the hosted service control of the rest of the customer's DNS zone.

The projection is intentionally read-only. It takes a DNS resolver and reports
the exact CNAME names whose observed target is absent or different; an
unresolved lookup remains unknown rather than being called missing. It does not
publish DNS, create a custom hostname, request a certificate, or claim that a
live hostname is ready.

For the operator workflow after onboarding, including first enforcement and
rollback, see [MTA-STS enforcement](../../operators/mta-sts-enforcement.md).

Readiness requires all three exact CNAME targets to be independently observed,
hostname ownership validation to be active, and the literal-host certificate to
be active. The UI keeps those two provider states distinct: ownership may be
active while certificate issuance is still pending.

## Anonymous edge reachability

Before advertising a newly hosted policy hostname, add a zone-level custom rule
in the `http_request_firewall_custom` phase with the `skip` action, logging
enabled, and products `bic`, `hot`, `securityLevel`, `uaBlock`, and
`zoneLockdown`. Scope it to the public mail-infrastructure surface:

```text
(starts_with(http.host, "mta-sts.")) or (http.request.uri.path eq "/.well-known/mta-sts.txt") or (http.request.uri.path eq "/v1/tls")
```

Browser Integrity Check is enabled by default and can reject ordinary runtime
client signatures before the request reaches the public Worker. A valid
certificate and a configured Worker route therefore do not prove that the
surface is reachable. Run `just mta-sts-reachability <hostname>` and require
every signature to reach a Worker response on both the policy path and the
TLS-report path before publishing discovery or reporting DNS.

After the fact, these edge actions are visible in the zone's Security Events
surface, including the `firewallEventsAdaptive` GraphQL dataset. The dashboard
uses sampled event logs and plan-bounded retention, so absence there is not
proof that no edge rejection occurred. Requests matching the skip rule appear
only while that rule's logging remains enabled.

Primary operational references: [Browser Integrity Check](https://developers.cloudflare.com/waf/tools/browser-integrity-check/),
[skip products and logging](https://developers.cloudflare.com/waf/custom-rules/skip/options/),
and [Security Events](https://developers.cloudflare.com/waf/analytics/security-events/).
