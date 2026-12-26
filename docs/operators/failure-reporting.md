---
kind: explanation
reader: user
---

# DMARC failure reporting

Do not request DMARC failure reports by default. Use aggregate reporting with
`rua` for routine visibility, and add failure reporting only for a short,
targeted diagnostic investigation. Even when requested, expect few or no
failure reports: report generators may choose whether to honour the request,
and most mail receivers do not send them because of the privacy risk.

## Understand the data before enabling it

A failure report describes one message, not a statistical aggregate. Depending
on the report generator's redaction policy, it can contain message content,
trace headers, sender and recipient identities, confidential business
information, or a malicious attachment. Receiving it creates privacy,
access-control, retention, and incident-handling obligations.

This application minimizes parsed failure-report data before writing it to D1:
it discards the message body, subject, unnamed headers, and mailbox local-parts.
The original archived message can still contain all of that data. It therefore
uses the failure-report retention boundary for the entire archived message and
its derived rows: seven days by default, or the valid 1–365 day value configured
with `FAILURE_REPORT_RETENTION_DAYS`. Restrict access to the archive and keep the
retention period as short as the investigation permits.

The authenticated **Reports → Needs triage** view is restricted to administrators and can open only
the minimized fields that survived that parse-time privacy boundary. Operator and viewer roles
cannot access failure-report detail or purge endpoints. The view never reconstructs body, subject,
unnamed headers, or mailbox local-parts from the raw message. Per-report deletion is a complete
purge: it removes the report row, minimized detail, warnings, authenticity evidence, override
history, replay state, triage rows for the same archived object, and the raw archived object. Only a
content-free purge tombstone remains; other reports and archive objects are outside that operation's
blast radius.

The separate domain purge uses the same deletion consequence for at most 16 reports in one request.
It requires confirmation, never crosses the selected policy domain, and reports whether more remain;
repeat only when that returned boundary says another page exists.

Before publishing a request:

- Use a dedicated, access-controlled report destination isolated from ordinary
  mail.
- Confirm that receiving the data is allowed by the relevant privacy and data
  management policies.
- Plan a specific end date and remove the request when the investigation ends.
- Treat every received report as hostile input; it can carry spam, phishing, or
  malware content.
- If the destination is outside the policy domain, publish the required
  external-destination authorization before expecting reports.

## Configure `ruf` and `fo` together

`ruf` supplies the destination URI or URIs for message-specific reports. If
`ruf` is absent, receivers must not generate failure reports for the domain and
must ignore `fo`. Publishing `fo` by itself therefore does nothing.

When `ruf` is present and `fo` is omitted, `fo=0` is the default. Report
generators may still decline to send reports or apply their own rate limits.

| `fo` value | Requested trigger                                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`        | Generate a DMARC failure report only when all underlying authentication mechanisms fail to produce a DMARC-aligned pass. This is the default.               |
| `1`        | Generate a DMARC failure report when any underlying authentication mechanism fails to produce a DMARC-aligned pass. This can produce more reports than `0`. |
| `d`        | Generate a DKIM-specific failure report when a DKIM signature fails evaluation, regardless of alignment.                                                    |
| `s`        | Generate an SPF-specific failure report when SPF evaluation fails, regardless of alignment.                                                                 |

Multiple values are colon-separated and may appear in any order, for example
`fo=0:d:s`. Values `0` and `1` are mutually exclusive; do not publish both.
The `d` and `s` values request mechanism-specific reports, whose formats are
defined separately from the DMARC failure-report format.

## Accepted report addresses

TrustHeader accepts only mode-specific report addresses at SMTP ingest. Copying
bare mailbox names such as `aggregate@` or `failure@` causes mail receivers'
reports to be rejected before archival.

- **Central mode (`central`):** Use the domain's 48-character hexadecimal
  report token at your reporting domain (for example `reports.example`):
  `<48-hex-token>@reports.example`, or a `+`-prefixed subaddress ending with
  that token such as `aggregate+<48-hex-token>@reports.example` or
  `failure+<48-hex-token>@reports.example`. When `reports.example` is outside
  the policy domain's organisational domain, the reporting zone also needs the
  external-destination authorisation TXT record noted above.
- **Per-zone mode (`per-zone`):** Use only `dmarc@<monitored-domain>` or
  `reports@<monitored-domain>` (for example `dmarc@policy.example` or
  `reports@policy.example`), with Cloudflare Email Routing delivering that exact
  address to the ingest Worker. TrustHeader generates `dmarc@<monitored-domain>`
  for per-zone records; reuse `dmarc@<monitored-domain>` (or
  `reports@<monitored-domain>` if you also route it to the ingest Worker) when
  you want TrustHeader to receive `ruf` reports in per-zone mode.

!!! warning "Bare failure and aggregate addresses are rejected"
    SMTP ingest rejects bare `failure@` and `aggregate@` addresses in both
    modes, including `failure@reports.example`, `aggregate@reports.example`, and
    `failure@policy.example`. Central mode rejects any reporting-domain address
    missing the 48-hex token, and per-zone mode admits only the exact `dmarc`
    and `reports` local parts with no `+` subaddressing (such as
    `reports+failure@policy.example`).

## Recommended configurations

For normal operation, omit both `ruf` and `fo`:

Central mode:

```text
v=DMARC1; p=reject; rua=mailto:<48-hex-token>@reports.example
```

Per-zone mode:

```text
v=DMARC1; p=reject; rua=mailto:dmarc@policy.example
```

For a temporary investigation where a per-message report is necessary, start
with the narrower default trigger and an accepted TrustHeader destination (or a
separate external mailbox outside TrustHeader if you do not want those reports
ingested here):

Central mode (reusing the domain's 48-hex token):

```text
v=DMARC1; p=reject; rua=mailto:<48-hex-token>@reports.example; ruf=mailto:failure+<48-hex-token>@reports.example; fo=0
```

Per-zone mode (using the routed `dmarc@` address, or `reports@policy.example` when
routed to the ingest Worker):

```text
v=DMARC1; p=reject; rua=mailto:dmarc@policy.example; ruf=mailto:dmarc@policy.example; fo=0
```

Use `fo=1`, `d`, or `s` only when the investigation specifically needs the
additional trigger. Record the start and planned removal time before publishing
the change. At the end of the investigation, remove both `ruf` and `fo`; keeping
`fo` alone is harmless but misleading.

The assessment does not penalise a domain for omitting failure reporting. A
strong policy with aggregate reporting can pass without either `ruf` or `fo`.

## Standards references

- [RFC 9989 section 4.7](https://www.rfc-editor.org/rfc/rfc9989.html#section-4.7)
  defines the current `ruf` and `fo` tags and all four trigger values.
- [RFC 9989 section 10.2](https://www.rfc-editor.org/rfc/rfc9989.html#section-10.2)
  explains the data-management risk and why most receivers decline to send
  failure reports.
- [RFC 9991 section 2](https://www.rfc-editor.org/rfc/rfc9991.html#section-2)
  defines DMARC failure-report generation and delivery behavior.
- [RFC 9991 section 7](https://www.rfc-editor.org/rfc/rfc9991.html#section-7)
  recommends aggregate reports for routine visibility and details the privacy
  and security risks of per-message reports.
