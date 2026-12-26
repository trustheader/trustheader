---
kind: guide
reader: operator
---

# Dead-letter queue is accumulating, or a report is missing

Use this page when the dead-lettered payload count on the Diagnostics page is rising, or when a
report is known to have been sent and never shows up. Every step below is a read. The one action this
page can lead to — reprocessing — is covered by [Reprocess a report](reprocess-a-report.md), which
carries its own warnings.

## What reaches the dead-letter queue, and what does not

The `processor` Worker's queue consumer treats every processing failure as one of two kinds
(`src/storage/queue-consumer.ts`):

- **Transient** — anything that is not explicitly recognised as permanent. The message is retried
  with a delay. It never reaches the dead-letter queue on a transient failure alone; it keeps being
  retried until it either succeeds or exhausts its retry budget.
- **Permanent** (`PermanentQueueFailure`) — a failure the consumer knows retrying will not fix, most
  commonly that the message could not be resolved to a tenant. A permanent failure is sent to the
  dead-letter queue immediately, on the first occurrence, without waiting for retries to exhaust.

A message that exhausts its retry budget without ever being classified as permanent is also picked up
by the dead-letter consumer and recorded with the code `retry-exhausted`.

## The dead-letter consumer records; it does not re-inject

The dead-letter queue has its own consumer. It does **not** attempt to reprocess a payload back
into the pipeline. Its only job is to record what happened, in one of two places depending on why the
message was dead-lettered:

- **Recipient could not be attributed** — the payload's `envelopeTo` did not resolve to an active
  monitored domain's tenant (outcomes: `unknown`, `inactive`, `removed`, `ambiguous`). These go to a
  **pre-resolution archive** (`pre_resolution_ingest_archive` table,
  `src/storage/pre-resolution-retention.ts`), separate from ordinary triage, precisely because the
  fix is usually to correct the address directory rather than the payload itself.
- **Everything else** — recorded as a triage row with `kind: "dead-letter"`
  (`src/storage/triage.ts`), carrying the failure code and detail text (truncated to 500 characters)
  from whatever raised the permanent failure.

Either way, a receipt event recording the dead-letter outcome is written regardless of which branch
the message took (`src/storage/receipt-events.ts`).

!!! danger "There is no third tier"
    If the dead-letter consumer itself cannot record a message — for example because storage is
    unavailable at that moment — the consumer retries it a bounded number of times. A message that
    exhausts *those* retries too is dropped by the platform with **no D1 row and no further queue**.
    Immediately before the terminal drop, the processor emits the structured error
    `dead-letter-recording-terminal-failure` with the surviving R2 archive key, opaque correlation ID
    and attempt count. A critical five-minute alert definition ships as code; it is not provisioned
    automatically and was not armed in wave 22. There is deliberately no third queue, because it
    would recurse under the same storage outage.

## Reading what was recorded

In **Diagnostics**, select **Review unresolved dead letters (admin)**. The count covers the last
30 days and includes recovered items. The list instead shows unresolved items for this tenant,
including older items. It excludes pre-resolution rejects. Select **Inspect** for the time of the
first failure, error code, attempts and archive status. Neither view shows message content.

Administrators can also use `GET /api/v1/diagnostics/dead-letters`. Pass the returned `next` value
as `before` to read older items. Use `GET /api/v1/diagnostics/dead-letters/{id}` for one item.
Correct the cause before [replaying a retained item](reprocess-a-report.md#replay-a-dead-letter).

## Diagnosing the common causes

**An unknown, inactive, removed, or ambiguous recipient.** The reporter's mail was addressed to a
report address that this platform's address directory currently cannot resolve to exactly one active
monitored domain — most often because the monitored domain was removed or deactivated, or because two
domains' reporting configuration collides. Correct the address directory (add, reactivate, or
disambiguate the monitored domain) and the payload becomes recoverable: it is sitting in the
pre-resolution archive, not lost. See [Reprocess a report](reprocess-a-report.md) for what recovery
from the archive actually requires, and its stated limits — this pre-resolution path currently has
**no automatic retry once the directory is corrected**; this runbook could not establish, from the
source above, any mechanism that requeues a pre-resolution row on its own. Treat re-ingestion of that
specific payload as unproven until an operator route for it exists.

**A payload that exceeded a cardinality or size budget.** A permanent failure raised for exceeding a
configured ceiling (decompressed size, nesting depth, attachment count, or similar) is recorded as an
ordinary `dead-letter` triage row with the specific error code from the check that rejected it. See
[Hostile input handling](../ingest/hostile-input.md) for what these ceilings are and why they exist —
they are deliberate, not a bug to raise. The original payload is retained in the archive (subject to
the retention window described in [Reprocess a report](reprocess-a-report.md)); nothing about the
payload itself can be corrected, so reprocessing it will fail the same way again unless the ceiling
configuration changes.

**A malformed payload.** A payload that failed to parse as any recognised report format is recorded
as a `dead-letter` triage row with the parser's error code and detail. See
[Parsers](../ingest/parsers.md) for what is and is not tolerated. If the malformation is a real
reporter bug rather than a parser gap, there is nothing to fix on this platform's side — the raw
payload remains in the archive as evidence, subject to the same retention window as above.

## See also

- [Failure handling](../ingest/failure-handling.md) — the ingest-side mechanism this page describes
  the operational surface of.
- [Reprocess a report](reprocess-a-report.md) — the recovery path once you have identified what went
  wrong and it has been corrected.
