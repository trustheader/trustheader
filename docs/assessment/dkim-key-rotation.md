---
kind: explanation
reader: user
---

# DKIM key age and rotation

The key-history surface is a projection of immutable DNS snapshots. It never
performs a fresh DNS lookup. A missing or unresolved snapshot is a gap in
evidence, not a rotation; an empty `p=` remains a published revocation; and
more than one TXT answer is ambiguous rather than a key chosen by this product.

Age is measured from the first snapshot that showed the selector. For a
directly managed, unambiguous key, the guidance tiers are:

- Under 180 days: current.
- 180 through 364 days: plan a rotation.
- 365 days or more: rotate now.

A selector observed through a CNAME delegation is provider-managed. Its age is
shown but it is excluded from these long-lived-key warnings. Replacement keys
are published and verified first, then both selectors sign during the overlap.
Retire the previous selector only after mail already in flight has cleared.
