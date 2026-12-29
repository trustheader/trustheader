---
kind: explanation
reader: operator
---

# Inbound mail analysis

Inbound analysis is an opt-in way to see authentication results and sender-domain posture from
copies of mail your organisation receives. The authenticated app exposes these views:

- **Inventory and evidence:** open **Inbound analysis** (`/inbound`, `src/client/inbound.jsx`)
  for the correspondent inventory. Select a sender domain to open its
  header-derived evidence (`src/client/inbound-correspondent.jsx`).
- **Posture:** read the DNS posture summaries through the authenticated
  inbound posture endpoint (`GET /api/v1/inbound/posture`, `src/api/modules/inbound-posture.ts`).
  These summaries are separate from the inbound verdict-quality score.
- **Signals:** open the **Inbound signals** view (`/inbound/signals`, `src/client/inbound-signals.jsx`)
  for observed signals with receiving-channel and evidence-quality labels.
- **Verdict-quality score:** see **Verdict quality** in the inventory or a correspondent's detail.
  It shows receiving channel states, exclusions, the eligible-observation rate and the tenant score when
  available. See [how the score is calculated](#when-inbound-verdicts-are-not-assessable).

It is not a mail filter. It does not inspect message content, inject banners, move or delete mail,
write to mailboxes, or take a pre-delivery or post-delivery action. It does not prove who controls an
observed sender domain. A correspondent is a domain seen in inbound flow, not an authenticated
identity or an ownership claim.

Ingest requires `INBOUND_ANALYSIS_ENABLED` and an enabled receiving channel. Before enabling one in
**Inbound setup** (`/inbound/setup`), review the [privacy boundary](#privacy-boundary), the
[published admission limits](../operations/limits.md#inbound-copy-admission) and the
[receiving channel setup guide](../data-sources/inbound-channel-setup.md). Use the tokened address shown in
setup for a small provider test scope. Configure the receiving route for that receiving channel, then use
setup to confirm receipt of a controlled copy. Check its evidence in the inventory, its signals
when present and the receiving channel's verdict-quality state before widening the provider rule. Receipt
alone does not make a copy assessable.

The address token is a routing capability, not sender authentication. Do not publish it. An unknown,
inactive or ambiguous token is never attributed to a tenant by inference.

## Trust model

The label **evaluated by your receiving infrastructure** means that the platform read an
authentication result produced by the system that received the original SMTP connection. The
platform did not replay that connection or independently perform the receiver's SPF, DKIM or DMARC
evaluation.

`Authentication-Results` is designed to carry results within an administrative trust boundary, and
the field has no integrity mechanism of its own. RFC 8601 specifically warns that a copy which leaves
and re-enters that boundary, including a `message/rfc822` attachment, cannot be trusted merely because
the header is present. Inbound copies reach this platform through anonymous SMTP, so every embedded
verdict is stored with `unverified-channel` provenance even when it is syntactically valid.

That provenance means:

- the platform can report “the copy says the receiving infrastructure evaluated this result”;
- it cannot report “TrustHeader independently verified this result”;
- possession of the token does not make a sender, wrapper or header trustworthy; and
- ARC can help explain an intermediary's handling, but it never upgrades an anonymous-SMTP verdict.
  RFC 8617 authenticates a chain of assertions; it explicitly does not assess the trustworthiness of
  the actors making them.

`provider-api` is reserved for a future authenticated provider API whose transport establishes the
provenance of the evidence. It is not assigned to SMTP copies.

### When inbound verdicts are not assessable

The quality check (`src/features/inbound/verdict-quality.ts`) marks a copy **not assessable**
when it has only wrapper evidence, has forwarding or ARC evidence, lacks expected authentication
headers, indicates an unapproved gateway, or has no evaluable authentication result. The check is
**unavailable** without a usable, current MX observation. Receiving channel quality is also unavailable
without a current trusted receiving route and a quality assessment for that route. Neither state
is a pass or a fail. The receiving channel status includes a reason and guidance when available.

The score (`src/features/inbound/read-model-quality.ts`) uses only recorded DMARC pass or fail
observations that were assessable at receipt and are still on an enabled, assessable receiving channel's
current route. Forwarding and mailing-list evidence, missing or invalid scoring metadata, and
unattributed observations do not count. The eligible-observation rate is eligible passes divided
by eligible passes plus eligible failures. With no eligible observations the rate is unavailable,
not zero. If only some enabled receiving channels are assessable, coverage is partial: the eligible rate can
still appear, but the tenant score is unavailable. The tenant score is shown only when all enabled
receiving channels are assessable and the eligible rate exists. It describes the eligible copies, not all
received mail, and does not change the provenance of their verdicts.

Verdict quality shows details for at most 100 enabled receiving channels and reports how many are
shown when others are omitted. The aggregate status and counts include all enabled receiving
channels, including those without displayed details. In API responses, `omittedChannelCount` is
present when receiving channel details are omitted.

## Privacy boundary

The providers described below send a full message copy over SMTP. The application's metadata-only
boundary begins when its ingest Worker receives that copy:

- the body is discarded before any write;
- raw inbound copies are never archived in R2;
- bodies cannot enter the Queue, D1, Analytics Engine, logs, triage or the dead-letter queue;
- subjects and address local parts are not retained; and
- only bounded, allowlisted, header-derived dimensions are eligible for storage.

This is stricter than the temporary raw retention used for DMARC failure reports. It does not erase
the provider-side copy, SMTP transit, or any copy retained by upstream infrastructure. Before
enabling the route, review your organisation's notice, legal-basis, employee-monitoring, retention
and access-control obligations. Limit access to the authenticated administration surface.

## Copy mechanism and coverage

For the provider steps, see [Receiving channel setup](../data-sources/inbound-channel-setup.md).

### Identify the copy mechanism, not a product label

Provider feature names do not reliably describe what the copied message is. Before enabling a route,
read its documentation and inspect a controlled copy's message shape. Distinguish these mechanisms:

- A **new tenant-authenticated wrapper** is a new outer message from the tenant platform. It carries
  the original as a `message/rfc822` attachment. The outer wrapper authenticates as the tenant; the
  attached original is the evidence being examined.
- A **re-sent original** remains the original message, with its original sender and envelope
  identity, while another service sends it again. It inherits ordinary forwarding failure modes.

A re-sent original can be rejected by the receiving service at its authentication stage before this
Worker runs when original sender authentication or sealed-chain evidence does not survive forwarding.
Those copies produce no stored evidence row. The receiving service can also send an undeliverable
notice to the operator; that notice is an upstream delivery outcome, not a Worker failure.

Do not treat a feature's label as proof of either mechanism. The test is the message shape: a new
outer tenant-authenticated message containing the original attachment is a wrapper; a delivered copy
that remains the original message is a re-send.

### Coverage of inbound evidence

Every inbound inventory, verdict mix, signal and posture result is built only from copies that reached
this service. It is not the complete inbound flow. The absent subset is not random: re-sent originals
whose authentication or sealed-chain evidence fails are more likely to be rejected before this
Worker. For re-sent originals the selection effect is carried sealed-chain survival, not sender
policy strictness. An enforcing-policy sender can survive when the forwarding service seals and the
receiving edge honours the chain. Wrapped copies have a different bias: a wrapper that is not
DKIM-signed or SPF-aligned for the original sender's domain, such as a Microsoft 365 journal report,
is rejected on DMARC whenever that sender publishes `p=reject`, so a journal route observes only
non-enforcing senders. The wrapper's outer ARC does not establish which headers survive inside the
original. In one production tenant, most journal reports were rejected this way, and each rejection
can bounce to the tenant's journal undeliverable address.

Stored rows cannot reveal the total number rejected before the Worker, so they provide neither a
full-flow denominator nor a loss rate. At approximately 18:00Z, the re-sending route was narrowed to
direct arrivals only. Evidence before and after that change is from different populations and must not
be combined.

The retained metadata does not include relay-chain provenance, so the stored pre-change copies cannot
show which reached the forwarding provider directly and which arrived through another tenant platform
first. Narrowing the route changes later observation; it does not reconstruct that missing provenance.

The pre-change shape-only record contains 14 wrapped copies and 27 surviving re-sent copies. Every
surviving re-sent copy had at least three ARC instances: 21 at depth 3, 2 at depth 4, 1 at depth 5,
and 3 at depth 6. Of the wrapped copies, 10 had no ARC chain and 4 had depth 2. These counts show the
two mechanism shapes among stored copies; they do not measure losses, and contain no domains,
addresses, subjects, message identifiers, receipt identifiers, header values, or tenant identifiers.

### Equivalent copies and historical counts

Starting in v0.39.0, the service counts equivalent copies
of an original once when they arrive within 30 minutes. Counts recorded by earlier releases are
inflated by one per extra copy. Historical rows and their counts are not corrected: they do not
contain the original Message-ID.

The comparison uses the original Message-ID, not the journal report's ID, together with the
receiving channel, sender identities and retained observations. Different observations remain
separate, as do copies with no usable ID. This is not sender authentication or a comparison of
message bodies. The original ID is never stored in clear; only a short-lived tenant-keyed
correlation value is kept outside the evidence record.

### Measuring the loss rate

Stored rows cannot give a denominator. To measure one for a new, controlled window, follow
[Measure the pre-Worker loss rate](../data-sources/inbound-channel-setup.md#measure-the-pre-worker-loss-rate).

## Published bounds

| Boundary | Published behaviour | Operator consequence |
| --- | --- | --- |
| Enablement | The deployment flag and receiving channel opt-in must both be enabled | No inbound copy is admitted without both. |
| SMTP message size | 25 MiB maximum at Cloudflare Email Routing | Larger messages are rejected before the Worker can analyse them. This upstream ceiling is not an application quota. |
| Raw inbound body retention | 0 bytes, no retention period | Bodies are discarded before any Queue, archive, database, analytics, log or failure-path write. |
| Stored identity detail | Sender domains and bounded header-derived dimensions only | Subjects, message bodies and address local parts are not retained. |
| Tenant attribution | Exact active token match | Unknown, inactive and ambiguous tokens are not guessed or assigned. |
| Verdict provenance | Anonymous SMTP is always `unverified-channel` | Syntax validity does not become independent verification. |
| Scoring denominator | Assessable evidence only | Missing and skipped evidence is excluded; it cannot inflate the score. |
| Per-tenant admission | [Published rate, daily message and byte limits](../operations/limits.md#inbound-copy-admission) | These are admission limits, not a published end-to-end throughput or coverage guarantee. Do not infer capacity from the transport ceiling. |

The 25 MiB limit is the current Email Routing inbound-message ceiling, not a promise that every
message below it will produce evidence. Provider routing, SMTP delivery, hostile-input rejection,
header budgets and quota enforcement can all prevent a copy from becoming assessable.

## Primary references

- [Microsoft: Journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/journaling)
- [Microsoft: Manage journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/manage-journaling)
- [Google Workspace: Deliver email to multiple inboxes with dual delivery](https://knowledge.workspace.google.com/admin/gmail/advanced/deliver-email-to-multiple-inboxes-with-dual-delivery)
- [RFC 8601: Message Header Field for Indicating Message Authentication Status](https://www.rfc-editor.org/rfc/rfc8601)
- [RFC 8617: The Authenticated Received Chain (ARC) Protocol](https://www.rfc-editor.org/rfc/rfc8617)
- [Cloudflare Email Routing limits](https://developers.cloudflare.com/email-routing/limits/)
- [Cloudflare Email Service: Metrics and analytics (checked 2026-08-28)](https://developers.cloudflare.com/email-service/observability/metrics-analytics/)
- [Cloudflare Email Service: Email logs (checked 2026-08-28)](https://developers.cloudflare.com/email-service/observability/logs/)
- [Cloudflare Email Service: Email lifecycle (checked 2026-08-28)](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/)
