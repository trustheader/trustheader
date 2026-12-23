# Registration-change evidence

Use this runbook only to prove a real registration transition for `MSS-0308`.
It is not a way to generate one. Do not alter a monitored domain's registration,
write `registration_state`, insert an alert event, invoke an evaluator directly,
or hand-run the scheduler. Those actions would invalidate the proof.

## Exact unpark condition

Unpark the transition criterion only when all of the following are available in
one bounded, later observation window:

1. Migration `0056` is deployed, and a genuine processor cron has completed a
   full registration refresh for the tenant. Every active monitored domain must
   have a fresh `observed` result; `unavailable`, `skipped`, and missing results
   are not coverage and do not satisfy this condition.
2. The target already has a persisted baseline from an earlier genuine scheduled
   refresh. Its later, genuine scheduled refresh obtains a different
   registration state from its authoritative RDAP service. The stored
   `changed_fields_json` contains at least one of `expires-at`, `lock-codes`,
   `nameservers`, `registrant-handle`, or `delegation-signed`; it is not merely
   `["initial-observation"]`.
3. The domain-scoped `registration-change` rule is enabled for that target with
   its configured delivery channel before the post-change alert-evaluation run.
   The alert-evaluation run occurs after the later registration observation and
   creates an immutable `registration-change` event whose key matches that
   observation.
4. The transcript ties the processor completion log, the two read-only D1
   queries below, and the alert-evaluation result to the same deployed source
   revision and UTC window. It records only counts, timestamps, result states,
   and field names outside protected operator evidence.

The registration change may be an actual external registrar or registry change,
but it must be observed through the normal authoritative-RDAP scheduled path.
Do not substitute a test fixture, replay, database edit, manually invoked
handler, or a change fabricated by this application.

## Why two observations are necessary

`registration_state` stores the current projection, not a history table. Its
`changed_fields_json` is the persisted result of comparing the new state with
the immediately preceding state, but the preceding values are overwritten.
Therefore a later database query alone cannot establish the whole transition.
Protected operator evidence must retain the pre-window read and the post-window
read, while repository records retain only their shape and timing.

## Read-only evidence queries

Run these only from the neutral-cwd, explicit-config production procedure in
[Production Wrangler configuration path](../docs/runbooks/production-deploy-config.md). Bind
`<tenant-id>`, `<target-domain>`, `<window-start>`, and `<window-end>` outside
the repository. Do not save raw result rows, identifiers, RDAP URLs, registrant
handles, or configuration values in Git, the tracker, test fixtures, or a wave
report.

Before the genuine scheduled refresh, record the target's existing
`observed_at` and `changed_fields_json` in protected operator evidence. After
the processor completion has been observed, use this aggregate query to prove
that the completed window covered the entire active portfolio. A row whose
latest outcome is `unavailable` or `skipped` is deliberately not counted as an
observation, even if an older `registration_state` row still exists.

```sql
WITH active AS (
  SELECT tenant_id, domain
  FROM monitored_domain
  WHERE tenant_id = :tenant_id AND is_active = 1
), refresh_evidence AS (
  SELECT tenant_id, domain, 'observed' AS outcome, observed_at AS at
  FROM registration_state
  WHERE tenant_id = :tenant_id
    AND observed_at >= :window_start AND observed_at <= :window_end
  UNION ALL
  SELECT tenant_id, domain, outcome, recorded_at AS at
  FROM registration_refresh_outcome
  WHERE tenant_id = :tenant_id
    AND recorded_at >= :window_start AND recorded_at <= :window_end
), latest AS (
  SELECT
    tenant_id,
    domain,
    outcome,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, domain
      ORDER BY at DESC,
        CASE outcome WHEN 'observed' THEN 0 ELSE 1 END
    ) AS ordinal
  FROM refresh_evidence
)
SELECT
  COUNT(*) AS active_domain_count,
  SUM(CASE WHEN latest.outcome = 'observed' THEN 1 ELSE 0 END) AS observed_count,
  SUM(CASE WHEN latest.outcome = 'unavailable' THEN 1 ELSE 0 END) AS unavailable_count,
  SUM(CASE WHEN latest.outcome = 'skipped' THEN 1 ELSE 0 END) AS skipped_count,
  SUM(CASE WHEN latest.domain IS NULL THEN 1 ELSE 0 END) AS missing_count
FROM active
LEFT JOIN latest
  ON latest.tenant_id = active.tenant_id
 AND latest.domain = active.domain
 AND latest.ordinal = 1;
```

The only acceptable coverage result is `observed_count = active_domain_count`
with the other three counts zero. A partial, unavailable, skipped, or missing
result leaves both the coverage and transition criteria open.

After the coordinator has completed a later alert-evaluation run, use this
targeted query. It returns no domain, tenant, event key, registrant value, or
RDAP URL; the bound target is held only in the operator command environment.

```sql
SELECT
  state.observed_at AS transition_observed_at,
  state.changed_fields_json,
  evaluation.last_evaluated_at,
  CASE WHEN event.id IS NULL THEN 0 ELSE 1 END AS matching_event_present,
  event.created_at AS event_created_at,
  event.delivery_state
FROM registration_state AS state
INNER JOIN alert_rule AS rule
  ON rule.tenant_id = state.tenant_id
 AND rule.subject_domain = state.domain
 AND rule.rule_type = 'registration-change'
LEFT JOIN alert_rule_evaluation AS evaluation
  ON evaluation.tenant_id = rule.tenant_id
 AND evaluation.alert_rule_id = rule.id
 AND evaluation.scope_kind = 'domain'
 AND evaluation.domain = state.domain
LEFT JOIN alert_event AS event
  ON event.tenant_id = rule.tenant_id
 AND event.alert_rule_id = rule.id
 AND event.domain = state.domain
 AND event.event_type = 'registration-change'
 AND event.event_key =
   'registration-change:' || state.domain || ':' || state.observed_at
WHERE state.tenant_id = :tenant_id
  AND state.domain = :target_domain
  AND rule.is_enabled = 1
  AND state.observed_at >= :window_start
  AND state.observed_at <= :window_end;
```

Accept this query only when the protected pre-window read predates
`transition_observed_at`, `changed_fields_json` is a valid non-initial field
set, `last_evaluated_at >= transition_observed_at`, and
`matching_event_present = 1`. The event's delivery state records dispatch
progress but is not a substitute for the event itself; `MSS-0308` AC2 requires
the existing engine to create the alert event.

## Evidence layer and current boundary

Focused coverage proves that the evaluator suppresses an initial observation
and emits a `registration-change` signal for a non-initial change. It does not
prove that an authoritative RDAP response changed, that a scheduled refresh
persisted the change, or that an enabled production rule created an event.

No such transition is authorised for this wave: the registration-change rule
remains disabled, and no genuine external registration change is available.
`MSS-0308` AC2 therefore remains open until the unpark condition and both
read-only evidence queries are satisfied in a later live window.
