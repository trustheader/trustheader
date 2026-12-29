---
kind: guide
reader: operator
---

# Receiving channel setup guidance

This guide is for the opt-in metadata-only receiving channel. It is not a mail archive or mail filter.
The application issues a tenant-specific address shaped as `inbound-<token>@<reporting-domain>`.
Treat it as a routing capability: do not publish it or use a person's mailbox as its destination.

## Privacy and verification boundary

Each provider path sends a full email copy over SMTP. Read the
[privacy boundary](../operators/inbound-analysis.md#privacy-boundary) before you change a provider
route.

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

## Before you start

For what each kind of copy can and cannot show, see
[Copy mechanism and coverage](../operators/inbound-analysis.md#copy-mechanism-and-coverage). To
capture header shapes for test fixtures, use the
[inbound structure capture runbook](../runbooks/inbound-structure-capture.md).

## Configure the receiving route

After enabling a receiving channel in **Inbound setup**, an admin or operator can select it and
save its **Receiving route**. Enter an active monitored domain that receives the mail. For Google
Workspace, enter at least one expected mailbox domain; Microsoft 365 uses the fixed mailbox domain
`mail.protection.outlook.com`. Optionally enter approved gateway domains. Each list accepts up to 16
distinct domains, separated by commas or new lines.

Select **Save receiving route**. If setup says the route was saved but is not active, use an active
monitored domain and save again. If the route was saved but setup could not refresh, reload the page
to check it. A route can be edited by selecting its receiving channel again.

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
   [journal non-delivery handling](#journal-non-delivery-reports),
   then enable the rule.
5. Send a controlled inbound message. Keep the state unverified until the product observes receipt.

A mail-flow rule that sends an extra copy to an external address makes a Global journal rule
produce a separate journal report for each copy. The service counts those reports once when their
original ID and retained observations match within the
[deduplication window](../operators/inbound-analysis.md#equivalent-copies-and-historical-counts).

The receiving service rejects journal reports for originals whose sender enforces DMARC, so this
route observes only non-enforcing senders. Journal reports are system messages that Exchange Online
does not DKIM-sign, tenant mail flow rules do not apply to them, and the receiving service has no
exemption setting. See
[Copy mechanism and coverage](../operators/inbound-analysis.md#copy-mechanism-and-coverage).

### Journal non-delivery reports

Monitor journal non-delivery reports (NDRs). Keep the journaling NDR mailbox outside every route
that copies mail to the TrustHeader inbound address, including dual-delivery rules. The attached
message in an NDR describes a failed delivery, not another observation of its sender. Standard
delivery status notifications that reach an enabled inbound address are dropped before admission.
Count them in the ingest rejection logs under `inbound-delivery-status-notification`; they are not
MIME extraction failures in the dashboard's extraction-loss count. Microsoft documents retries for
an unavailable journaling mailbox, but a successful rule does not guarantee complete evidence.

## Google Workspace / Gmail dual delivery

Google requires a non-Gmail server route before using Gmail as the primary server. Limit the routing
rule to **Inbound messages** so this receiving channel describes received mail only; do not copy internal
outbound messages into it.

1. In the Admin console, add the reporting route as a non-Gmail host using **Add Route**, with the
   tenant-specific inbound address as its recipient.
2. Open **Apps → Google Workspace → Gmail → Routing** and add a rule at the smallest suitable scope.
3. Select **Inbound messages** only.
4. Under **Modify message → Also deliver to**, add a recipient. Choose **Advanced**, enable
   **Change route**, and select the route from step 1.
5. Save the recipient and rule. Google notes that changes can take up to 24 hours.
6. Send a controlled message from outside the organisation and wait for application receipt.
   Delivery alone does not prove authentication-header survival.

Google does not document that authentication headers survive dual delivery. Confirm the
`mx.google.com` authentication service identifier in a controlled capture before you rely on it.

## Measure the pre-Worker loss rate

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

## Sources checked 2026-08-26

- [Microsoft: Manage journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/manage-journaling)
- [Google Workspace: Deliver email to multiple inboxes with dual delivery](https://knowledge.workspace.google.com/admin/gmail/advanced/deliver-email-to-multiple-inboxes-with-dual-delivery)
- [Microsoft: Journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/journaling)
- [RFC 8601: Message Header Field for Indicating Message Authentication Status](https://www.rfc-editor.org/rfc/rfc8601)

## Provider-denominator sources checked 2026-08-28

- [Cloudflare Email Service: Metrics and analytics](https://developers.cloudflare.com/email-service/observability/metrics-analytics/)
- [Cloudflare Email Service: Email logs](https://developers.cloudflare.com/email-service/observability/logs/)
- [Cloudflare Email Service: Email lifecycle](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/)
