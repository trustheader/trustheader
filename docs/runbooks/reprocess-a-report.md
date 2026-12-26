---
kind: guide
reader: operator
---

# Reprocess a report

Use this page when a specific stored report's derived rows look wrong or stale, or when a report was
never stored because of a bug that has since been fixed in the parser. Read the whole page before
calling the reprocess route — the endpoint has a behaviour that surprises people, described below,
and it will not do what you expect for the most common reason someone reaches for it.

## Replay a dead letter

A dead letter may have no stored report ID. As an administrator, open **Diagnostics**, select
**Review unresolved dead letters (admin)** and inspect the item. Fix the cause first. Select
**Replay this item** once, or send `POST /api/v1/diagnostics/dead-letters/{id}/replay` without a
body. Use the dead-letter ID, not a report ID. Replay needs the original archive and matching
receipt metadata. An expired archive cannot be replayed.

A `202` means queued, not recovered. Refresh the list. A requested item cannot be queued again
while processing is pending. Once processing succeeds and stores a report or recognises a duplicate,
the item leaves the unresolved list. If the message returns to the dead-letter queue, inspect the
new failure before trying again. Pre-resolution rejects are not available through this route.

## What reprocessing actually does

`POST /api/v1/reports/reprocess` takes a `reportId` the calling tenant already owns, looks up the raw
archive object that report was originally stored from, and re-enqueues that same object to be decoded
and parsed again exactly as if it had just arrived (`src/api/report-import.ts`). It does not accept or
need the report content itself — only the identifier of an already-stored report.

```
POST /api/v1/reports/reprocess
Content-Type: application/json

{ "reportId": 4821 }
```

!!! warning "This resubmits the *original* bytes, not a corrected version"
    Reprocessing re-runs the current parser and storage code over the exact archived payload. It is
    the right tool when the report failed to parse under an old parser bug and the parser has since
    been fixed. It is not a way to edit or correct report content — there is no route for that.

## The behaviour that surprises people: reprocessing an already-stored report is usually a no-op

A report's identity determines whether it is the same report. TLS reports also consider policy
domain, envelope sender and content; see [Storage and queues](../architecture/storage.md).
Storage detects a report matching an identity already on file and records it as a **duplicate**
instead of writing over the existing rows
(`src/storage/report-processor.ts`, the `result.status === "duplicate"` branches).

There is one exception. An operator upload, or an aggregate report with a verified sender, replaces a
stored report that is excluded from analytics because its sender was not verified. See
[Storage and queues](../architecture/storage.md).

Re-enqueuing the same archived bytes for a report that is already stored reproduces that same
identity, so it is detected as a duplicate of itself. The reprocess call still returns success and the
message is still accepted onto the queue — but no derived rows change, and no rollup, enrichment, or
downstream write happens for a duplicate. This runbook could not find, and does not believe there is,
a way to force an already-stored report's derived rows to be rebuilt from the same raw content.
For a dead letter without a stored report, use the separate replay action above.
If derived rows for an *already-stored* report are wrong, this route will not fix them; the
correct path is a code and, if needed, data-repair change, not this runbook.

## Which reports can be reprocessed at all

Reprocessing reads the retained raw payload from the archive. If that object no longer exists, there
is nothing to re-parse and the report cannot be reprocessed. Raw retention is **not** the same for
every report type:

- DMARC aggregate and SMTP TLS report raw payloads follow the platform's ordinary raw-first archival
  path, with no separate deliberate expiry found in source beyond the platform's general retention
  behaviour.
- **Failure reports are the deliberate exception.** Their raw payload can contain someone's full
  message content, so it expires after a **7-day** default window (`DEFAULT_FAILURE_REPORT_RETENTION_DAYS`,
  `src/storage/failure-retention.ts`), independent of whether the derived failure-report row itself
  is still retained. Past that window, a failure report's raw archive object is gone and reprocessing
  it is not possible — the derived row that already exists is all there will ever be.

This is the asymmetry that catches people: a DMARC aggregate report from months ago can very likely
still be reprocessed; a DMARC failure report from more than a week ago almost certainly cannot be,
even if you can still see it and its derived data in the application.

## Read-first sequence

1. **Identify the report.** Find its `reportId` from the reports list or detail view
   (`GET /api/v1/reports`, `GET /api/v1/reports/{reportId}`).
2. **Confirm the raw object still exists.** `GET /api/v1/reports/{reportId}/raw` returns the archived
   bytes with a `200` if the object is present, or a `404` if it has expired or was never archived.
   Do this before attempting reprocess — a `404` here means reprocess will fail for the same reason,
   and there is nothing further to try.
3. **Confirm what is actually wrong**, and specifically whether the report is *missing* (no stored
   rows at all — reprocessing can help) or *stored but wrong* (rows exist and are incorrect —
   reprocessing will not help, per the section above).
4. **Reprocess**, only once the above rules it in.

```
POST /api/v1/reports/reprocess
Content-Type: application/json

{ "reportId": 4821 }
```

!!! warning "What this call does"
    On success it re-enqueues the archived payload for the `processor` Worker to decode, parse and
    store again. For a report with no existing stored rows, this is the same write path a fresh
    ingest would take. It cannot be undone by calling it again — there is no "cancel reprocess."

## What reprocessing does not do

- **It does not re-run domain posture assessment.** Assessment is scheduled independently on a cron
  path (`enqueueScheduledAssessments`, `src/workers/processor.ts`) and is not triggered by report
  storage or reprocessing.
- **It does not retract, correct, or resend any alert already delivered.** This runbook found no
  retraction mechanism in source for a previously-sent alert. If a stale report contributed to an
  alert that already went out, treat that alert as sent and unrecallable.
- **Whether it re-runs enrichment or rollups is conditional, not guaranteed:** those only run on the
  path for a report newly written as `stored`, which — per the duplicate behaviour above — will not
  be the outcome for a report reprocessed while it already has stored rows.

## See also

- [Dead-letter queue](dead-letter-queue.md) — the most common reason a report needs reprocessing in
  the first place.
- [Failure handling](../ingest/failure-handling.md) — the mechanism for the missing-report cases this
  page recovers from.
