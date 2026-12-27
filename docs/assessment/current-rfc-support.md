---
kind: reference
reader: user
---

# Current DMARC RFC support

TrustHeader implements the current May 2026 DMARC document set:

- [RFC 9989](https://www.rfc-editor.org/info/rfc9989) — core DMARC protocol
- [RFC 9990](https://www.rfc-editor.org/info/rfc9990) — aggregate reporting
- [RFC 9991](https://www.rfc-editor.org/info/rfc9991) — failure reporting

The RFC numbers, titles, Standards Track status, publication month, and their
replacement of RFC 7489 were checked against the
[RFC Editor index](https://www.rfc-editor.org/rfc-index.html) and the three
published documents on 24 August 2026. The coverage below is intentionally
claim-by-claim: a linked fixture or test is the evidence for each implemented
behavior. It is not a blanket claim that every optional feature is implemented.

## RFC 9989 core protocol

| Behavior | Coverage and evidence |
|---|---|
| `np` non-existent-subdomain policy | Implemented. The record parser and writer accept `np`; policy evaluation applies the `np`, then `sp`, then `p` fallback chain. The record tests (`test/assessment/checks/dmarc/record.test.ts`) exercise current-tag round trips, invalid values, and all three fallback cases. |
| `psd` boundary declaration | Implemented. The record parser and writer accept `psd=y`, `psd=n`, and `psd=u`. The bounded discovery walk stops on `psd=n` or `psd=y` and selects the corresponding organisational domain. The record tests (`test/assessment/checks/dmarc/record.test.ts`) prove tag handling; the tree-walk tests (`test/assessment/checks/dmarc/discovery.test.ts`) prove both stop modes and the eight-query ceiling. |
| `t` testing mode | Implemented for policy authoring and assessment. The parser and writer accept `t=y` and `t=n`, reject other values, and the policy check warns that `t=y` reduces enforcement. The record tests (`test/assessment/checks/dmarc/record.test.ts`) cover round-trip, normalization, invalid input, and the assessment warning. |
| Retirement of `pct` | Implemented as a compatibility boundary, not as current policy. A legacy record may be inspected, but `pct` is warned as legacy; mixing it with current-only tags is invalid. A current RFC 9990 report carrying `<pct>` is retained with an `obsolete-pct` warning. The record tests (`test/assessment/checks/dmarc/record.test.ts`) and aggregate parser tests (`test/ingest/parse/aggregate.test.mjs`) prove those paths. |
| Organisational-domain discovery | Implemented with the RFC 9989 DNS tree walk, capped at eight queries. DNS failures remain inconclusive rather than becoming a pass. The Public Suffix List is retained only as a legacy comparison. The tree-walk tests (`test/assessment/checks/dmarc/discovery.test.ts`) cover the cap, partial failures, `psd` stops, and comparison reporting. |

TrustHeader does not deliver inbound mail to user mailboxes, so it does not apply `t` to the
disposition of a live message. It assesses and explains the published policy.
It also does not offer a `pct` rollout control: RFC 9989 retired that mechanism,
so legacy `pct` is visible for diagnosis but cannot drive a new rollout. Those
boundaries are covered by the same record-policy tests (`test/assessment/checks/dmarc/record.test.ts`).
The [record editor](readiness.md#blockers-and-remediation) preserves observed legacy sampling until
you choose to remove it.

## RFC 9990 aggregate reporting

The aggregate parser recognizes the RFC 9990 namespace and retains its `np`,
`psd`, discovery-method, and testing fields. The
current-schema parser test (`test/ingest/parse/aggregate.test.mjs`) proves
those values remain distinct from the legacy `pct` field.

RFC 9990's extension mechanism is supported without inventing semantics for an
unknown extension. File-level and record-level namespaced elements are retained
as a bounded tree of local name, namespace, attributes, text, and children. The
synthetic extension fixture (`test/fixtures/ingest/rfc9990-extensions.xml`)
and aggregate parser tests (`test/ingest/parse/aggregate.test.mjs`) prove
preservation, malformed-XML failure, and that an extension cannot overwrite
ordinary DMARC fields.

RFC 9990 requires a DKIM selector. Real reporters can still omit it, so the
compatibility path retains the rest of the report with `selector: null` and a
`missing-selector` warning rather than silently claiming conformance. The
aggregate parser tests (`test/ingest/parse/aggregate.test.mjs`) exercise
both current and legacy missing-selector shapes.

Product-specific interpretation of unknown extension elements is not
implemented. They remain bounded, opaque evidence until an extension receives
its own explicitly designed contract. The extension fixture and tests named
above prove that boundary.

## RFC 9991 failure reporting

The failure-report parser accepts the RFC 9991 ARF/MIME structure, normalizes
the permitted analysis fields, evaluates conditionally required fields against
the failed aligned mechanisms, and discards message content and address local
parts before returning parsed data. The
failure-report parser tests (`test/ingest/parse/failure.test.ts`) exercise
the current field shape, conditional requirements, pre-standard compatibility,
privacy minimization, and hostile-input ceilings.

Failure-report generation is not implemented: TrustHeader receives and
analyzes reports but is not a mailbox provider generating them. The linked
parser tests prove receiving behavior only; they do not stand in for generation
or evidence that external providers send failure reports.
