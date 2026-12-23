---
kind: explanation
reader: operator
---

# Data flow

This page follows a single report end to end, once for a report arriving as email and once for an
SMTP TLS report arriving over HTTPS. Both paths converge on the same archive-first design: the raw
payload is written to the immutable store before anything attempts to understand it, and everything
downstream of that write can fail, retry or be replayed without losing the original evidence.

## Ordering is the design, not an implementation detail

Three ordering guarantees hold across both paths:

1. **Archive before parse.** The producing Worker (`ingest` or `public`) never parses the payload it
   receives. It streams the raw bytes into R2, and only after that write succeeds does it enqueue a
   pointer to what it just wrote.
2. **Recipient resolution happens on the consumer side, not at admission.** The `ingest` Worker
   parses only enough of the envelope recipient to check it is inside the reporting domain
   (`src/ingest/addressing.ts`); which tenant that recipient actually belongs to is resolved later,
   inside the `processor` Worker's queue consumer, against the `ingest_address` directory.
3. **Enrichment happens after storage and cannot block it.** Source enrichment (reverse DNS,
   forward-confirmed reverse DNS, ASN lookup) runs only after a report's rows and rollups are
   written, and a failure in an individual enrichment lookup is logged and skipped rather than
   failing the message (`src/storage/report-processor.ts:594-614`).

## Path 1: a DMARC report arriving as email

```mermaid
sequenceDiagram
    participant Mail as Third-party mail server
    participant Ingest as ingest Worker (email())
    participant R2 as R2 ARCHIVE
    participant Queue as INGEST_QUEUE
    participant Proc as processor Worker (queue())
    participant D1 as D1 DB
    participant AE as Analytics Engine

    Mail->>Ingest: SMTP DATA
    Ingest->>Ingest: check recipient is in-domain (ingest/addressing.ts)
    Ingest->>Ingest: SMTP admission budget check (ingest/smtp-admission.ts)
    Ingest->>R2: stream raw bytes to staging key, then to raw/unknown/<date>/<ulid>.eml (storage/archive.ts)
    Ingest->>Queue: send IngestMessage {tenantId: DEFAULT_TENANT_ID, r2Key, reportTypeHint: "unknown", ...}
    Queue->>Proc: deliver batch
    Proc->>Proc: resolve recipient to a tenant (storage/recipient-resolver.ts, ingest_address table)
    Proc->>R2: read raw bytes back by r2Key
    Proc->>Proc: harden (reject DOCTYPE/ENTITY, size/nesting limits) -> unwrap -> detect -> parse (ingest/decode, ingest/parse)
    Proc->>D1: write report, rows, authenticity, triage (storage/report-writer.ts)
    Proc->>AE: write rollups (storage/report-rollup.ts)
    Proc->>D1: best-effort source enrichment (enrichment/observed-source.ts)
    Proc->>Queue: ack message
```

Hop-by-hop, with the file at each step:

1. **Admission** — `src/workers/ingest.ts`'s `email()` handler checks the recipient is within
   `REPORTING_DOMAIN` and applies a per-recipient admission budget
   (`src/ingest/smtp-admission.ts`). A recipient outside the reporting domain is handled per the
   configured `OUT_OF_SCOPE_MAIL_DISPOSITION` — see below.
2. **Archival** — `archiveRaw()` (`src/storage/archive.ts`) streams the message body to a `staging/`
   key, then copies it to its final `raw/{report_type}/{received_date}/{ulid}.{ext}` key with a
   conditional `onlyIf: { etagDoesNotMatch: "*" }` write. At this point `reportTypeHint` is always
   `"unknown"` for email — the `ingest` Worker does not open or classify the message.
3. **Enqueue** — the Worker sends an `IngestMessage` containing only the R2 pointer and envelope
   metadata (never the raw bytes) to `INGEST_QUEUE`.
4. **Recipient resolution** — `createRecipientResolvingProcessor()`
   (`src/storage/recipient-resolver.ts`) is the first thing the `processor` Worker's queue consumer
   runs. It resolves the envelope recipient against the `ingest_address` directory to a concrete
   tenant. A recipient the directory does not recognise is not attributed and is handled per the
   "unresolved recipient" case below rather than proceeding to parse.
5. **Decode** — the raw bytes are read back from R2 and passed through hostile-input hardening
   (entity/DOCTYPE rejection, decompressed-size and nesting-depth ceilings), then unwrapped (nested
   gzip/zip) and the report type is detected from content, not from the `reportTypeHint` supplied by
   the edge Worker (`src/ingest/decode`).
6. **Parse** — the detected report type selects `parseAggregateReport`, `parseFailureReport` or
   `parseTlsRptReport` (`src/ingest/parse`).
7. **Store** — parsed rows, authenticity evidence and any non-fatal parser warnings are written to
   D1 (`src/storage/report-writer.ts`); duplicate reports are suppressed by a database uniqueness
   constraint rather than an application-level check (see [Storage and queues](storage.md)).
8. **Rollup** — successfully stored reports are rolled up into Analytics Engine
   (`src/storage/report-rollup.ts`).
9. **Enrich** — observed source IPs from the stored rows are enriched (reverse DNS,
   forward-confirmed reverse DNS, ASN) after the write, capped at 100 sources per message
   (`src/storage/report-processor.ts`).

## Path 2: an SMTP TLS report arriving over HTTPS

The `public` Worker's `POST /v1/tls` handler (`TLSRPT_HTTPS_PATH`, `src/ingest/tlsrpt-http.ts`,
routed from `src/workers/public.ts`) follows the same archive-before-parse shape, without the
recipient-resolution step (a TLS report submitted over HTTPS always carries `DEFAULT_TENANT_ID`, not
a resolved mailbox recipient):

1. A per-client-IP rate limit is checked (`TLSRPT_RATE_LIMITER`, keyed on `tenantId:clientAddress`).
2. The request's `Content-Type` must be `application/tlsrpt+json` or `application/tlsrpt+gzip`; a
   `Content-Length` header is required and checked against `MAX_RAW_REPORT_BYTES` before the body is
   read, and a streaming byte counter enforces the same ceiling while the body is written.
3. The body is archived with the same `archiveRaw()` used by the email path, under
   `raw/tlsrpt/{received_date}/{ulid}.{json|gz}`.
4. An `IngestMessage` with `reportTypeHint: "tlsrpt"` is sent to the same `INGEST_QUEUE`.
5. From here the message joins the same `processor` queue consumer as Path 1, at the decode step —
   TLS reports submitted over HTTPS carry `DEFAULT_TENANT_ID` directly, so they do not pass through
   recipient resolution.

## What happens to a message that cannot be attributed to a known recipient

`resolveIngestRecipient` (`src/ingest/addressing.ts`) returns one of `resolved`, `invalid`,
`unknown`, `removed` or `ambiguous`. Only `resolved` proceeds to decode. For any other outcome the
message is recorded in `pre_resolution_ingest_archive` with the outcome
(`unknown`/`inactive`/`removed`/`ambiguous` — `src/storage/pre-resolution-retention.ts`) and thrown
as a `PermanentQueueFailure`, which sends it to the dead-letter path rather than retrying
indefinitely (retrying would not change the outcome, since the directory state did not change). The
raw object stays archived under `raw/unknown/...` until the pre-resolution retention window expires
it — the raw payload is deleted after 30 days if still unresolved, and the tracking row itself after
90 days (`PRE_RESOLUTION_RAW_RETENTION_DAYS`, `PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS`). See
[Storage and queues](storage.md) for the full retention table.

## What happens to a message that is not a report at all

Mail to a recipient outside `REPORTING_DOMAIN` never reaches the archive: `src/workers/ingest.ts`
applies `OUT_OF_SCOPE_MAIL_DISPOSITION` (`reject`, `drop` or `forward`, default `reject`) before any
R2 write happens.

Mail to an in-scope recipient whose content cannot be classified as a DMARC aggregate report, a
DMARC failure report or a TLS report is still archived under `raw/unknown/...` — the archive step
never depends on classification succeeding. On the `processor` side, the decoder marks it `unknown`,
a triage row is recorded with an `unclassified-payload` reason, and no report row is stored. The
message is acknowledged rather than retried, because an unclassifiable payload will not become
classifiable on redelivery. Non-failure-sensitive unknown objects remain in the archive permanently,
which is what makes later re-derivation or manual triage of a misclassified report possible.

## Scheduled crons

The `processor` Worker runs three schedules declared in `wrangler.jsonc` (`src/workers/processor.ts`):

- `0 12 * * *` (daily at 12:00 UTC) drives scheduled assessments, lookalike/RDAP checks, reference
  data refresh, alert maintenance, scheduled exports and retention expiry.
- `17 15 * * *` (daily at 15:17 UTC) queues a second assessment of each active domain when
  `ASSESSMENT_SCHEDULE` is `twice-daily`. It does nothing else.
- `*/5 * * * *` (every five minutes) drives frequent maintenance including bounded inbound-evidence
  retention and queue-backlog telemetry.

The `app` Worker also runs a daily `0 12 * * *` cron (`src/workers/app.ts`) to retry pending
cleanup of stale external DMARC report-authorisation DNS records. See
[Storage and queues](storage.md) for what each retention window actually does.
