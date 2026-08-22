# Alert rule authority and D1 event bridge

Status: frozen architecture; the no-report rule remains blocked on the product semantics listed
below.

## Decision

D1 is the authoritative store for product alert rules and product alert history. The only
authoritative product path is:

1. An `alert_rule` row stores the durable, versioned rule artifact.
2. The processor's existing `alert-evaluation` coordinator lease runs the matching in-process
   evaluator against tenant-scoped D1 data.
3. `AlertEvaluationEngine` records evaluation cadence in `alert_rule_evaluation` and passes a firing
   signal to `AlertEventDispatcher`.
4. The dispatcher claims the event in the tenant coordinator, then uses `AlertRepository` to write
   D1 state before attempting delivery.
5. An immediate event writes `alert_event` and its immutable `alert_event_channel` obligations in one
   D1 batch. A digest event writes `alert_event`, the per-channel open `alert_digest`, and
   `alert_digest_member` membership in one D1 batch.
6. `alert_delivery_attempt` records a real channel attempt. It is never created merely because an
   event fired. Retry and digest delivery remain owned by `AlertMaintenanceProcessor` on the same
   coordinator path.

There is no external-evaluator-to-D1 bridge, callback endpoint, or second rule artifact. Building
one would add an unauthenticated or separately authenticated firing source, duplicate rule state,
and make self-hosted product alerts depend on an external observability service.

The definitions in `src/observability/alerts.ts` are operational observability definitions, not
product alert rules. They may continue to cover Worker-pipeline health, but an externally evaluated
firing is not evidence of a product alert event. `NO_REPORT_ALERT_TEMPLATE` and
`createNoReportAlert` are therefore a legacy, unprovisioned no-report description. They must not be
provisioned as the authoritative rule or used to satisfy product alert acceptance criteria. Once the
D1 no-report contract below is frozen and implemented, that duplicate external no-report definition
should be retired.

This decision preserves the existing domain contract: D1 owns that an event fired; the tenant
coordinator owns suppression; obligations and digest membership are snapshotted at event creation;
attempt rows prove that delivery was actually tried.

## Why no-report implementation is parked

The existing external function accepts two values for each concrete monitored domain: an opaque
domain key and an established interval in seconds. The opaque key exists to keep a domain out of
telemetry and must not become a second product identity; the D1 path already has the tenant-scoped
canonical domain. The established interval has no authoritative product-rule representation today:

- `alert_rule` is seeded once per shipped rule type and the authenticated API intentionally cannot
  create or delete rules. There is no frozen lifecycle for one no-report artifact per monitored
  domain, including onboarding, interval changes, deactivation, reactivation, or removal.
- `monitored_domain` and `ingest_address` do not store an expected report interval. A shared
  `alert_rule.config_json` can scope a rule to many domains but cannot represent different intervals
  for those domains.
- No contract says whether the absence clock is based on `report.received_at`, report coverage
  `period_end`, the ingest receipt metric, or another durable observation. It also does not say which
  report types reset the clock, how a domain with no historical report is aged, or whether an
  intentionally non-sending domain is excluded.
- The external severity is `warning`, while the product enum is `warn`; the product delivery mode
  and channels for this rule have not been frozen. A digest event with no channel is correctly
  rejected, and an attempt row cannot be fabricated without a real channel attempt.

Choosing any of those semantics in an evaluator or migration would create a new product contract,
not connect an existing one. No no-report evaluator, seed, provisioning hook, or test should be
added until the following resume conditions are satisfied.

## Required contract and root-owned schema work

The owner must freeze all of these together:

1. Rule cardinality and lifecycle: either one durable rule artifact per domain or one rule type with
   a separate durable per-domain parameter table, including the exact onboarding, update,
   deactivate, reactivate, and removal behaviour.
2. The canonical expected-interval field and its source. The current external definition accepts a
   whole number from 1 through 31,536,000 seconds; preserving a different range requires an explicit
   decision.
3. The clock: the exact stored timestamp which means "a report arrived", which report types and
   authenticity dispositions count, the start time when no report has ever arrived, and the boundary
   comparison at exactly one interval.
4. Applicability to `monitored_domain.intentionally_non_sending`, inactive domains, and addresses
   whose ingest lifecycle is inactive or removed.
5. The product rule type, event type, `warn` or other product severity, immediate or digest delivery,
   dedupe window, and required channel configuration.

After that amendment, root owns the next D1 migration number. The migration must durably represent
the selected per-domain interval/lifecycle, provision the no-report rule artifact without embedding
concrete domain identifiers in migration source, preserve existing rule IDs and history, and add any
uniqueness or foreign-key constraint needed to prevent duplicate live artifacts. No Wrangler binding
or new cron trigger is requested: the existing D1 binding and `alert-evaluation` coordinator lease
are the authoritative runtime route.

## Bounded implementation proof after the contract exists

The first implementation slice is deliberately delivery-free:

1. RED: against the applied schema, provision the frozen no-report artifact and an active synthetic
   domain whose last qualifying report is outside the frozen interval. Run the exported alert handler
   with a digest channel and assert one evaluation row, one `alert_event`, one immutable digest
   membership, and zero delivery attempts.
2. GREEN: add the D1 provider and evaluator, register it in the existing evaluator registry, and
   make the applied-schema test pass through the real handler, repository, and dispatcher.
3. Add boundary cases for exactly-at-interval, no historical report, non-applicable domain lifecycle,
   and a recent qualifying report. The frozen contract decides the expected result for each.
4. Keep delivery outside this slice. A local attempt row would require invoking a real or boundary
   delivery adapter; inserting one directly would falsely claim a channel was tried.

## Live proof plan

After root lands the migration, deploys the exact tested SHA, and configures a non-email channel:

1. Inventory the provisioned rule using an aggregate query grouped only by `rule_type`; do not print
   tenant IDs, domains, channel targets, or addresses.
2. Record the starting counts for no-report evaluations, events, digest memberships or immediate
   obligations, and attempts in a bounded timestamp window.
3. Apply the contract's bounded reversible induction to one domain, record the mutation time, and
   invoke or await the existing coordinator evaluation path.
4. Query `alert_rule_evaluation`, `alert_event`, and `alert_digest_member` or
   `alert_event_channel`, grouped by non-sensitive state and event type, to prove evaluation and
   firing. An external observability firing is not substitute evidence.
5. Allow the configured non-email channel to run, then query `alert_delivery_attempt` grouped by
   outcome and attempt number. The row, not the absence of an error, proves delivery was attempted.
6. Restore the induced value, run a later due evaluation, and prove the evaluation timestamp
   advanced without a new firing in the post-restoration window.
7. Retain the real event and pending/open digest state needed by notification-template proof, while
   keeping every evidence query free of monitored identifiers.
