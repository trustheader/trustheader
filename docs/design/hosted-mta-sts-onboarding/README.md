# Hosted MTA-STS onboarding projection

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

Readiness requires all three exact CNAME targets to be independently observed,
hostname ownership validation to be active, and the literal-host certificate to
be active. The UI keeps those two provider states distinct: ownership may be
active while certificate issuance is still pending.
