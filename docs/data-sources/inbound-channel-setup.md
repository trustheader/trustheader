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

## Bounded capture procedure for fixture derivation

This procedure is **off by default**. During a separately reviewed, operator-scoped capture window,
the ingest edge may retain only these bounded structural observations: outer header names and order;
multipart and `message/rfc822` wrapper descriptors; the selected embedded-header boundary; and the
presence and order of `Authentication-Results`, `ARC-Authentication-Results`, `ARC-Seal`, and
approved enrichment header names. It never retains message bodies, attachment content, subjects,
address local parts, raw headers, or arbitrary header values.

The capture record is short-lived and auto-expiring. It is enabled only for the approved capture
window, read back on enable and disable, and is not a general archive or a replacement for the
ordinary metadata-only evidence store. A capture-mode deployment needs the frozen `0054` retention
schema only if those bounded records are persisted; it is not introduced merely to document this
procedure.

Fixture derivation is a separate offline step: map each captured route to a synthetic shape-only
fixture, replace values with reserved examples, and assert wrapper/direct classification plus
authentication-header presence and ordering. The resulting fixture must contain no real domain,
address, subject fragment, message identifier, or body-derived content. A fixture establishes only
the observed structural shape; it does not upgrade the provenance of copied authentication evidence
or turn forwarding-hop verdicts into posture evidence.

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
4. Review full-copy privacy and journal non-delivery handling, then enable the rule.
5. Send a controlled inbound message. Keep the state unverified until the product observes receipt.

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
