---
kind: design
reader: contributor
design_status: proposed
---

# DKIM2 readiness assessment

This page records a design. For how it works today, see
[How assessment works](../assessment/how-it-works.md).

## Decision

DKIM2 is tracked but **not implemented**. This assessment does not add a
parser, storage schema, DNS check, endpoint, migration, or change to DKIM1
assessment behaviour. Opt-in metadata-only inbound analysis now exists in
`src/ingest/inbound/`, but it retains only allowlisted header-derived dimensions
and does not parse or verify `Message-Instance` / `DKIM2-Signature` chains, so
the platform still reports `no DKIM2 evidence observed`.

The decision is deliberately reversible. Reconsider implementation only when
the trigger in [Implementation trigger](#implementation-trigger) is met.

## Status verified on 24 August 2026

The IETF Datatracker records
[`draft-ietf-dkim-dkim2-spec-04`](https://datatracker.ietf.org/doc/draft-ietf-dkim-dkim2-spec/)
as an Active Internet-Draft in the DKIM working group. Its title is *DomainKeys
Identified Mail Signatures v2 (DKIM2)*; the displayed draft was last updated on
5 July 2026, has intended status Standards Track, and expires on 6 January
2027. This is draft work, not an implemented platform standard.

The assessment used the corresponding
[draft text](https://www.ietf.org/archive/id/draft-ietf-dkim-dkim2-spec-04.txt),
not recollection. A future implementation must repeat this check at its
planning point; the revision and semantics are allowed to change.

## Current evidence boundary

Aggregate-report ingestion records the evaluated DKIM result, signing domain,
and selector from aggregate-report data. Failure-report ingestion preserves
the existing DKIM-related report fields. Neither format supplies the raw
message headers needed to inspect a `Message-Instance` / `DKIM2-Signature`
chain, hash values, modification recipes, or envelope fields.

The opt-in inbound-analysis pipeline (`src/ingest/inbound/`) is intentionally
metadata-only and does not retain or verify `Message-Instance` /
`DKIM2-Signature` chains, content hashes or modification recipes.
Report-authenticity handling concerns whether a received report is trusted; it
is not message-authentication analysis and must not be repurposed as DKIM2
evidence. The platform must therefore continue to distinguish "no DKIM2 evidence
observed" from either a DKIM2 failure or a successful verification.

## Platform seam map

| Verified DKIM2 concept | Current platform seam | Readiness decision |
| --- | --- | --- |
| `Message-Instance` and `DKIM2-Signature` form a sequential signed chain with content hashes and optional modification recipes. | Aggregate and failure report parsers do not retain raw inbound message headers; an inbound-message parser is absent. | Defer chain parsing and verification to authorised inbound-analysis work. Do not infer a chain from a report result. |
| `mf=` and `rt=` carry SMTP-envelope information; the draft also addresses DSN and replay handling. | No inbound header/envelope extraction or retention contract exists. Envelope and raw-header data can be sensitive. | Defer. A future design must minimise stored data, make raw-header retention opt-in and bounded, and keep it separate from report-authenticity evidence. |
| Selectors remain below `_domainkey`; the draft permits periods as selector component boundaries/delegation. | `src/storage/dkim-selectors.ts` derives observed selectors from `dmarc_auth_dkim`; `assessment.ts` builds selector DNS names and `selector-health.ts` projects selector snapshots. | Preserve present observations. At implementation trigger, verify selector grammar, canonicalisation, and DNS-name construction against the adopted specification before accepting a DKIM2-specific claim. |
| Signature and key semantics may evolve while keys remain discoverable through the selector namespace. | `src/assessment/checks/dkim/record.ts` currently accepts only `v=DKIM1`; `src/api/modules/dkim-keys.ts` exposes existing key information. | Do not loosen the DKIM1 parser now. Add explicit version-aware parsing and key inspection only when a stable specification and real evidence exist. |
| Key rollover still relies on a new selector and overlap with the old key. | Existing selector assessment and operator copy describe DKIM1 selector staleness and overlap. | Retain current DKIM1 rotation guidance. Do not label a selector stale, healthy, or DKIM2-capable based on the draft alone. |
| DKIM2 verification is distinct from current DMARC aggregate-report semantics. | Reports, overview, source, and rollout projections use current evaluated DKIM/SPF results. | No scoring, alignment, or rollout semantic change. DKIM2 validity must never be counted as DMARC alignment without an adopted reporting and policy contract. |

## Operator readiness surface

Until implementation, a read-only readiness panel or API response may expose
only stable facts:

- status: `not-implemented`;
- the currently tracked draft name, revision, verification date, and link;
- whether an approved inbound-evidence capability exists (currently no);
- `no DKIM2 evidence observed` as an evidence state, never as a pass or fail;
- a short explanation that aggregate and failure reports cannot verify DKIM2
  header chains, and that the platform does not retain message headers for this
  purpose by default.

It must not claim support from selector DNS alone, silently equate absent
evidence with failure, or expose raw headers or envelope values as a readiness
shortcut.

## Implementation trigger

Start a separate, scoped implementation only when all of the following are
true:

1. The draft has reached RFC publication or an equivalently stable working
   group outcome, re-verified on the Datatracker.
2. Two independent real message-header samples from operator-authorised inbound
   sources are available, with their shape documented without copying their
   identities into the repository or tracker.
3. The inbound-analysis privacy, retention, and access-control contract has
   been approved.

Wave planning re-checks the Datatracker status. A new revision, withdrawn
draft, or changed protocol shape keeps this work in the tracking state rather
than starting implementation by inertia.

## Rejected premature alternative

Adding nullable DKIM2 columns or a permissive parser now is rejected. It would
freeze draft-era storage semantics, create a misleading appearance of support,
and risk interpreting future message data before an approved privacy boundary
exists. The narrower decision—keep DKIM1 behaviour intact, retain this
assessment, and re-evaluate at the trigger—is easier to reverse and is
truthful to operators.

## Validation for this assessment

This is documentation-only work. No implementation, generated output, or
runtime configuration changed, so no typecheck, lint, test, or deployment
validation is warranted. The completion check is limited to confirming the
referenced repository seams and the absence of the inbound-analysis directory,
checking the draft references, and scanning this document for real monitored
identifiers or private data.
