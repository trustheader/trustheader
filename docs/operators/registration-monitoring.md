---
kind: explanation
reader: user
---

# Registration monitoring

The registration portfolio reads active monitored domains from their
authoritative RDAP service. It resolves that service through the IANA DNS RDAP
bootstrap registry; it does not use a redirector or query WHOIS.

Each observation can show expiry, actionable transfer/update/delete lock codes,
nameservers, the registrant's opaque RDAP handle when supplied, and whether the
registry reports a DS record at the parent delegation. Registry data is
best-effort: an unavailable response is not evidence that registration state is
healthy or unchanged.

The registration alert rule is created disabled. Before enabling it, set a
delivery channel and choose the expiry-warning window. The portfolio's "No
observed mail volume" label means no stored DMARC aggregate row contributes
message count for that monitored domain; it does not establish that the domain
has never sent mail.
