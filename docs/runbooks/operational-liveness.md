---
kind: guide
reader: operator
---

# Operational liveness

Start by checking the alert's evaluation state and the last delivery of the relevant telemetry.
A data source error is not a missed job, and a silent exporter is not proof that the Worker stopped.
Use the configured production selectors. Do not tail or export raw application lines into an incident
report; record UTC times, closed outcomes and aggregate counts only.

The thresholds live in the Grafana rule inventory (`src/observability/alerts.ts`).
Apply from the released revision using the
[confirmed provisioning recipe](../operations/observability.md#apply-the-grafana-alerts-and-dashboard).
For the first liveness apply, complete the existing provisioning acceptance first. Then confirm
that the exact liveness selectors see natural observations on the released Workers where work is
expected. The recipe enables rules on apply. Until both checks are done, do not run it from a
revision containing these rules. Never inject a failure or test alarm into production to prove a rule.

## Five-minute cron missed

Check the deployed processor trigger list for the five-minute schedule, then check the last
`inbound-evidence-retention-completed` or `inbound-evidence-retention-failed` event. Both are evidence
that this branch ran, even when it processed no rows. A failure still needs investigation, but is
not a missed tick. If neither event is present, compare native scheduled invocations and Loki
arrival for the same period. If the trigger ran without reaching retention, inspect failures before
that step instead of changing the schedule.

## Daily cron incomplete

Check the deployed processor's noon UTC trigger and the last `processor-daily-completed` and
`processor-daily-failed` events. Start at the first named failed or missing required job in that
invocation. A zero-work completion is valid; a missing step, an exception, or work that did not run
after a failed prerequisite is not. Compare the individual completion events with the same cron
invocation, not with successful five-minute work or with yesterday's successful daily run. A
completion from one daily job cannot clear this alert for the whole cycle.

A `portfolio-monitoring` failure with reason `incomplete` means that job reached its stop time. Check
the `rdap-lookup` events for slow or rate-limited registries. Finished checks are kept, domains
without a registration result are recorded as skipped, and the next run continues from the first
domain that missed a check. Each registry gets one lookup at a time, so many domains at one slow
registry can still use up the time.

## Ingest queue age

Check backlog count and oldest queued message age for the primary ingest queue, not the dead-letter
queue. Check whether deliveries are retrying, the processor consumer is attached, and its bindings
can write D1 and read the archived payloads. Compare the queue view with the last
`ingest-queue-backlog-observed` snapshot. Only a valid snapshot with count zero and age zero
confirms an empty queue. With a positive count, zero age means the oldest message is less than a
second old. The rule uses the last valid snapshot in the last 20 minutes (four polls). A newer failed or malformed
read does not clear it or prove the age is still current. If there is no valid snapshot, a recent
`ingest-queue-backlog-failed` event identifies a failed read; an observation with invalid fields
points to encoding or projection. If neither event arrived, check the trigger and log export.
A data source error is separate from all three. Follow the
[dead-letter runbook](dead-letter-queue.md) if messages are moving there.

## Assessment completion stale

Check that there are active domains and that the daily schedule enqueued assessment work. Then
inspect coordinator alarm and lease failures and the latest `assessment-chunk-timing` outcome.
`completed=true` means the run and findings were committed, not that every check passed. This is a
fleet-wide signal. A manual assessment shares the same runner and can clear it; check scheduled
execution and per-domain freshness separately when investigating. A deployment with no active
domains should not treat this alert as evidence of a processor fault. Once results are flowing,
use [assessment result health](assessment-result-health.md) to check whether they are useful.

## Worker exception rate

Start with the Worker named by `service_name`, then compare the time window against the platform's
invocation statuses. The rule counts thrown operations observed by the direct OTLP wrapper, not
HTTP error responses or the number of error log lines. It uses the same sampled operation
population for both the numerator and denominator, and requires at least two sampled exceptions so
a single sampled throw on a low-volume Worker does not trigger a page. The wrapper samples 10% of
operations for logs. With no samples the rule does not raise a rate alert; that is not a measured
zero. Only the platform's invocation outcome can cover runtime terminations and handlers that do
not use the direct wrapper. Do not paste exception messages or request metadata into incident
reports.
