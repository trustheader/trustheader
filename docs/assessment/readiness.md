---
kind: explanation
reader: user
---

# Enforcement readiness methodology

TrustHeader computes enforcement readiness per monitored policy domain. It is a conservative,
evidence-based state, not a score and not a prediction of delivery safety. A wrong positive can
reject legitimate mail, so missing evidence never counts as passing evidence.

## Inputs

The computation uses four tenant- and domain-scoped inputs:

1. The current DMARC policy and the next stricter policy step.
2. The retained aggregate-report observation window. The minimum is 30 whole days.
3. Evaluated authentication results from retained aggregate-report rows. A message passes when
   either evaluated DKIM or evaluated SPF passes. Unknown results are excluded from both the pass
   and fail populations and remain a blocker.
4. Named source entities and their operator decisions. Addresses attributed to the same platform,
   reverse-DNS base domain, weak ASN-derived identity, or unresolved identity are assessed as one
   source. `authorized` and `forwarder` are the only non-blocking decisions.

The named-source blocker count is the number of domain-relevant entities whose decision is neither
`authorized` nor `forwarder`. It is computed through the same `blockerCountBySource` contract used
by the source-entity API. Ten addresses attributed to one undecided entity therefore produce one
decision blocker, not ten.

## Readiness states

| State | Definition |
| --- | --- |
| `ready` | The policy is valid, at least 30 days and real report rows are available, observed authentication is evaluable, every named source is `authorized` or `forwarder`, and no blocker remains. |
| `not-ready` | The evidence is sufficient to evaluate the domain, but at least one concrete blocker remains. |
| `cannot-evaluate` | A valid policy, observed source inventory, minimum window, or real report rows are missing. This state has no score and is not equivalent to low readiness. |
| `maintain-and-verify` | The domain is already at active `p=reject`. Open blockers remain visible, but the framing is continued verification rather than a rollout step that has not happened. |

`ready` does not mean all possible senders have been observed. Aggregate reports are evidence over
a bounded period, not a census. Operators should continue monitoring after every policy change.

## Blockers and remediation

Every blocker is returned with a remediation path:

- named-source decisions, authentication failures, low-frequency source evidence, and incomplete
  attribution link to the Sources workflow;
- insufficient or unavailable report evidence links to Reports;
- an invalid policy links to Domains;
- rollout-stage review links back to Rollout.

For a named entity, the checks run in stopping order: decision, then observed authentication, then
low-frequency evidence. This avoids reporting several address-level versions of the same upstream
decision. An authorized entity with failing authentication remains blocked; the decision cannot turn an
observed failure into a pass.

## Policy impact

The quarantine and reject impact figures use only real retained aggregate rows. When no rows are
available, affected messages is `null`, not zero. A stricter policy recommendation is blocked until
the concrete affected senders and all blocker remediation are reviewed. TrustHeader does not publish
DNS from this assessment.

In Rollout, you can copy the proposed DNS name and value and any exact sender remediation records
shown for a source. Exact sender records are limited to DKIM TXT records supported by stored domain
evidence. A verified platform may provide a link to its authentication guidance, but Rollout does not
provide an exact SPF include from the platform catalogue. Obtain the right SPF configuration from the
sender owner and review any records before publishing them in your DNS.

The guided DMARC record editor in Rollout and the domain's **Records** view previews a TXT value
without publishing it. It starts from the observed record, or from `p=none` when none is loaded,
and validates the draft before you copy it. Review any syntax warnings and preserved unrecognised
tags before publishing. If multiple records are observed, the Records view starts from the first;
consolidate them into one record. An observed legacy `pct` below `100` is preserved until you
choose to remove it. Removing it can increase enforcement to all failing mail; resolve affected
senders and review readiness first.

## Contract checks

Focused projection tests pin all four readiness states, the 30-day boundary, unknown evidence,
platform-level counting, per-blocker remediation links, and the maintain-and-verify treatment for
active `p=reject`. Repository tests pin the tenant-wide entity load and its per-domain address
intersection. The deployed workflow validates the same response fields before checking the rendered
surface.
