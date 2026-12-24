---
kind: explanation
reader: operator
---

# Storage and queues

This page covers the durable state layer: the R2 archive, D1 schema, KV cache and the ingest queue,
plus the retention windows that actually run against them.

## R2 archive

The `ARCHIVE` bucket is the system of record for raw report payloads. Every accepted payload is
written before it is parsed, so the archive can rebuild derived state and gives operators something
to triage even when parsing fails.

**Key template:** `raw/{report_type}/{received_date}/{ulid}.{extension}`
(`createArchiveKeyGenerator`, `src/storage/archive.ts:82-89`). Segments:

| Segment | Meaning |
|---|---|
| `report_type` | `dmarc-aggregate`, `dmarc-failure`, `tlsrpt`, or `unknown`. Email always archives as `unknown` — only the `processor` Worker classifies content by parsing it. |
| `received_date` | The first 10 characters of the ISO timestamp the payload was received, i.e. `YYYY-MM-DD`. |
| `{ulid}` | A monotonic ULID, guaranteeing key uniqueness and roughly chronological ordering within a day. |
| `extension` | One of `gz`, `zip`, `xml`, `json`, `eml`, matching the payload as received. |

**Staging-key write pattern:** `archiveRaw()` (`src/storage/archive.ts:143-212`) never writes
straight to the final key. It first streams the payload to `staging/{filename}` while
simultaneously hashing it, reads that staged object back, and only then writes it to the final
`raw/...` key — with `onlyIf: { etagDoesNotMatch: "*" }`. That conditional write fails if an object
already exists at the final key. Because ULIDs from a single key generator are monotonic and unique
per process, a collision at the final key is not expected in normal operation; the conditional exists
so that a collision (a duplicate write, a retried keyGenerator invocation, or any other cause) fails
loudly instead of silently overwriting an already-archived, immutable payload. The staging object is
deleted in a `finally` block regardless of outcome; a leaked staging object on failure is treated as
safe to clean up later rather than something that must block the write.

Only non-failure-sensitive `dmarc-aggregate`, `tlsrpt` and `unknown` raw objects are permanent.
Failure-sensitive raw messages are the deliberate exception: they expire under the failure-report
retention window described below, raw-first, ahead of their derived rows.

Two additional R2 buckets stay separate from `ARCHIVE`:

- `HOSTED_ASSETS` (`app`, `public`) stores hosted BIMI assets, never raw reports or inbound mail
  copies.
- `REFERENCE_DATA` (`processor`, `app`) stores versioned Public Suffix List and IP-to-ASN datasets
  that can be refreshed without touching raw report evidence.

## D1

Every table is tenant-scoped, including single-tenant deployments (the default tenant value is the
literal string `default`; that is a value, not licence to drop the tenant key from a query). Table
names below are verified against `migrations/`.

| Purpose | Tables |
|---|---|
| Report identity and detail | `report`, `dmarc_row`, `dmarc_auth_dkim`, `dmarc_auth_spf`, `dmarc_override`, `tlsrpt_policy`, `tlsrpt_failure`, `dmarc_failure_report` |
| Authenticity | `report_authenticity_reason`, `report_authenticity_override`, `report_authenticity_replay` |
| Warnings | `report_warning` |
| Triage | `ingest_triage` — nullable parser-established `policy_domain`; legacy or otherwise unkeyed rows are not inferred into a domain view |
| Receipt events | `ingest_receipt_event` |
| Pre-resolution archive | `pre_resolution_ingest_archive` |
| Ingest address directory | `ingest_address` |
| Sources | `source`, `source_label`, `source_decision`, `source_decision_history` |
| Monitored domains | `monitored_domain`, `domain_change`, `domain_dns_snapshot`, `domain_dns_snapshot_record` |
| Assessment runs | `assessment_run`, `assessment_finding` |

**Duplicate report suppression** uses both a lookup and database indexes. For non-TLS reports the
identity is the tenant, report type, reporter address, report ID and period. For TLS reports it also
includes the policy domain, normalised envelope sender and content digest. TLS reports with the same
reporter, policy domain, ID and period but different content or envelope sender are both retained;
the later report gets a `conflicting-report-identity` warning (`src/features/tls/report-writer.ts`,
`migrations/0106_tlsrpt_report_identity.sql`).

**An untrusted aggregate report does not hold its identity against a trusted one.** Anyone can send a
report with a guessed identity. When an operator upload or a report with a verified sender arrives and the
stored report is excluded from analytics, the write path does two things in one transaction. It adds
`[superseded by report <id>]` to the untrusted report's external ID, and it stores the new report under the
identity. The untrusted report keeps its rows and raw message, and an
authenticity refresh leaves it excluded while its replacement is stored. Failure reports carry no
sender evidence that could rank one above another, so the first one stored keeps the identity.

## KV

The `CACHE` namespace holds these kinds of entries:

| Content | Written by | Lifetime |
|---|---|---|
| DNS answers, positive and negative | `src/assessment/cache.ts` | The answer's own TTL within set limits: see [DNS and enrichment](../assessment/dns-and-enrichment.md) |
| ASN lookups for source addresses | `src/enrichment/observed-source.ts` | 7 days |
| RDAP responses | `src/workers/processor.ts` | From the response's `Cache-Control` header |
| Positions of rotating scans, and lookalike data and dismissals | `src/workers/processor.ts`, `src/coordination/lookalike.ts`, `src/assessment/checks/lookalike/` | No expiry set |

KV is never used as a lock or a deduplication mechanism, because Workers KV has no atomic
compare-and-swap.

## Queues

| Queue | Role | Retry configuration |
|---|---|---|
| `prd-trustheader-ingest` (`INGEST_QUEUE`) | Main pointer queue. Producers: `ingest`, `processor`, `public`, and `app` for operator report import (`src/workers/app.ts`). Consumer: `processor`. | `max_retries: 5`, `retry_delay: 30` seconds, dead-letters to `prd-trustheader-ingest-dlq` |
| `prd-trustheader-ingest-dlq` (`INGEST_DLQ`) | Dead-letter queue. Producer and consumer: `processor`. | `max_retries: 5`, `retry_delay: 30` seconds, **no `dead_letter_queue` configured** |

The dead-letter queue has no further dead-letter destination (`wrangler.jsonc`, `processor` env,
`queues.consumers`): a message that exhausts its retries on the DLQ itself is not automatically moved
anywhere. The consumer writes the dead letter to durable storage when D1 is available. If that write
is still failing at the terminal attempt, it emits the storage-independent structured event
`dead-letter-recording-terminal-failure`, carrying only the archive key, opaque correlation ID and
attempt count. The platform then drops the queue message; the R2 archive remains the recovery point.

## Retention

| What expires | Constant | Default | Overridable via |
|---|---|---|---|
| Failure-sensitive raw messages and derived failure rows | `DEFAULT_FAILURE_REPORT_RETENTION_DAYS` (`src/storage/failure-retention.ts:3`) | 7 days | `FAILURE_REPORT_RETENTION_DAYS` — read and bounds-checked (1–365 days, `MAX_FAILURE_REPORT_RETENTION_DAYS`) by `failureRetentionDays()` in `src/workers/processor.ts:612-616` |
| Receipt events (`ingest_receipt_event`) | `RECEIPT_EVENT_RETENTION_DAYS` (`src/storage/receipt-events.ts:4`) | 90 days | No override — fixed constant |
| Pre-resolution raw payload (unresolved recipient) | `PRE_RESOLUTION_RAW_RETENTION_DAYS` (`src/storage/pre-resolution-retention.ts:3`) | 30 days | No override — fixed constant |
| Pre-resolution tracking row lifecycle | `PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS` (`src/storage/pre-resolution-retention.ts:4`) | 90 days | No override — fixed constant |
| DMARC aggregate rows and children, plus TLS policy/failure details | `DEFAULT_DETAIL_RETENTION_DAYS` (`src/storage/detail-retention.ts`) | 730 days | `DETAIL_RETENTION_DAYS` — a positive integer read by the daily processor maintenance path |

`DETAIL_RETENTION_DAYS` is declared in `wrangler.jsonc` (both `processor` and `app` env blocks,
default `"730"`). Daily maintenance selects at most 33 expired top-level rows, deletes at most 32,
and reports whether more remain. DMARC child rows and overrides are removed before their parent;
TLS failures are removed before their policy. Rows exactly at the cutoff survive, and repeating an
exhausted run changes nothing.
