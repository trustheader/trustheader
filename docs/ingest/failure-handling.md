---
kind: explanation
reader: operator
---

# Failure handling

What happens when something goes wrong after a report has been queued, and how an operator sees it.
This page covers the retry/dead-letter mechanics, the recipient-resolution branch, and the two
durable records an operator can inspect — triage rows and receipt events. For the operator
procedures that go with this page, see
[Runbook: ingest not producing reports](../runbooks/ingest-not-producing-reports.md) and
[Runbook: dead-letter queue](../runbooks/dead-letter-queue.md).

## Transient vs permanent failures

`processQueueBatch` (`src/storage/queue-consumer.ts:38`) draws exactly one distinction for every
message: is this failure `PermanentQueueFailure` or anything else?

- **Anything else** (a thrown `Error`, an `ExternalDependencyFailure`, a network timeout) is
  **transient** — the message is retried (`message.retry({ delaySeconds })`). This is the outcome
  for problems that might resolve on their own: a D1 or R2 outage, a DNS resolver timeout, a
  temporarily unavailable Secrets Store read.
- **`PermanentQueueFailure`** (`src/storage/queue-consumer.ts:28`) is **permanent** — the message is
  sent to the dead-letter sink immediately, without waiting for retries to exhaust, and then
  acknowledged. If the dead-letter send itself throws, the message is retried instead of being
  silently dropped.

`PermanentQueueFailure` is raised for categories of thing that will never succeed no matter how many
times the same bytes are retried:

- The archived payload no longer exists in the archive bucket (`archive-missing`).
- A `DecodeError` from the hostile-input defences — DOCTYPE/entity rejection, a size or depth
  ceiling, a malformed container (see [Hostile input handling](hostile-input.md)).
- A `ReceiptIngestBudgetError` — the per-receipt cardinality budget was exceeded. Retrying is
  specifically wrong here: the budget is deterministic given the same bytes, so a retry burns queue
  attempts on a receipt that can never succeed.
- A parser rejecting the payload outright (aggregate, failure, or TLS-RPT parse failure).
- `MalformedInput` raised during the database write itself (a value the parser accepted but storage
  cannot represent).
- A report type with no storage parser wired up yet (`parser-unavailable`).
- An `IngestMessage` recipient that resolves to anything other than `resolved` — see
  [Recipient resolution](#recipient-resolution) below.

Every `PermanentQueueFailure` site in `src/storage/report-processor.ts` first records a **triage**
row (see below) describing exactly what went wrong, before the failure propagates and the message is
dead-lettered.

## Queue retry mechanics

Configured in `wrangler.jsonc` for the `dmarc-reporties-ingest` queue: **5 max retries**, **30
second retry delay**, dead-lettering to `dmarc-reporties-ingest-dlq` once retries are exhausted. A
transient failure gets up to 5 attempts, 30 seconds apart, before the platform moves the message to
the dead-letter queue on its own — independent of the explicit `PermanentQueueFailure` path, which
dead-letters immediately on the first attempt.

## The dead-letter consumer: there is no third tier

The `dmarc-reporties-ingest-dlq` queue has its own consumer, configured with the same 5 max retries
and 30 second delay, but **no further `dead_letter_queue` of its own**. The processor Worker's
`queue()` handler branches on `batch.queue.endsWith("-dlq")`
(`src/workers/processor.ts:343`) to run `processDeadLetterBatch` instead of the normal report
pipeline.

The dead-letter consumer **records, it does not re-inject**. For each dead-lettered message it either:

- Calls `recordPreResolutionArchive` if the failure was an unresolved-recipient outcome (see below),
  so the raw payload can be retried once the address directory is corrected, or
- Calls `recordDeadLetter` against the triage table and `receiptEvents.recordDeadLetter` against the
  receipt-event log, marking the receipt as permanently failed.

Nothing puts the message back on the ingest queue. There is no automatic reprocessing path out of
the dead-letter queue — recovery, where it is possible, is an operator action against the recorded
triage or pre-resolution row.

**If the dead-letter consumer itself cannot record a message** — a D1 write fails, for
example — `processDeadLetterBatch` retries that dead-letter message up to its own 5 retries. If it
still cannot be recorded after those retries are exhausted, **the platform drops the message with no
further queue and no D1 record.** Immediately before that terminal drop, the processor emits
`dead-letter-recording-terminal-failure` as a structured error outside D1. It carries the surviving
archive key, an opaque correlation ID and attempt count, with no tenant or envelope attribution. A
critical five-minute alert definition ships as code, but this wave does not provision or arm it.
This is deliberately not a third queue: another consumer would recurse under the same outage.
Recovery starts from the named R2 object.

## Recipient resolution

`createRecipientResolvingProcessor` (`src/storage/recipient-resolver.ts:7`) wraps the report
processor and runs before it, on every message. It resolves the message's recipient identity against
the address directory:

- **`unavailable`** (the directory lookup itself failed, e.g. a D1 outage) throws
  `ExternalDependencyFailure` — **transient**, the message is retried.
- **`resolved`** clears any earlier pre-resolution record for this message and hands off to the
  normal report processor with the resolved tenant ID substituted in.
- **Any other outcome** (`unknown`, `inactive`, `removed`, `ambiguous` — the recipient does not
  currently map to an active tenant) calls `recordPreResolution` and throws
  `PermanentQueueFailure("ingest-recipient-<outcome>", …)`.

This is a deliberate exception to "permanent failure = dead-lettered and done." An unresolved
recipient does not mean the payload is malformed — it usually means the address directory has not
caught up yet, or the domain was briefly removed and re-added. Rather than being triaged as
malformed input, the raw archived object is recorded in the **pre-resolution archive**
(`pre_resolution_ingest_archive`, `src/storage/pre-resolution-retention.ts`) instead of being
discarded, so it can be retried later once the directory is corrected. Pre-resolution archive rows
carry their own two-stage retention: the raw R2 object is deleted after 30 days
(`PRE_RESOLUTION_RAW_RETENTION_DAYS`) if it is still unresolved, and the row itself is deleted after
90 days (`PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS`) regardless.

## The triage store

`ingest_triage` (`src/storage/triage.ts`) is the operator-facing record of every message that did
not end in a clean, resolved store. `recordTriage` inserts a `pending` row (or updates the existing
one on conflict, tracking the highest attempt count seen); `recordResolvedTriage` inserts one that is
immediately `resolved`. Rows are keyed by `(tenant_id, r2_key, kind, attachment_index)`, so retries of
the same message attachment update one row rather than creating duplicates.

`TriageKind` values recorded: `unknown` (payload format not recognised), `malformed` (failed a
hostile-input, budget, or parser check), `unmonitored` (parsed cleanly but the policy domain is not
monitored by any tenant), `unsupported` (a detected report type with no storage parser wired up),
`duplicate` (the report content was already stored; the raw receipt remains referenced for archive
expiry), `archive-missing`, `rollup-overflow`, `rollup-failed`, and `dead-letter`.

A failure report's triage rows are privacy-scoped: `minimizedFailureTriageMessage`
(`src/storage/report-processor.ts:690`) strips the envelope addresses down to bare domains and drops
the `Message-ID` before the row is written, and the attachment filename/content-type are omitted
entirely for a failure-sensitive attachment index. A failure report's contents are, by definition,
evidence about someone else's mail; the triage record does not need to retain more of it than is
needed to diagnose the ingest failure itself.

`listTriage` returns unresolved rows for the operator dashboard;
`resolveClassifiedTriage` marks a row resolved once the same `(r2_key, attachment_index)` is
successfully classified and stored on a later pass (for example, after an operator-requested
reprocess); `requestTriageReprocess` marks a row `requested` with an operator-chosen report type for
that later pass to pick up.

New rows also carry a nullable `policy_domain`. It stays `NULL` for decode failures, unknown or
unsupported input, parse failures, and dead-letter recording: none of those states establishes a
domain. Only a successful parser may supply it to later storage, unmonitored, duplicate or rollup
triage. The authenticated domain view binds both tenant and exact policy domain, so historical and
otherwise unkeyed rows remain hidden. There is intentionally no inferred backfill; the interface
states that its count excludes those rows and is not total triage history.

## Receipt events

`ingest_receipt_event` (`src/storage/receipt-events.ts`) is a lightweight per-receipt lifecycle log,
one row per `(tenant_id, r2_key)`, distinct from the triage store: triage records *why a message did
not resolve cleanly*; the receipt event log records *what stage a receipt reached*, successful or
not, for operational visibility and metrics rather than for diagnosing a specific failure.

Recorded transitions: `recordReceived` (row created on first sight, recipient-domain-scoped for
privacy — `reporterDomain` strips the local part), `recordParsedIfStored` (parsed timestamp is only
set if a matching row now exists in `report`, so it cannot be set for something that was never
stored), `recordExternalDependencyFailure` (a transient infrastructure failure was observed for this
receipt), and `recordDeadLetter` (this receipt was dead-lettered). All four of the "outcome" writes
use `COALESCE`, so only the *first* observation of each transition is kept even if the same message
is retried and re-observed.

Retention: rows are deleted after `RECEIPT_EVENT_RETENTION_DAYS` (90 days).
