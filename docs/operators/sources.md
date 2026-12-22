# Sending sources

The sources page treats a named sending service as the primary row and decision unit. IP addresses
remain the evidence beneath that row; ASN is an address attribute and is never a grouping heading.

Attribution uses the first available signal: the maintained sending-platform catalogue, the public
suffix list base domain of confirmed reverse DNS, a clearly labelled weak ASN-derived name, then an
unresolved address. Weak ASN names are derived from the current enrichment result and are not an
attribution cache.

Each source has one decision: **uncategorized** (the review queue), **authorized**,
**unauthorized**, **forwarder**, or **suspicious**. A forwarder proposal comes from authentication
evidence and remains an operator-overridable proposal. Addresses expand automatically for unknown
or failing sources; healthy identified sources keep them one level down. Per-address decisions are
retained only as the escape hatch for ranges attribution cannot name.

New-sender alerts, sender onboarding, the source address page and rollout readiness read one answer for
each address. An explicit address decision wins because it is more specific. Without one, or when
the address is marked unreviewed, the decision of its named source applies. A named source that is
**uncategorized** or **suspicious** leaves its addresses unresolved. A source named only by its network
(a weak ASN-derived name) does not pass **authorized** on to its addresses, because unrelated senders
can share that network: authorise each address instead. An address mute still applies on its own.

The migration preserves prior address decisions. A unanimous set rolls up to its source. Conflicting
decisions make the source uncategorized and display the conflict; no address decision is deleted.
Rollout consumers use `blockerCountBySource`, which counts source entities rather than addresses.
