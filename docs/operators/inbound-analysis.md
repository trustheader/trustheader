# Inbound mail analysis

Inbound analysis is an opt-in way to see authentication results and sender-domain posture from
copies of mail your organisation receives. The authenticated app exposes these views:

- **Inventory and evidence:** open [Inbound analysis](../../src/client/inbound.jsx) (`/inbound`)
  for the correspondent inventory. Select a sender domain to open its
  [header-derived evidence](../../src/client/inbound-correspondent.jsx).
- **Posture:** read the DNS posture summaries through the authenticated
  [inbound posture endpoint](../../src/api/modules/inbound-posture.ts) (`GET /api/v1/inbound/posture`).
  These summaries are separate from the inbound verdict-quality score.
- **Signals:** open the [inbound signals view](../../src/client/inbound-signals.jsx)
  (`/inbound/signals`) for observed signals with receiving-channel and evidence-quality labels.
- **Verdict-quality score:** see **Verdict quality** in the inventory or a correspondent's detail.
  It shows channel states, exclusions, the eligible-observation rate and the tenant score when
  available. See [how the score is calculated](#when-inbound-verdicts-are-not-assessable).

It is not a mail filter. It does not inspect message content, inject banners, move or delete mail,
write to mailboxes, or take a pre-delivery or post-delivery action. It does not prove who controls an
observed sender domain. A correspondent is a domain seen in inbound flow, not an authenticated
identity or an ownership claim.

Ingest requires `INBOUND_ANALYSIS_ENABLED` and an enabled channel. Before enabling a channel in
**Inbound setup** (`/inbound/setup`), review the [privacy boundary](#privacy-boundary), the
[published admission limits](../operations/limits.md#inbound-copy-admission) and the
[channel setup guide](../data-sources/inbound-channel-setup.md). Use the tokened address shown in
setup for a small provider test scope. Configure the receiving route for that channel, then use
setup to confirm receipt of a controlled copy. Check its evidence in the inventory, its signals
when present and the channel's verdict-quality state before widening the provider rule. Receipt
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

The [quality check](../../src/features/inbound/verdict-quality.ts) marks a copy **not assessable**
when it has only wrapper evidence, has forwarding or ARC evidence, lacks expected authentication
headers, indicates an unapproved gateway, or has no evaluable authentication result. The check is
**unavailable** without a usable, current MX observation. Channel quality is also unavailable
without a current trusted receiving route and a channel assessment for that route. Neither state
is a pass or a fail. Channel status includes a reason and guidance when available.

The [score](../../src/features/inbound/read-model-quality.ts) uses only recorded DMARC pass or fail
observations that were assessable at receipt and are still on an enabled, assessable channel's
current route. Forwarding and mailing-list evidence, missing or invalid scoring metadata, and
unattributed observations do not count. The eligible-observation rate is eligible passes divided
by eligible passes plus eligible failures. With no eligible observations the rate is unavailable,
not zero. If only some enabled channels are assessable, coverage is partial: the eligible rate can
still appear, but the tenant score is unavailable. The tenant score is shown only when all enabled
channels are assessable and the eligible rate exists. It describes the eligible copies, not all
received mail, and does not change the provenance of their verdicts.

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

## Provider setup

Create the tenant's inbound address in TrustHeader before changing provider routing. Start with a
small administrative test scope, confirm the privacy and not-assessable behaviour, then expand the
provider rule. Never use a real mailbox address as the destination.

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
original.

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

Starting with the first release whose [release notes](../../CHANGELOG.md) include “collapse
equivalent inbound copies”, the service counts equivalent copies of an original once when they
arrive within 30 minutes. Counts recorded by earlier releases are inflated by one per extra copy.
Historical rows and their counts are not corrected: they do not contain the original Message-ID.

The comparison uses the original Message-ID, not the journal report's ID, together with the
receiving channel, sender identities and retained observations. Different observations remain
separate, as do copies with no usable ID. This is not sender authentication or a comparison of
message bodies. The original ID is never stored in clear; only a short-lived tenant-keyed
correlation value is kept outside the evidence record.

### Controlled provider-side measurement

Cloudflare Email Routing provides a separate, per-event routing feed in the
`emailRoutingAdaptive` GraphQL dataset. It retains the last 31 days and includes recipient, final
event, status, matched-rule and authentication fields. That feed can measure a newly controlled
window for one exact inbound address; it cannot reconstruct a denominator for historic stored
survivors.

An authorised operator may query a non-overlapping window of at most 31 days with an Analytics Read
token outside the Worker. Compare the returned recipient with the target address only in memory, then
discard the event. Do not persist or log the recipient, sender, subject, message ID or session ID.
Request `datetime`, `to`, `eventType`, `isLastEvent`, `status`, `action`, `ruleMatched`, `spf`, `dkim`
and `dmarc` from `emailRoutingAdaptive`; the setup guide contains the half-open bounded query shape.
The GraphQL machine values are lowercase. For exact-target events that are both incoming and final,
map `status: "delivered"` to handled only with `action: "worker"` and the expected nonblank Worker
rule identifier. A documented forwarding event also uses `delivered`, so status alone is
insufficient. Map `status: "rejected"` to pre-Worker rejected only with an empty or null rule match,
because Cloudflare documents authentication rejection before rule matching and Worker handling after
it. A matched-rule rejection or any other status/action/rule combination is unclassified and
invalidates the rate rather than being guessed. Given complete query slices, `D = H + R` and loss is
`R / D`.

The result is unavailable — never zero — when a query response reaches its requested limit, a window
has no target final events, or any final target event is unclassified. Split a limit-reaching window
into smaller non-overlapping slices. The fail-closed operator reducer in
`scripts/ops/pre-worker-loss.ts` accepts only privacy-minimised booleans and status classes; it does
not perform provider reads, store provider event data, or ship in a Worker bundle. No provider read
has yet been made, so this release records no real-traffic denominator or loss rate.

### Microsoft 365 / Exchange Online

Exchange Online journaling sends a journal report to an external SMTP destination. Microsoft states
that an Exchange Online mailbox cannot be the journaling mailbox and that the original matching
message is included unaltered as an attachment to the journal report.

1. Copy the tenant-specific inbound address from TrustHeader.
2. In the Microsoft Purview compliance portal, open **Solutions → Data lifecycle management →
   Exchange (legacy) → Journal rules**, then create a rule.
3. Set **Send journal reports to** to the tenant-specific inbound address.
4. Select the intended recipients. For authentication analysis that includes self-spoofed messages,
   use the **Global** message scope. Exchange classifies a message whose SMTP `MAIL FROM` uses an
   accepted domain as internal even when it arrived anonymously, so an External-only rule can miss
   that case.
5. Enable the rule only after reviewing the full-copy privacy impact and your alternate-journal
   failure handling. The ingest pipeline classifies and drops outbound copies produced by the Global
   scope; that downstream filtering does not reduce what Exchange sends across the SMTP channel.
6. Send a controlled inbound test and confirm that the application reports receipt. Do not infer
   header survival from successful journal delivery: Microsoft does not document whether the
   receiving `Authentication-Results` header survives in the journalled copy.

Monitor journal non-delivery reports (NDRs). Keep the journaling NDR mailbox outside every route
that copies mail to the TrustHeader inbound address, including dual-delivery rules. The attached
message in an NDR describes a failed delivery, not another observation of its sender. Standard
delivery status notifications that reach an enabled inbound address are dropped before admission.
Count them in the ingest rejection logs under `inbound-delivery-status-notification`; they are not
MIME extraction failures in the dashboard's extraction-loss count. Microsoft documents retries for
an unavailable journaling mailbox, but a successful rule does not guarantee complete evidence.

Expect a steady stream of them. Journal reports are system messages that Exchange Online does not
DKIM-sign, and tenant mail flow rules do not apply to them. The receiving service rejects every
journal report whose original sender publishes an enforcing DMARC policy, and it has no exemption
setting. This route therefore covers only senders that do not enforce DMARC; do not read its
evidence as representative of all inbound mail.

### Google Workspace / Gmail

Use Gmail dual delivery with Gmail as the primary server and the TrustHeader route as the secondary
destination:

1. Add the reporting route as a non-Gmail host in the Admin console's **Add Route** setting. Route
   copies to the tenant-specific inbound address, not to a person's mailbox.
2. Open **Apps → Google Workspace → Gmail → Routing** and add a routing rule for the smallest test
   organisational unit or group.
3. Select **Inbound messages** only. Under **Modify message → Also deliver to**, add the secondary
   recipient, choose **Advanced**, enable **Change route**, and select the route created in step 1.
4. Save the recipient and routing rule. Google notes that changes can take up to 24 hours.
5. Send a controlled message from outside the organisation and confirm receipt. Do not treat a
   delivered copy as proof that its authentication headers survived: Google does not document that
   property, and the commonly observed `mx.google.com` authentication service identifier still
   requires an operator-controlled capture before it can be relied upon.

Do not select internal outbound messages for this capability. It is intended to describe received
mail, and duplicating outbound traffic expands the privacy surface without making inbound verdicts
more reliable.

## Published bounds

| Boundary | Published behaviour | Operator consequence |
| --- | --- | --- |
| Enablement | The deployment flag and channel opt-in must both be enabled | No inbound copy is admitted without both. |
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
