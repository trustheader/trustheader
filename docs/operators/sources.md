---
kind: guide
reader: user
---

# Sending sources

The sources page treats a named sending service as the primary row and decision unit. IP addresses
remain the evidence beneath that row; ASN is an address attribute and is never a grouping heading.

Attribution uses the first available signal: the maintained sending-platform catalogue, the public
suffix list base domain of confirmed reverse DNS, a clearly labelled weak ASN-derived name, then an
unresolved address. Weak ASN names are derived from the current enrichment result and are not an
attribution cache.

When stored reverse DNS is not forward-confirmed, an upgrade moves its address from a reverse-DNS
domain group to the weak ASN group or an unresolved address. Existing source and operator decision
records remain stored. Review the resulting address grouping and decisions after upgrading.

Each source has one decision. The console, the API and these pages use the same five words
(see the [glossary](../glossary.md)):

| Decision | What it records | New-sender alerts | Rollout readiness, for a named source |
| --- | --- | --- | --- |
| **uncategorized** | Nobody has decided yet. This is the review queue. | Continue | Blocks |
| **authorized** | An expected sender for your domains. | Stop | Does not block by itself |
| **forwarder** | It relays mail for another sender. | Continue | Does not block by itself |
| **unauthorized** | It may not send for your domains. | Continue | Blocks |
| **suspicious** | It looks wrong and needs investigation. | Continue | Blocks |

An address can have its own decision, with the same words except **suspicious**. In rollout
readiness, an address that you mark **unauthorized** is dismissed as illegitimate. A decision changes
neither the domain posture score nor the reports already received.

Use **Filter sources** to search by source name, IP address, reverse DNS, network operator or ASN
with an `AS` prefix. Filter by status or sort by source, volume, compliance or review priority.
**Needs review** includes uncategorized sources and decision conflicts. The count shows how many
sources match the filters. Clearing filters does not clear your selection for bulk decisions.

## Decide on several at once

On **Sources**, tick the named sources and addresses you want to change. A bar shows how many of each
you ticked. Choose **Mark selected authorized**, **Mark selected forwarder** or **Mark selected
unauthorized**. The console then lists every source and address it will change, with the decision each
has now. Nothing changes until you confirm.

Each item succeeds or fails on its own. If some fail, the page names them, gives the reason and keeps
them ticked so that you can try again. "Not confirmed" means that the server's answer did not arrive, so
check the decision shown before you repeat the change.

Ticking a named source does not tick its addresses. An address that has its own decision keeps it when
you decide on its source. For a source named only by its network, tick its addresses as well if you want
to authorise them.

The list shows at most 100 named sources and 1,000 addresses, and says so when it is not complete.

For a source with failing evidence, the source detail can show SPF and DKIM remediation for a known
sending platform, with links to its official sources. The panel shows a verification date when all its
sources share one. Supported platforms include Amazon SES, Twilio SendGrid, Mailgun, Mailchimp,
MailerLite and Brevo. If the platform cannot be established, confirm the sender before changing DNS.

The **Spoof incidents** queue shows at most 200 incidents ordered by their latest observation. It
warns when older incidents are omitted.

## Work through new senders

The **Sender onboarding** tab lists the addresses that wait for a decision, and the tab shows how many
there are. An address waits from the day it is first seen until you decide on it or on its named source.
**Mark needs investigation** is a reminder, not a decision: the address stays in the queue until you
decide on the address itself. If its named source has a decision, that decision still applies meanwhile
and the queue shows it. Choose **Show resolved addresses** to check what was decided.

Authentication summaries use positive-volume report evidence. For each mechanism, a failure takes
precedence over unknown evidence, which takes precedence over a pass. With no positive-volume evidence
the result is unknown. A domain's combined result is a pass when either evaluated mechanism passes,
a failure when both fail, and unknown otherwise; the same precedence applies across its observations.

Named-source compliance displays `100%` only when all considered positive-volume observations pass at least one
mechanism. If rounding would show `100%` despite non-passing evidence, it shows `99.99%` instead.

## How a decision reaches an address

A forwarder proposal comes from authentication evidence and remains an operator-overridable proposal. Addresses expand automatically for unknown
or failing sources; healthy identified sources keep them one level down. Per-address decisions are
retained only as the escape hatch for ranges attribution cannot name.

New-sender alerts, sender onboarding, the source address page and rollout readiness read one answer for
each address. An explicit address decision wins because it is more specific. Without one, or when
the address is **uncategorized**, the decision of its named source applies. A named source that is
**uncategorized** or **suspicious** leaves its addresses unresolved. A source named only by its network
(a weak ASN-derived name) does not pass **authorized** on to its addresses, because unrelated senders
can share that network: authorise each address instead. An address mute still applies on its own.

The migration preserves prior address decisions. A unanimous set rolls up to its source. Conflicting
decisions make the source uncategorized and display the conflict; no address decision is deleted.
Rollout consumers use `blockerCountBySource`, which counts source entities rather than addresses.
