---
kind: explanation
reader: user
---

# DKIM key age and rotation

The key-history surface is a projection of immutable DNS snapshots. It never
performs a fresh DNS lookup. A missing or unresolved snapshot is a gap in
evidence, not a rotation; an empty `p=` remains a published revocation; and
more than one TXT answer is ambiguous rather than a key chosen by this product.

On a monitored domain's **DKIM keys** page, an administrator or operator can add a selector under
**Monitored DKIM selectors**. Enter the selector, without the `._domainkey` suffix. Labels may contain
ASCII letters, digits, underscores and hyphens, and may be separated by periods. The selector is normalised
to lowercase. Each label is limited to 63 characters and the complete lookup name to 253 characters.

You can add up to 32 selectors per domain. A selector already recorded from a report cannot also be
added as an operator registration. Added selectors are included in future scheduled and on-demand DNS
snapshots; adding one does not perform a lookup immediately. Removing a registration keeps its stored
observations and does not stop checks for selectors discovered by other means.

Age is measured from the first snapshot that showed the selector. For a
directly managed, unambiguous key, the guidance tiers are:

- Under 180 days: current.
- 180 through 364 days: plan a rotation.
- 365 days or more: rotate now.

A selector observed through a CNAME delegation is provider-managed. Its age is
shown but it is excluded from these long-lived-key warnings. Replacement keys
are published and verified first, then both selectors sign during the overlap.
Retire the previous selector only after mail already in flight has cleared.
