---
kind: reference
reader: operator
---

# Alert rules and delivery channels

TrustHeader evaluates a fixed set of rule types against a tenant's stored reporting and assessment
history and dispatches matching events to operator-configured delivery channels. This page covers what
each rule type detects, what each delivery channel renders, and — the part that matters most for a
self-hosted deployment — how its target is approved before anything is ever sent to it. For the
frozen architectural record behind this design, see
[../design/alerting-authority.md](../design/alerting-authority.md).

## Rule types

Each rule type has one evaluator in `src/alerting/evaluators/`, which decides when it fires, and one
entry in `src/alerting/rule-catalogue.ts`, which holds its name, description, scope, extra settings,
the work that makes it run early, and the settings a new rule starts with. Each stored rule can be
tuned through its `threshold`, window and `parameters` fields.

Rules that adding a domain creates start turned off. The rules about received mail apply to the whole
tenant, except `inbound-spoof-observed`, which belongs to one monitored domain.

| Rule type (`ruleType`) | Detects | Compares against | Threshold defaults |
|---|---|---|---|
| `compliance-posture-regression` | A statistically significant drop in DMARC-aligned pass rate between two periods, or a drop in assessment score. | Baseline vs. comparison period, restricted to reporters present in both periods; a two-proportion z-test at the 95% confidence level (z ≥ 1.96) gates the alignment-rate signal. | `minimumDropPercentagePoints`: 10. `minimumComparedMessages`: 100 (evaluated messages required in both periods). |
| `failure-spike-delivery-health` | A statistically significant spike in authentication failure rate, or a registered TLS delivery failure with a positive count - with a certificate-expiry failure always taking severity `critical` over other TLS failure types. | A rolling baseline of daily failure-rate measurements vs. the current comparison period; same z ≥ 1.96 significance gate. | `minimumBaselineDays`: 7. `minimumSpikePercentagePoints`: 5. `minimumComparedMessages`: 100. |
| `dns-drift-policy-downgrade` | An unattributed change to a policy-relevant DNS record (`dmarc`, `spf`, `dkim`, `mx`, `mta-sts`, `tls-rpt`) between two consecutive stored DNS snapshots for a domain. | The two most recent domain DNS snapshots; a change already matched to a recorded `domain_change` row in the same window is treated as attributed and excluded. | Domain-scoped; no separate numeric threshold — every unattributed drift in a tracked record kind is a candidate. |
| `new-sender` | A source IP sending at meaningful volume for a domain that has not sent before, and is not **authorized**, muted, or already seen inside the comparison window. | Messages from that source in the comparison window against message-count and prior-observation state. | `threshold` (volume floor): 5 messages. `comparisonWindowDays`: 1. |
| `no-report` | No qualifying report received for an active, non-intentionally-non-sending domain within the expected reporting interval. | The domain's report-expectation start time and its most recent qualifying report receipt. | `DEFAULT_EXPECTED_REPORT_INTERVAL_SECONDS`: 86,400 (24 hours); bounded between 1 second and 31,536,000 seconds (365 days). |
| `ingest-pipeline-health` | A spike in unknown-payload ingest volume for the whole tenant (not domain-scoped). | A comparison-window daily rate against a baseline-window daily rate, gated by a minimum comparison-window count and a spike multiplier. | `defaultBaselineWindowDays`: 7. `defaultComparisonWindowDays`: 1. `defaultSpikeMultiplier`: 2×. `minimumBaselineWindowDays` (floor on a configured baseline): 3. |
| `ingest-pipeline-quiet` | No reports arriving by mail for the whole tenant. While it fires, `no-report` alerts are held back. | The latest report received by mail against the earliest deadline of the active domains that send mail. | Uses the `no-report` interval of each domain. |
| `lookalike` | A certificate for a name that looks like the domain, where the name also has live DNS records. | Stored findings that have not expired or been dismissed. | Every such finding. |
| `bimi-expiry` | A BIMI mark certificate that is about to expire. | The expiry date of the hosted certificate and of the one the last assessment saw. | 30, 14 and 7 days left. |
| `registration-change` | A change to the registration of the domain, or a registration that is about to expire. | The latest registration lookup. | `expiryWarningDays`: 30. |
| `dependency-failure` | A DNS dependency of the domain's mail that has failed, or that stayed unreachable after a retry. | The stored state of each dependency. | Every such change. |
| `lockdown-drift` | A domain that should send no mail whose protective records have changed, or that is seen sending. | The published records against the lockdown records, and the messages seen in reports. | Any difference, or any message. |
| `dkim-selector-health` | A DKIM selector whose key changed, was retired or was revoked, a short key or one in test mode, or a key that is due for rotation. | The stored history of each selector. | Changes in the last 30 days. RSA keys of 1,024 bits or fewer. Keys unchanged for 180 days, `critical` at 365. |
| `mx-tls-expiry` | A mail server certificate that is about to expire. | The expiry dates that the last assessment saw. | 30 and 14 days left, `critical` at 7. |
| `spf-budget-exhausted` | An SPF record that uses all of its DNS lookups. | The lookup count from the last assessment. | 10 lookups, `critical` above 10. |
| `inbound-spoof-observed` | A received message that claims to come from the monitored domain and failed DMARC. | Each message copied to a receiving channel. | `threshold`: 1. |
| `correspondent-posture-regression` | A drop in the email security score of a domain that writes to you. | The latest score against the one before it. | `threshold`: 10 points. |
| `lookalike-correspondent-observed` | A received message from a domain that looks like one of yours. | Each message copied to a receiving channel. | `threshold`: 1. |
| `first-contact-surge` | A spike in mail from new senders at one receiving channel. See [Spike in mail from new senders](#spike-in-mail-from-new-senders). | The number of new senders in a UTC day against the usual number for that receiving channel. | `threshold`: 5 new senders. |
| `reply-to-mismatch` | A received message whose Reply-To address uses a different domain from its sender. | Each message copied to a receiving channel. | `threshold`: 1. |

Failure-spike evaluation continues for DMARC when TLS evaluation is unavailable. Any resulting event
includes `tlsEvaluationUnavailable: true` in its detail. TLS event detail lists at most 100 MX hosts;
`mxHostsTruncated: true` means further hosts were omitted. For certificate-expiry events, the list
contains hosts associated with expiry failures.

### Alerts about one received message

`inbound-spoof-observed`, `lookalike-correspondent-observed` and `reply-to-mismatch` alert once for each
message and rule. The same message never alerts again, whatever the rule's repeat window, also when
delivery of the alert failed after its tries. A new message alerts, also from the same sender. The record
of this is the alert history.

Each run of a rule takes at most 50 messages that it has not alerted on, the most recently received
first. A message outside the 50 most recently received is still taken for 7 days after it was received,
so one that was stored late, or that came in a burst, alerts on a later run. A message that is both older
than 7 days and behind 50 newer ones does not alert.

### Alerts about a sender's security score

`correspondent-posture-regression` alerts once for each regression and rule. A regression is one
assessment that finds a lower score than the one before it. While the posture stays the same the rule
does not alert again, whatever its repeat window, also when delivery of the alert failed after its tries.
It alerts again when the score drops further, and when the score recovers and then drops again. A digest
lists each regression once. The record of this is the alert history.

### Spike in mail from new senders

A new sender is a sender address with no earlier message in the stored evidence of any receiving
channel. `first-contact-surge` counts new senders for each receiving channel and UTC day. It fires when
the count reaches all of these:

- 5 new senders.
- Three times the daily average for that receiving channel. The average covers the days with mail in
  the 7 days before.
- The rule's `threshold`. A threshold below 5 has no effect.

The rule stays quiet until the receiving channel has had mail on at least 4 of those 7 days. On a new
domain every sender is new, so there is nothing to compare with. The wait starts again when the settings
of the receiving channel's route are saved. If `INBOUND_EVIDENCE_RETENTION_DAYS` is below 4, the rule
never fires.

Each receiving channel alerts at most once for each UTC day with the default 24-hour repeat window. The
signal names one of the new senders, and its count keeps rising while the spike lasts. Copies read
through the mailbox API carry no sender address key, so they do not count.

## Delivery channel types

Four delivery channel kinds exist (`AlertChannelKind`, `src/api/alerts.ts:27`): `email`, `webhook`, `slack`,
`teams`.

- **`email`** renders a subject, HTML body, and plain-text body via `renderAlertDispatchEmail()`
  (`src/alerting/email-templates.ts`), sent through the configured Email binding to the delivery channel's
  stored target address.
- **`webhook`** posts a generic signed JSON payload built from the stable, key-sorted JSON encoding
  (`stableJson()`, `src/alerting/channels/signature.ts`).
- **`slack`** posts a Slack Block Kit payload — a header, section fields, and an optional link button
  — built by `renderSlackAlert()` (`src/alerting/channels/slack.ts`).
- **`teams`** posts an equivalent card payload for Microsoft Teams, built by `renderTeamsAlert()`
  (`src/alerting/channels/teams.ts`).

The console can add, test and remove delivery channels. To pause or resume one, change its
destination, or replace its webhook headers, use the operator-only update in the
[API reference](../api/openapi-v1.json). These updates retain rule assignments and delivery history.
After you test a delivery channel, its card shows whether the test notification was delivered or
failed, with the HTTP status and detail when available.
Changing a destination clears its latest delivery outcome and, for a webhook, clears its old custom
headers unless you provide replacements. Header values are write-only. Approve a replacement external
host before updating or resuming its delivery channel.

An enabled `no-report` rule needs at least one assigned, enabled delivery channel. Enable another
assigned delivery channel before pausing or removing the last enabled one, or disable the rule first.
Removing a delivery channel detaches it from its rules.

## Target approval

This is the security-critical mechanism in alerting: **whether a delivery channel is allowed to be
delivered to at all.**

Approval is a private, operator-controlled allowlist of exact HTTPS hostnames, resolved by
`resolveApprovedAlertChannelHosts()` (`src/alerting/channels/approval.ts:15`) from a Secrets Store
binding named `ALERT_CHANNEL_APPROVED_HOSTS_STORE`, holding a secret named
`ALERT_CHANNEL_APPROVED_HOSTS`. **Approved hostnames and recipient addresses must never be written
into repository material** — a value belongs only in the operator's own Secrets Store, never in a
config file, a doc, or a test fixture.

The resolver fails closed in every direction:

- **A missing configuration is a hard failure.** The secret is resolved with `required: true`; if
  neither the Secrets Store binding nor a fallback value is available, resolution throws rather than
  falling through to an unapproved-but-permissive default.
- **A malformed configuration is a hard failure.** The stored value must parse as a JSON array of
  distinct, normalized exact hostnames (`parseApprovedAlertChannelHosts()`,
  `src/alerting/channels/approval.ts:41`); anything else — invalid JSON, a non-array, a duplicate
  entry, an entry that doesn't validate as a bare hostname — is rejected outright, not partially
  accepted.
- **An empty allowlist is valid configuration**, and it means exactly what it looks like: every
  external (non-email) delivery channel is disabled, while existing delivery channel rows, delivery history, and event
  records are all preserved. Disabling delivery is never destructive.

The app resolves alert host approval and webhook signing settings for alert API requests. If either
resolution fails, those requests return a configuration error; unrelated API routes do not
resolve these settings as part of alert setup.

`isApprovedAlertChannelTarget()` (`src/alerting/channels/approval.ts:64`) is the actual gate applied
at delivery time: `email` targets are approved unconditionally (email delivery is constrained
instead by the configured Email binding's own destination allowlist), while `webhook`, `slack`, and
`teams` targets must have their exact lowercased hostname present in the resolved set.

**An unapproved target is a permanent, non-retryable delivery failure**, not a silent skip.
`createAlertChannelDelivery().deliver()` checks approval before attempting delivery
(`src/alerting/channels.ts`) and, on failure, returns a `permanent` outcome with detail
`"Delivery channel {channelId} has an unsafe target."` — the same permanent-failure path used for a
delivery channel that does not exist or has been disabled. A permanent failure is recorded and does not get retried; the
distinction between a permanent and a retryable failure exists precisely so an unapproved target does
not get treated as a transient problem worth retrying.

## Payload signing is a different mechanism, for a different purpose

The webhook delivery channel separately signs its payload with an HMAC-SHA256 signature
(`signWebhookPayload()`, `src/alerting/channels/signature.ts:8`), sent as the
`x-trustheader-signature` header over the stable JSON encoding of the payload. **Signing authenticates
the sender to the receiving endpoint — it proves the payload came from this TrustHeader deployment and
was not tampered with in transit. It plays no part in deciding whether a target is approved to
receive alerts at all.** Approval happens first, at the exact-hostname allowlist described above, and
is what decides whether delivery is attempted; signing happens only once a delivery to an
already-approved target is actually sent. A signed payload to an unapproved host is never produced,
because the approval check runs first and returns a permanent failure before any request is built.
Slack and Teams deliveries are not signed at all — their authenticity relies on the target webhook URL
itself being a shared secret, which is exactly why those targets go through the same approval
allowlist as a generic webhook.

## Rate limiting

Chat delivery (Slack and Teams) is rate-limited at two layers, and only the second is authoritative.

- **A per-isolate in-memory limiter** (`createChannelRateLimiter()`,
  `src/alerting/channels/rate-limit.ts:18`) defaults to 10 deliveries per 60-second window per
  delivery channel key, tracked in a bounded map (at most 256 tracked windows, oldest evicted first). This is
  explicitly a local optimization — a hot isolate's own damper — and is checked and committed
  only *around* the durable reservation below, never in place of it.
- **A durable per-tenant ceiling**, reserved via `ChatChannelCeiling.reserve()`
  (`src/alerting/channels/channel-ceiling.ts`), backed by the same tenant-scoped coordinator used
  elsewhere for claim/confirm/release semantics. This is the real authority: delivery reserves a slot
  from the durable coordinator first, and only commits the local in-memory limiter's state *after*
  that durable reservation is confirmed (`reserveChatSlot()`, `src/alerting/channels.ts`) — a
  confirm-before-send sequence, not a fire-and-hope one.

**An unconfigured durable ceiling is a permanent delivery failure, not a fallback to the local
limiter.** If no `ChatChannelCeiling` was supplied at all, `reserveChatSlot()` returns
`"unconfigured"`, and the delivery path turns that into a `permanent` outcome with detail naming the
delivery channel kind and stating plainly that notifications are disabled because the durable rate ceiling is
not configured (`withheld()`, `src/alerting/channels.ts`). Retrying later would not help, so this is
the only permanent case.

**A deferral does not use up a try.** When the ceiling declines a reservation, or cannot be reached,
the destination was never contacted. The delivery returns `deferred`, nothing is written to the
delivery log, and the alert is tried again 61 seconds later. An hour after an event was raised, or a
digest was closed, further deferrals are recorded as retryable failures and count as tries, so that a
channel that stays blocked still ends. A delivery channel test makes one attempt and records a deferral as a
retryable failure.

## Tries and retries

An interrupted alert evaluation resumes its saved progress after its lease expires. After three
consecutive failed or interrupted coordinator attempts, the pending batch is discarded and
`coordinator-evaluation-discarded` is logged; evaluation waits for a later wake. Check the processor
logs and repair the cause if this occurs. Delivery attempt receipts help avoid sending the same
attempt again when recording its result is interrupted.

`src/alerting/delivery-attempt.ts` decides what follows every attempt: the first try of an event, its
retries and digests. An event or digest gets three tries per delivery channel. The second follows 5
seconds after the first and the third 10 seconds after the second, or 61 seconds in both cases when
the failure was a rate limit. A permanent failure is not retried. An event stays `pending` while one
of its delivery channels is, unless another has delivered it.
