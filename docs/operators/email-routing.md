---
kind: explanation
reader: operator
---

# Email Routing and report ingest

Enabling Email Routing publishes MX records at the zone apex. Its catch-all is
zone-wide: matchers select exact addresses, not wildcard subdomains. As a
result, a catch-all that sends mail to the ingest Worker can receive messages
for the apex and for unrelated subdomains as well as the reporting domain.

The ingest Worker therefore checks the SMTP envelope recipient before it
creates an archive key, writes to R2, or enqueues work. A recipient is accepted
only when its canonical domain is `REPORTING_DOMAIN` or a subdomain of it.
Malformed recipients are out of scope.

`OUT_OF_SCOPE_MAIL_DISPOSITION` controls what happens to out-of-scope mail:

- `reject` returns a permanent SMTP rejection. This is the safe default when
  the variable is absent.
- `drop` returns without storing or enqueueing the message.
- `forward` forwards the message to `OUT_OF_SCOPE_MAIL_FORWARD_TO` and returns.
  The fallback must be a verified Email Routing destination. A missing fallback
  or a forwarding failure fails the handler; it never falls through to archive
  or queue processing.

All three dispositions emit a structured event with the same correlation-id
shape as accepted report ingest, so out-of-scope volume remains observable.

## Addresses intended for people

Create a specific Email Routing rule for every address that must reach a human.
Specific rules are evaluated before the catch-all, so they can deliver those
addresses normally while the catch-all continues to feed report ingest.

The routing exception complements the Worker recipient gate; it does not
replace it. Any address without a specific rule still reaches the zone-wide
catch-all, where the Worker must keep non-report mail out of the archive and
queue.
