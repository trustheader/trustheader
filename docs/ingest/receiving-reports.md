---
kind: explanation
reader: integrator
---

# Receiving reports

How a report physically arrives at TrustHeader. There are two anonymous entry points: mail to the
reporting domain (DMARC aggregate reports, DMARC failure reports, and any report sent as an email
attachment), and an HTTPS endpoint for SMTP TLS reports. Both admit or reject before doing
any parsing work; neither authenticates the sender. This page covers admission and format detection.
For what happens to the accepted bytes, see [Hostile input handling](hostile-input.md) and
[Report parsers](parsers.md).

## Mail

Mail for the reporting domain is delivered by email routing infrastructure to the `ingest` Worker's
`email()` handler (`src/workers/ingest.ts`). The handler runs entirely before anything is queued:

1. **Recipient scoping.** `isRecipientWithinReportingDomain` (`src/ingest/addressing.ts:41`) checks
   the envelope recipient's domain against the `REPORTING_DOMAIN` configuration key, matching the
   domain itself or any subdomain. A malformed recipient or a malformed `REPORTING_DOMAIN` fails
   closed — <span class="status-implemented">Implemented</span>.
2. **Out-of-scope disposition.** Mail addressed within the reporting domain's parent hosting but
   outside the matched recipient rule is not rejected outright — the `email()` handler only checks
   whether the recipient is within `REPORTING_DOMAIN` at all; any envelope recipient outside that
   domain reaches the out-of-scope branch. The `OUT_OF_SCOPE_MAIL_DISPOSITION` configuration key
   selects the disposition (`src/workers/ingest.ts:291`):

   | Value | Behaviour |
   |---|---|
   | `reject` (default) | Calls `setReject()` with a reason; the mail is bounced at the runtime boundary. |
   | `drop` | Silently discarded — no reject, no forward. |
   | `forward` | Forwarded to `OUT_OF_SCOPE_MAIL_FORWARD_TO`. |

   An unrecognised value throws. `forward` requires `OUT_OF_SCOPE_MAIL_FORWARD_TO` to be a valid
   envelope address; if it is missing or invalid, or the runtime does not expose a `forward()`
   function, the handler throws rather than silently dropping mail.

   **`OUT_OF_SCOPE_MAIL_FORWARD_TO` is a deployment secret, not a plain variable**, because it is a
   real mailbox address the operator controls — the same class of value the project's naming rules
   treat as data worth protecting, not a comparison target. The Worker resolves
   `OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE` only on the forwarding path and uses the direct Worker secret
   only when the Store binding is absent. An unreadable or blank configured Store value fails closed
   without forwarding. Plain `vars` in `wrangler.jsonc` are visible to anyone who can read the
   deployment config; a forwarding destination for out-of-scope mail does not belong there.

3. **Recipient admission budget.** Mail that *is* within scope is rate-limited before any archive
   write. See [Rate admission](#rate-admission) below.
4. **Archive and enqueue.** Once admitted, the raw message is streamed to the archive bucket
   (ownership and layout: [Storage architecture](../architecture/storage.md)) and an `IngestMessage`
   is placed on the ingest queue with `reportTypeHint: "unknown"` — the mail handler never classifies
   a report before queuing; classification happens during decode in the `processor` Worker.

Every mail decision path is logged with a correlation ID derived from the planned archive
key, whether or not the message is ultimately archived.

## HTTPS

The `public` Worker exposes `POST /v1/tls` (`TLSRPT_HTTPS_PATH`, `src/ingest/tlsrpt-http.ts:11`) for
anonymous SMTP TLS report submission - third-party mail infrastructure posts a report body directly,
with no mail transport involved. <span class="status-implemented">Implemented</span>.

Monitored domains can advertise `_smtp._tls.<domain>` (`v=TLSRPTv1; rua=...`) using either
`https://<public-host>/v1/tls` to deliver over HTTPS here or `mailto:<report-address>` to deliver
TLS-RPT attachments through the Mail entry point above.

Admission, in order:

- Wrong path → `404`. Wrong method → `405` with an `Allow: POST` header. Any query string → `400`.
- `DEFAULT_TENANT_ID` must resolve to a non-empty tenant, or the endpoint returns `503`.
- Rate admission (below) runs before the body is read; a rejected sender gets `429` with
  `Retry-After: 60`.
- `Content-Type` must be exactly `application/tlsrpt+json` or `application/tlsrpt+gzip` (parameters
  after `;` are ignored for this match); anything else is `415`.
- `Content-Length` is required (`411` if absent) and must be a well-formed positive integer no
  larger than `MAX_RAW_REPORT_BYTES` (`413` if it is, `400` if it does not parse or is zero).
- The request body is streamed into the archive with a `TransformStream` that aborts the write the
  moment observed bytes exceed `MAX_RAW_REPORT_BYTES`, even if `Content-Length` under-reported the
  true size (`413`).
- A successful admission returns `201` with no body; every response carries
  `Cache-Control: no-store`.

Unlike mail, the archived object is written directly under its declared extension
(`.json` or `.gz`) rather than as a MIME message, and the queue message carries
`reportTypeHint: "tlsrpt"`.

## Rate admission

Both entry points admit through a Cloudflare rate limiter binding before doing archive or queue work; a
rejected sender never causes an archive write.

| Entry point | Binding | Key | On rejection |
|---|---|---|---|
| Mail (SMTP) | `INGEST_RATE_LIMITER` | Hashed recipient and recipient/sender-domain keys; see [admission limits](../operations/limits.md#admission-and-api-rate-limits) | `setReject("recipient admission budget exceeded")` |
| HTTPS (`/v1/tls`) | `TLSRPT_RATE_LIMITER` | `<tenantId>:<cf-connecting-ip>` | `429` with `Retry-After: 60`; a request with no client address is never admitted |

Mail must pass both the sender-domain sub-budget and the shared recipient budget. Other sender
domains can still be rejected when their shared recipient budget is exhausted.

## Format detection

Format is detected from **content**, never from a filename or a declared MIME type
(`src/ingest/decode/magic.ts`). Filenames and `Content-Type` headers are retained only as
diagnostics attached alongside the detected format, for triage and telemetry — they never select a
parser.

Detection reads a small prefix of the bytes and matches magic signatures:

| Signature (bytes) | Format |
|---|---|
| `1F 8B` at offset 0 | gzip |
| `50 4B 03 04` at offset 0 | zip |
| `3C 3F 78 6D` (`<?xm`) after leading whitespace/BOM | xml |
| `3C 66 65` (`<fe`) after leading whitespace/BOM | xml |
| `7B` (`{`) after leading whitespace/BOM | json |
| anything else | unknown |

A leading UTF-8 byte-order mark (`EF BB BF`) and leading tab, newline, carriage return, or space are
skipped before the XML/JSON checks — a `feedback` root or a JSON body may be preceded by either.
**This skip does not apply to the gzip and zip checks**, which match only at byte offset 0; a
compressed payload with leading whitespace or a BOM is not recognised as gzip or zip.

**Being classified as `xml` or `json` by the magic-byte check is not the same as being accepted as a
report.** `disambiguateReport` (`src/ingest/decode/disambiguate.ts`) additionally requires an XML
document to parse as a well-formed `feedback` root with `report_metadata` and `policy_published`
children (namespace either absent or the current DMARC namespace) before it is classified
`dmarc-aggregate`, and a JSON document to validate against the full TLS-RPT report shape — organization
name, contact info, report ID, a valid date range, and at least one policy with a valid summary —
before it is classified `tlsrpt`. Anything that matches the magic bytes but fails that structural
check is classified `unknown` and triaged, not parsed further.

ARF failure reports are recognised differently: either by validated MIME structure (a
`multipart/report; report-type=feedback-report` envelope carrying a `message/feedback-report` part)
or, for a bare payload with no such envelope, by the presence of `Feedback-Type:`, `Reporting-MTA:`,
and `Original-Mail-From:` header-style lines in the text.

### The one extension-based exception

Reports submitted over HTTPS are archived directly under a `.json` or `.gz` extension
rather than wrapped in a MIME message. When the `processor` Worker later reads an archived object
back, it checks whether the archive key's extension matches `.gz`, `.zip`, `.xml`, or `.json`
(`isDirectArchiveKey`, `src/storage/report-processor.ts:686`) to decide whether to run the object
straight through payload unwrapping or through full MIME parsing first. This is the one place an
extension participates in report handling — it selects between two *decode entry points* for an
object the ingest boundary already classified by content, not between report types. The content
inside is still detected and validated by magic bytes and structural checks exactly as above.
