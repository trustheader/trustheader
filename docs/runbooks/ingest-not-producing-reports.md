---
kind: guide
reader: operator
---

# Ingest is not producing reports

Use this page when reports for a monitored domain have stopped arriving, or when a newly onboarded
domain has never produced one. It works outward from the cheapest check to the most expensive, and
every step below is a read — nothing in this page changes state.

If this started with a cron, queue age or Worker exception alert, take the corresponding first
check in the [operational liveness runbook](operational-liveness.md).

## The honest limit, first

DMARC aggregate reports, DMARC failure reports and SMTP TLS reports are **observations volunteered
by other people's mail infrastructure**. Nothing on this platform can make a reporter send a report,
and most reporters only send once every 24 hours, so a single quiet day proves nothing on its own.

Silence has two different causes, and they need different fixes:

- **No mail was sent to the monitored domain**, so participating reporters had nothing to report on.
  This is expected, not a fault.
- **Mail was sent and reporters tried to report, but ingest rejected or lost it.** This is the fault
  this page helps you find.

The signal that tells them apart is whether anything reached the archive and the queue (see
[Step 4](#step-4-check-whether-anything-reached-the-archive) below). If nothing is arriving at the
`ingest` Worker at all, the fault is upstream of this platform — in the reporting domain's DNS or its
mail routing — and no amount of looking at the pipeline will show it.

## Step 1: confirm the reporting address is published and correct

This is the cheapest check and the most common cause for a domain that has *never* produced a report.

The domain's **Setup journey** marks **Receive the first report** complete when a live DMARC
aggregate report that is not excluded arrives. An operator upload, excluded report, DMARC failure
report or SMTP TLS report does not complete this step. If required DNS records are incomplete, the
step directs you to review and verify them. For direct reporting, the routing step also waits for a
qualifying live aggregate report; central reporting completes that step when the required DNS records
are verified.

Call the domain's live verification route, which re-reads the domain's DNS at request time and checks
every required DMARC record:

```http
POST /api/v1/domains/<customer-domain>/verify
```

Read the `verification` object in the response:

- `verification.status` and `verification.missingRecords` check only the required DMARC routing
  records: `_dmarc.<customer-domain>` (confirming `rua` includes the domain's report address) and,
  when central mode uses an external reporting domain, the platform-managed
  `<customer-domain>._report._dmarc.<reporting-domain>` record. If it names a missing or mismatched
  `_dmarc.<customer-domain>` record, the monitored domain's own DNS is the problem - fix it there.
  This platform cannot publish DNS records on the monitored domain's behalf; that is the domain
  owner's zone, not this platform's.
- `verification.tlsReporting` checks `_smtp._tls.<customer-domain>` as an **optional** record
  (`required: false`) against the domain's `mailto:` report address and, when configured, the
  public `POST /v1/tls` endpoint. Because TLS reporting is optional, a missing or mismatched
  record there never marks verification as `incomplete` for a DMARC-only domain. If you are
  investigating missing SMTP TLS reports specifically, inspect `verification.tlsReporting` to check
  whether `_smtp._tls.<customer-domain>` is missing, mismatched, or malformed. When there are no TLS
  reports in the selected range, the **TLS delivery** page (`/tls`, backed by `GET /api/v1/tls`)
  shows the expected record and a link to verify the domain. When available, it also shows the
  accepted destinations, latest DNS status and observed values.

If verification reports every required record present (and `tlsReporting` is published when you
expect SMTP TLS reports), the reporting address itself is correctly published and you can rule this
step out. Continue to the next step.

!!! note
    `requiredRecords` on `GET /api/v1/domains/<customer-domain>` lists what the platform expects to
    find. `verification` on the same response uses the latest stored DNS snapshot. Use the `verify`
    route above to capture a fresh snapshot and check its `checkedAt` time.

## Step 2: confirm the reporting domain's mail routing is intact

The reporting address a monitored domain's DMARC and TLS-RPT records point at resolves through the
**reporting domain's own mail routing** — the routing rule that delivers reporter mail into the
`ingest` Worker. See [Receiving reports](../ingest/receiving-reports.md) and
[Email routing](../operators/email-routing.md) for how that routing is structured.

!!! danger "This is a shared, exclusive resource"
    The reporting-domain mail routing is shared across every monitored domain on this platform. A
    single misconfigured or deleted routing rule stops ingest for **all** of them at once, not just
    the one domain you are investigating. Read [Email routing](../operators/email-routing.md) in full
    before changing anything here, and treat a change to it as high blast-radius — verify the rule
    still targets the `ingest` Worker and has not been edited or removed, rather than experimenting
    with it live.

If routing looks intact and this is a single domain's problem rather than a platform-wide one,
continue to the next step.

## Step 3: check whether mail is being admitted or rejected at ingest

The `ingest` Worker is the anonymous entry point third-party mail infrastructure delivers into. See
[Receiving reports](../ingest/receiving-reports.md) and
[Hostile input handling](../ingest/hostile-input.md) for what it accepts and what it rejects on
sight, and why.

Open the **Diagnostics** page in the authenticated application (`src/client/diagnostics.jsx`, backed by
`GET /api/v1/diagnostics`). It shows a 30-day window of tenant-wide pipeline totals, unresolved
provenance, retained payload classifications, and throughput grouped **By reporter** and
**By domain**.

In **By domain**, TrustHeader counts **stored parsed reports only** - per-domain receipt and
triage counts remain `Unknown` (`null` in the API). An active monitored domain with zero parsed
reports shows **Unknown**, not **Observed**, so zero in **By domain** does not prove nothing
reached the platform. An inactive domain shows **Expected absence**; an active domain with stored
parsed reports shows **Observed**.

Check the tenant-wide totals ("Received items matched to monitored domains", "Active unresolved
payloads", and "Retained payload classification") and **By reporter** received counts to see whether
payloads are arriving at all. Then continue to
[Step 4](#step-4-check-whether-anything-reached-the-archive) and
[Step 5](#step-5-check-triage) to separate upstream silence from archived payloads that failed
processing.

## Step 4: check whether anything reached the archive

Every payload that clears admission is archived to R2 before parsing, and `ingest_receipt_event`
records the receipt at that boundary. A payload that reached the archive proves ingest received mail
even if downstream parsing failed.

There is no direct operator route to browse raw R2 archive objects by domain, and Diagnostics
**By domain** measures parsed reports only - it cannot confirm or rule out R2 archival for a
domain whose payloads failed before a report was stored. Use the tenant-wide Diagnostics totals
("Received items matched to monitored domains" and **By reporter** received counts in Step 3), and
check **Review unresolved dead letters (admin)** (`GET /api/v1/diagnostics/dead-letters`), to see
whether payloads are reaching the archive at all.

## Step 5: check triage

Payloads the pipeline could not turn into a report land in `ingest_triage` with a `kind` and an
error code (`src/storage/triage.ts`).

To inspect unresolved arrivals attributed to one monitored domain, open **Monitoring → Reports**,
choose the domain, and open **Needs triage** (powered by `GET /api/v1/report-surface`, which
returns `triageItems` and `triageCoverage` - see
[Triage unresolved arrivals for one domain](../operators/domain-report-triage.md)).

Historical rows received before domain-scoped triage recording, and payloads that failed decoding
or parsing before a policy domain could be established without inference, have no recorded
`policy_domain` and stay outside the domain-scoped **Needs triage** list. For tenant-wide
failures including those unkeyed rows, check the Diagnostics categories in Step 3 ("Structurally
invalid or non-report", "Standards-shaped parser or routing gap", and "Looked like a report, but
none was stored") or **Review unresolved dead letters (admin)**. If those point to a parser or
format issue rather than DNS or routing, see [Parsers](../ingest/parsers.md).

## Step 6: check whether the queue is draining

The `processor` Worker consumes the ingest queue and has no HTTP surface of its own — it cannot be
queried directly. Its effect is visible only through what it produces: rows in triage (Step 5),
receipt events (Step 7), and stored reports. If Diagnostics shows tenant-wide payloads reaching
ingest and the archive (Step 4) without progressing to a stored report or corresponding triage
entry, that is consistent with a stuck or backlogged queue rather than a rejection - this is a
platform-operator question outside what this runbook can resolve from the outside. Stop here and
involve whoever operates the Cloudflare account; do not attempt to infer or fix Worker-level queue
backpressure from the dashboard alone.

## Step 7: check receipt events

Every ingest outcome — including a dead-lettered one — is recorded as a receipt event, independent of
whether a report was ultimately produced (`src/storage/receipt-events.ts`). If a specific report is
known to have been sent and none of the steps above account for it, its receipt event (if one exists)
is the most granular record available. There is no dedicated API route for querying receipt events
directly; they currently only surface in aggregate through the Diagnostics categories in Step 3.

## If none of this explains the gap

If tenant-wide Diagnostics shows no arrivals or unresolved triage for the full 30-day window, the
domain's **Needs triage** queue is empty, and Steps 1 and 2 both check out, the most likely
explanation is the honest one from the top of this page: no reporter has sent anything to report on.
That is not a defect. If you have independent evidence that mail was sent and reports should exist —
for example a reporter's own delivery confirmation — and this page still shows nothing, stop and
involve whoever operates the Cloudflare account; diagnosing a loss between the reporting domain's
mail server and this platform's `ingest` Worker requires access this runbook does not have.
