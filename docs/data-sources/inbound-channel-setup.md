# Inbound channel setup guidance

This guide is for the opt-in metadata-only inbound channel. It is not a mail archive or mail filter.
The application issues a tenant-specific address shaped as `inbound-<token>@<reporting-domain>`.
Treat it as a routing capability: do not publish it or use a person's mailbox as its destination.

## Privacy and verification boundary

Each provider path sends a full email copy over SMTP. At this application's ingest boundary, the body
is discarded before any archive, queue, database, analytics, log, triage, or dead-letter write.
Subjects and address local parts are likewise not retained. Only bounded, allowlisted,
header-derived metadata is stored.

Receipt starts as **unverified**. Provider-rule configuration does not establish that authentication
headers survived the copy. The state changes only when the product observes a receipt. Assessability
remains a separate, explicit quality decision. The capture-dependent evidence boundary remains
`MSS-0297`.

The observation point is the processor, immediately after a qualifying inbound copy has been
persisted as durable evidence. This proves the configured route survived admission, classification,
queue delivery, and storage. Rejected or unresolved recipients never reach that point. Copies
classified as ordinary mail or outbound copies are deliberately dropped before queueing and do not
mark receipt observed; they show that SMTP reached the address, but not that the configured inbound
analysis route delivered usable evidence. Retries are idempotent and retain the first observation
timestamp.

## Copy mechanism and coverage boundary

Identify the route by what it sends, rather than by a provider feature label. A **new
tenant-authenticated wrapper** is a new outer message from the tenant platform that carries the
original as a `message/rfc822` attachment. A **re-sent original** remains the original message with
its original sender and envelope identity while another service sends it again. Inspect the provider
documentation and a controlled copy's message shape to establish which mechanism is in use.

The re-sent-original mechanism can break original sender authentication or sealed-chain evidence.
The receiving service can then reject the copy before this Worker runs and send an undeliverable
notice to the operator. No Worker control, admission record, or stored evidence exists for a copy
rejected at that stage.

A wrapper is not automatically admitted either. The receiving service rejects mail that fails the
sender's DMARC policy, and in production it rejected exactly the journal reports whose original
sender enforces DMARC. Some wrappers, Microsoft 365 journal reports among them, are neither
DKIM-signed nor SPF-aligned for the original sender's domain, so the receiving service
rejects every such wrapper whose original sender publishes an enforcing DMARC policy (`p=reject`),
before this Worker runs, and each rejection can bounce to the tenant's journal undeliverable address.
A journal-report route therefore observes only senders that do not enforce DMARC. That bias is
strong: in one production tenant most journal reports were rejected this way.

Consequently, every inbound evidence surface describes only observed copies, not the complete inbound
flow. For re-sent originals, selection is on whether an intact sealed chain carries across the
forwarding path, not on sender policy strictness: an enforcing-policy sender can survive when the
forwarding service seals and the receiving edge honours the seal. For wrappers that do not
authenticate as the original sender, selection is on sender policy: enforcing senders are missing.
In both cases the absent subset is not random. Outer wrapper ARC says nothing about the attached original.
Stored evidence has no
denominator for copies rejected before this Worker, so it cannot establish a loss rate. At
approximately 18:00Z, the re-sending route was narrowed to direct arrivals only; observations before
and after that change belong to different populations and must not be combined.

The retained metadata does not include relay-chain provenance, so the stored pre-change copies cannot
show which reached the forwarding provider directly and which arrived through another tenant platform
first. Narrowing the route changes later observation; it does not reconstruct that missing provenance.

Before that route change, the shape-only stored record contained 14 wrapped copies and 27 surviving
re-sent copies. Re-sent ARC depth was 3 for 21 copies, 4 for 2, 5 for 1, and 6 for 3. Wrapped copies
had no ARC chain in 10 cases and depth 2 in 4. These counts describe surviving stored copies only;
they do not reveal a total flow or loss rate.

### Controlled provider-side denominator

Cloudflare Email Routing now exposes per-event routing records through its `emailRoutingAdaptive`
GraphQL dataset. The records include the recipient, final-event marker, status, matched-rule value
and SPF/DKIM/DMARC results; they are retained for 31 days. This can measure a **new, bounded window**
for one exact inbound address. It does not retrospectively supply a denominator for the stored
survivor population above.

Use an Analytics Read token outside the Worker, query only a non-overlapping window of at most 31
days, and compare the event recipient with the target address in memory. Do not persist, log or copy
the returned recipient, sender, subject, message ID or session ID. Keep only the four aggregate
counts below. The query must request `datetime`, `to`, `eventType`, `isLastEvent`, `status`, `action`,
`ruleMatched`, `spf`, `dkim` and `dmarc` from `emailRoutingAdaptive`.

```graphql
query InboundTargetEvents($zoneTag: string!, $start: Time!, $end: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      emailRoutingAdaptive(
        filter: { datetime_geq: $start, datetime_lt: $end }
        limit: 50
        orderBy: [datetime_ASC]
      ) {
        datetime
        to
        eventType
        isLastEvent
        status
        action
        ruleMatched
        spf
        dkim
        dmarc
      }
    }
  }
}
```

Use half-open slices: `datetime_geq` includes the start and `datetime_lt` excludes the end, so the
next slice can start at the same instant without duplicating an event. The GraphQL event dataset uses
lowercase machine values; its documented forwarding example reports `status: "delivered"` with
`action: "forward"`. That pair is not a Worker-handled event and must not become `H`.

For final inbound events addressed to that exact target, normalize `status: "delivered"` to handled
only when `action: "worker"` and `ruleMatched` contains the expected Worker rule identifier. Normalize
`status: "rejected"` to pre-Worker rejected only when `ruleMatched` is empty or null: Cloudflare
documents authentication rejection before rule matching and Worker handling after it. Any other
case — including `delivered` with `forward`, `drop`, an unknown action, a rejected record with a
matched rule, or another terminal status — is **unclassified** and makes the measurement unavailable
rather than being assigned to either side. If every query slice is complete, the controlled
denominator is `D = H + R` and the pre-Worker loss rate is `R / D`. A response at its requested event
limit is incomplete: split the time range and retry. A zero-result window, an incomplete response, or
any unclassified final event produces no denominator and no loss rate. Never substitute stored
Worker survivors for `H`.

The operator reducer at `scripts/ops/pre-worker-loss.ts` accepts only these privacy-minimised fields
and enforces the same fail-closed boundary. It does not call the provider or retain event data, and
it is deliberately outside every Worker bundle. A provider read has not been performed for this
release, so no real-traffic count or rate is recorded here.

## Bounded capture for fixture derivation

The separately reviewed, root-only [inbound structure-capture runbook](../runbooks/inbound-structure-capture.md)
is the only procedure for this off-by-default window. It records only outer and embedded header
approved header names and order, fixed sentinels for all other names, wrapper shape, selected
boundary, and approved authentication-header presence/order.
It is not an archive or a replacement for metadata-only evidence. Fixture derivation remains offline
and shape-only: reserved synthetic examples replace every real value, domain, address, subject
fragment, and identifier. A fixture never upgrades copied authentication evidence into posture
evidence.

## Microsoft 365 / Exchange Online journal rule

Microsoft documents journal rules that target all mail or selected recipients, with internal,
external, or Global scope. For inbound authentication analysis, choose **Global** (all messages): an
external-only rule can miss self-spoofed mail that Exchange classifies as internal. Downstream
discard of outbound copies does not reduce provider-side copying or SMTP transit privacy impact.

1. In Microsoft Purview, open **Solutions → Data lifecycle management → Exchange (legacy) → Journal
   rules**, then select **New rule**.
2. Set **Send journal reports to** to the tenant-specific inbound address issued by the application.
   Microsoft documents this as an external address of a mail user or mail contact, not an Exchange
   Online mailbox.
3. Select the intended recipients and choose **Global** for the message scope.
4. Review full-copy privacy and
   [journal non-delivery handling](../operators/inbound-analysis.md#microsoft-365--exchange-online),
   then enable the rule.
5. Send a controlled inbound message. Keep the state unverified until the product observes receipt.

A mail-flow rule that sends an extra copy to an external address makes a Global journal rule
produce a separate journal report for each copy. The service counts those reports once when their
original ID and retained observations match within the
[deduplication window](../operators/inbound-analysis.md#equivalent-copies-and-historical-counts).

Journal reports for originals whose sender publishes `p=reject` are rejected by the receiving
service on DMARC before they reach this application, and each one bounces to the journal
undeliverable address. This route observes only non-enforcing senders. See
[Copy mechanism and coverage boundary](#copy-mechanism-and-coverage-boundary).

## Google Workspace / Gmail dual delivery

Google requires a non-Gmail server route before using Gmail as the primary server. Limit the routing
rule to **Inbound messages** so this channel describes received mail only; do not copy internal
outbound messages into the analysis channel.

1. In the Admin console, add the reporting route as a non-Gmail host using **Add Route**, with the
   tenant-specific inbound address as its recipient.
2. Open **Apps → Google Workspace → Gmail → Routing** and add a rule at the smallest suitable scope.
3. Select **Inbound messages** only.
4. Under **Modify message → Also deliver to**, add a recipient. Choose **Advanced**, enable
   **Change route**, and select the route from step 1.
5. Save the recipient and rule. Google notes that changes can take up to 24 hours.
6. Send a controlled message from outside the organisation and wait for application receipt.
   Delivery alone does not prove authentication-header survival.

## Sources checked 2026-08-26

- [Microsoft: Manage journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/manage-journaling)
- [Google Workspace: Deliver email to multiple inboxes with dual delivery](https://knowledge.workspace.google.com/admin/gmail/advanced/deliver-email-to-multiple-inboxes-with-dual-delivery)
- [RFC 8601: Message Header Field for Indicating Message Authentication Status](https://www.rfc-editor.org/rfc/rfc8601)

## Provider-denominator sources checked 2026-08-28

- [Cloudflare Email Service: Metrics and analytics](https://developers.cloudflare.com/email-service/observability/metrics-analytics/)
- [Cloudflare Email Service: Email logs](https://developers.cloudflare.com/email-service/observability/logs/)
- [Cloudflare Email Service: Email lifecycle](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/)
