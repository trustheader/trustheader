---
kind: design
reader: contributor
design_status: built
---

# Alert rule authority and D1 event bridge

This page records a design. For how it works today, see
[Alert rules and delivery channels](../alerting/rules-and-channels.md).

Status: implemented. The frozen architecture and per-domain no-report product semantics below are
wired in D1, the processor alert evaluator (`src/alerting/evaluators/no-report.ts`), the domain
lifecycle and the authenticated console. The sections below remain the authoritative contract record.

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
6. `alert_delivery_attempt` records a real delivery channel attempt. It is never created merely because an
   event fired. Retry and digest delivery remain owned by `AlertMaintenanceProcessor` on the same
   coordinator path. `src/alerting/delivery-attempt.ts` decides what follows each attempt for both.

There is no external-evaluator-to-D1 bridge, callback endpoint, or second rule artifact. Building
one would add an unauthenticated or separately authenticated firing source, duplicate rule state,
and make self-hosted product alerts depend on an external observability service.

The definitions in `src/observability/alerts.ts` are operational observability definitions, not
product alert rules. They may continue to cover Worker-pipeline health, but an externally evaluated
firing is not evidence of a product alert event. D1 owns per-domain no-report alerting; the legacy
`NO_REPORT_ALERT_TEMPLATE` and `createNoReportAlert` exports are retired and removed from the
codebase, and Grafana provisioning excludes product alert rules and cannot satisfy product alert
acceptance criteria.

This decision preserves the existing domain contract: D1 owns that an event fired; the tenant
coordinator owns suppression; obligations and digest membership are snapshotted at event creation;
attempt rows prove that delivery was actually tried.

## No-report product contract

The five decisions below are one contract. Implementations must not take only the convenient parts.

### 1. Rule cardinality and lifecycle

There is exactly one retained `alert_rule` row with `rule_type = 'no-report'` for each tenant and
canonical policy domain. This is deliberately per domain rather than one tenant-wide rule: the
expected interval is a property of one reporting domain, and putting a domain-to-interval map in
`parameters` would exceed the frozen scalar configuration shape and create a second artifact.

The rule identity is a new nullable `alert_rule.subject_domain` column. It is null for the five
existing tenant-wide/catalogue rules and non-null for `no-report`. A partial unique index on
`(tenant_id, rule_type, subject_domain) WHERE subject_domain IS NOT NULL` makes reconciliation
idempotent. It deliberately has no foreign key to `monitored_domain`: removal must not delete the
rule that existing `alert_event` history references.

- **Onboard:** the monitored-domain insert and idempotent no-report-rule insert are one D1 batch.
  The rule stores `scope: [domain]` and the complete explicit default config below. It starts
  disabled with no delivery channels: provisioning cannot choose an operator-owned destination, and the
  dispatcher rejects an empty obligation set. Attaching at least one delivery channel and enabling the rule
  are therefore explicit operator actions.
- **Update:** ingest-mode/address changes keep the rule ID and config. An interval, delivery channel,
  severity, delivery, suppression, or enabled-state change updates that same row through the
  existing authenticated rule PATCH. For this rule, `scope` is immutable and must remain the
  singleton `subject_domain`; otherwise the durable identity and evaluated subject would disagree.
- **Deactivate:** retain the row, config, evaluation history, events, digests, and operator-selected
  `is_enabled`; exclude the domain from evaluation while inactive.
- **Reactivate:** retain the same rule and operator configuration, set the domain's freshness epoch
  to the reactivation instant, and resume evaluation. Resetting the epoch prevents reports from
  before a deliberate inactive period making the reactivated feed appear current or immediately
  stale.
- **Remove:** retain the rule and history but make it inapplicable because no monitored-domain row
  exists. Re-adding the same tenant/domain reconciles the retained row instead of creating a second
  rule, preserves operator tuning, and starts a new freshness epoch.

These choices preserve stable rule IDs and history, make every lifecycle operation retry-safe, and
avoid overloading `is_enabled`: that field remains the operator's alert preference, not a shadow of
domain lifecycle.

### 2. Expected interval

The authoritative field is the scalar
`alert_rule.config_json.parameters.expectedReportIntervalSeconds`. It is a whole number from 1
through 31,536,000 inclusive, preserving the already validated external range. The default is
86,400 seconds because the product's initial contract is a daily periodic-report expectation; an
operator with a different established cadence changes the stored rule.

The provisioning config also stores `evaluationIntervalSeconds: 3600`; this controls how often the
condition may be checked and is not the expected report interval. Every provisioned or backfilled
row stores `expectedReportIntervalSeconds` explicitly. The evaluator never supplies a hidden runtime
default for a missing or invalid stored value: such a row is an evaluation error/skipped condition,
never a pass. Defaults therefore affect creation/backfill only, while `config_json` remains the
complete durable artifact thereafter.

### 3. Qualifying durable receipt and interval boundary

The freshness timestamp is `report.received_at`, scoped by tenant and exact
`report.policy_domain`. `period_end` is reporter-declared coverage and may be old or future-dated;
`ingest_receipt_event` has no policy-domain identity; neither can be authoritative here.

A receipt qualifies only when `report_type = 'dmarc-aggregate'` and
`authenticity_effective_disposition = 'include'`. TLS-RPT is a different reporting service and
DMARC failure reports are event-driven; neither can make a quiet DMARC aggregate feed look healthy.
Unknown/unparsed input has no `report` row and cannot reset the clock.

Rows whose recorded provenance is `operator-upload` do not qualify. A manual import does not prove
the live receipt path is flowing. More importantly, zero-match, multiple-match, malformed, timeout,
unavailable, and otherwise unverified SMTP activity remain excluded exactly as MSS-0197 requires.
Letting one of those rows reset freshness would allow forged mail, or an unavailable authentication
source, to silence the alert. A qualifying row therefore proves both durable receipt and admission
through the existing authenticity boundary; a skipped authenticity decision is never a pass.

Add `monitored_domain.report_expectation_started_at TEXT`. On first onboarding and re-add it equals
`added_at`; on inactive-to-active transition it becomes the reactivation instant. The absence anchor
is the later of this epoch and the latest qualifying `received_at` at or after it. With no qualifying
row, the epoch is the anchor.

The rule fires when `now >= anchor + expectedReportIntervalSeconds`. Equality is the exact due
boundary, matching the evaluation engine's existing inclusive due semantics; deferring it until a
later hourly evaluation would silently extend the configured interval. In SQL terms the latest
qualifying receipt is recent only when `received_at > now - interval`; the absence condition uses
`<=`. Invalid timestamps make the evaluation error/skipped and never pass or fire.

### 4. Applicability

A no-report rule is applicable only when all of these are true at evaluation time:

- its retained `monitored_domain` exists and `is_active = 1`;
- `intentionally_non_sending` is not `1` (`0` and legacy/undecided null remain applicable); and
- the current address-directory identity for the domain is `active`.

An intentionally non-sending domain has no reporting cadence to enforce. Inactive domains and
inactive/removed addresses deliberately reject attribution, so alerting on their resulting silence
would report an operator-selected state as a fault. A missing or contradictory active-address row
for an otherwise applicable domain is an evaluation error/skipped condition, not a pass and not a
fabricated no-report event. A removed domain is absent from the active-domain enumeration and its
retained rule is not evaluated.

### 5. Event, delivery, dedupe, and delivery channels

The canonical provisioned configuration is:

- `rule_type`: `no-report`;
- evaluator signal `event_type`: `no-report`;
- `parameters.severity`: `warn`;
- `delivery`: `digest`;
- `threshold`: `1`, with the evaluator returning `1` only for the inclusive due absence condition;
- `evaluationIntervalSeconds`: `3600`;
- `dedupeWindowSeconds`: `86400`;
- `channelIds`: empty until the operator explicitly attaches delivery channels;
- `is_enabled`: `0` on creation/backfill.

`warn` reflects degraded reporting visibility rather than a demonstrated policy compromise, and the
daily digest is the frozen default for `warn`. The existing rule PATCH may make an explicit stored
severity or delivery override; delivery is never inferred from a later delivery channel change. No delivery channel is
auto-attached because delivery channel targets are operator-owned credentials and provisioning must not
create surprise sends. Enabling a no-report rule without an enabled delivery channel, or removing or
pausing its last enabled delivery channel while it is enabled, is rejected. This follows the applied dispatcher contract: both immediate
obligations and digest membership require a non-empty frozen delivery channel set. It avoids fabricating an
event the product never had any means to deliver.

The event key is the section 10.4 standard
`${alertRuleId}:${domain}:no-report`. A receipt or reactivation does not rewrite suppression
identity. The 86,400-second window bounds repeat notifications for the same condition on the same
subject; a second episode inside that window is intentionally suppressed, while one after it is a
new claim. No rule-specific exception is needed.

One firing cannot honestly be both `immediate` and `digest`; the frozen delivery model snapshots one
mode and one membership set at event creation. The end-to-end proof therefore uses real existing
surfaces rather than inserting state:

1. Attach two configured non-email delivery channels to the disabled rule: one bounded working delivery channel and
   one bounded delivery channel that returns a retryable failure, then enable the rule. Invoke the working
   delivery channel's existing test route to create an immediate real attempt with both parent IDs null,
   exactly as section 11.4 step 10 defines. This attempt proves the delivery channel but does not by itself
   prove alert-event delivery.
2. Induce one genuine no-report episode and run the coordinator after the daily freeze boundary.
   The event is atomically enrolled into one open digest per delivery channel; maintenance freezes and
   attempts both. The working digest's attached attempt proves delivery of the real alert, while the
   retryable delivery channel's attached attempt leaves its digest genuinely `pending` until its scheduled
   retry. Query that state before the retry; it is point-in-time evidence, not a promise that a
   pending retry remains pending forever.

This produces immediate-attempt evidence, real event-to-digest delivery evidence, and one honest
pending digest without synthesising an event, attempt, membership, or state. The normal retry alarm
must remain enabled; pausing it merely to preserve `pending` would violate the digest lifecycle.

## Restoration semantics

The bounded induction uses a synthetic `.invalid` monitored domain and synthetic active address in
the existing production tenant. It never changes a real monitored domain, report, or address. Root
records the aggregate starting counts, creates the synthetic domain through the same repository
lifecycle used by the product, attaches the two bounded proof delivery channels, enables the rule, and lets
the real epoch cross the inclusive interval boundary. It does not backdate or insert a `report` or
write an event directly.

After the coordinator has evaluated, fired, and produced the required real delivery channel evidence, root
disables the rule, removes the synthetic monitored domain and address through the same lifecycle,
and proves all three:

1. the synthetic monitored-domain and address counts are zero;
2. the retained no-report rule is disabled and inapplicable because its monitored domain is absent;
   and
3. no new `no-report` event was created in the post-restoration window.

The event, claim, attempts, immutable channel/digest memberships, and digest lifecycle are history
and are never deleted as "cleanup". Disabling the retained rule does not rewrite those snapshots. A
proof delivery channel named by a pending digest remains available until that digest reaches a normal terminal
state; deleting it to manufacture or preserve a result is not restoration.

## Root-owned schema work

Root owns the next migration number. The smallest additive schema change is
`alert_rule.subject_domain`, its partial unique index, and
`monitored_domain.report_expectation_started_at`. The migration backfills the freshness epoch from
`added_at` and provisions missing no-report rows with `INSERT ... SELECT` from existing monitored
domains, so migration source embeds no concrete domain or tenant identifier. It preserves all
existing rule IDs and alert history. No Wrangler binding, cron, external evaluator bridge, callback,
or new engine is required.

## Implementation consumers and one-file ownership

The implementation phase should assign these files to one owner each:

- root-owned next migration: add/backfill both columns, add the partial unique index, and provision
  rules with data-derived `INSERT ... SELECT`;
- `src/data/domains.ts`: atomically reconcile the rule on insert/re-add, advance the freshness epoch
  on reactivation, and leave the retained rule untouched on deactivate/removal;
- `src/api/domains.ts`: preserve the existing mutation ordering while exposing the resulting domain
  state; no second provisioning path;
- `src/shared/types.ts`: add the nullable/applied-schema monitored-domain freshness field;
- `src/alerting/repository.ts`: carry `subject_domain` with the rule and preserve tenant-first reads;
- `src/api/alert-store.ts`: reject a no-report scope that differs from its subject and validate the
  stored expected interval on PATCH;
- new `src/alerting/evaluators/no-report.ts`: own applicability, the receipt query, inclusive due
  boundary, standard event key, and rule-specific config validation;
- `src/coordination/handlers.ts`: register that evaluator in the existing registry only;
- `src/client/alerts.jsx`: present the per-domain rule and interval through the existing rule API;
- focused migration, domain-lifecycle, evaluator, API, coordinator/applied-schema, and client tests,
  each kept with its corresponding implementation owner.

`src/alerting/engine.ts`, `src/alerting/maintenance.ts`, `src/coordination/tenant-coordinator.ts`,
`wrangler.jsonc`, and the external observability definitions are frozen consumers, not redesign
targets. Change them only if implementation evidence demonstrates a contradiction with this record.

## Bounded implementation proof after the contract exists

The first implementation slice is deliberately delivery-free:

1. RED: against the applied schema, provision the frozen no-report artifact and an active synthetic
   domain whose last qualifying report is outside the frozen interval. Run the exported alert handler
   with a digest delivery channel and assert one evaluation row, one `alert_event`, one immutable digest
   membership, and zero delivery attempts.
2. GREEN: add the D1 provider and evaluator, register it in the existing evaluator registry, and
   make the applied-schema test pass through the real handler, repository, and dispatcher.
3. Add boundary cases for exactly-at-interval, no historical report, reactivation, every
   non-applicable lifecycle, an inactive/missing address, a recent qualifying aggregate, TLS-RPT, a
   failure report, an operator upload, and every authenticity disposition on an SMTP-origin
   aggregate report.
4. Keep delivery outside this slice. A local attempt row would require invoking a real or boundary
   delivery adapter; inserting one directly would falsely claim a delivery channel was tried.

## Live proof plan

After root lands the migration, deploys the exact tested SHA, and configures the two bounded
non-email proof delivery channels:

1. Inventory the provisioned rule using an aggregate query grouped only by `rule_type`; do not print
   tenant IDs, domains, delivery channel targets, or addresses.
2. Record the starting counts for no-report evaluations, events, digest memberships or immediate
   obligations, and attempts in a bounded timestamp window.
3. Record and apply the contract's synthetic-domain bounded induction, record each mutation time,
   and invoke or await the existing coordinator evaluation path.
4. Query `alert_rule_evaluation`, `alert_event`, and `alert_digest_member` or
   `alert_event_channel`, grouped by non-sensitive state and event type, to prove evaluation and
   firing. An external observability firing is not substitute evidence.
5. Run the delivery channel test and digest lifecycle exactly as section 5 specifies. Query
   `alert_delivery_attempt` grouped by parent kind, outcome, and attempt number, and query digests by
   state. The attached delivered attempt proves real-alert delivery; the test attempt alone does not.
6. Disable the rule, remove the synthetic domain/address, run a later due evaluation, and prove the
   three restoration conditions above.
7. Retain the real event and the honestly pending digest needed by notification-template proof,
   accepting that the normal retry alarm may advance it. Keep every evidence query free of monitored
   identifiers.
