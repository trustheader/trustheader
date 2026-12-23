---
kind: design
reader: contributor
design_status: proposed
---

# Trusted Email Routing activity source

This page records a design. For how it works today, see
[Receiving reports](../ingest/receiving-reports.md).

## Status and purpose

This is a design proposal for the source required by MSS-0197. It changes no
runtime configuration, provider query, credential, data, route, or default
analytics disposition.

MSS-0190 remains the controlling security boundary: SMTP receipt envelope
fields, MIME headers, a non-null `Message-ID`, and a timestamp are not enough
to admit a mailed aggregate into default analytics. They are observable at a
receipt but are not an authenticated identity for that receipt. The present
fail-closed outcome remains `unknown` evidence and default exclusion.

## Required trusted source contract

A source may be admitted only when the provider supplies this complete,
documented contract:

1. On each Email Routing `email()` invocation, the provider supplies one
   opaque, immutable, platform-created receipt event identifier. It is not a
   MIME header, SMTP envelope value, caller input, or a value derived by this
   product. It survives retry of the same receipt and is scoped to the
   configured routing/account boundary.
2. A separately authenticated, read-only provider lookup accepts exactly that
   receipt event identifier and returns its one authoritative event record.
   The lookup endpoint, provider scope, and account/routing scope are fixed by
   root-owned configuration; no inbound message or tenant-controlled value can
   select them. Its authority must be no broader than reading the one
   configured routing scope.
3. The returned record contains the same opaque identifier, provider-observed
   SMTP envelope sender and recipient, an event observation time, and one
   explicit provider authentication verdict: `pass` or `fail`. The source
   documents the verdict's semantics. The adapter does not infer a pass from
   headers, a Message-ID, a status string, a missing error, or a combination
   of individual fields.
4. The identifier must be stable and nonblank; the returned identifier must
   equal the identifier captured at ingress. The provider must guarantee that
   an identifier names one receipt event in this scope. A returned event whose
   identifier, envelope, time, scope, or verdict is absent, malformed, or
   inconsistent is not a match.

The currently documented Worker receipt shape contains envelope `from` and
`to`, MIME headers, raw content, and raw size; it does not expose the routing
analytics `sessionId`. The analytics dataset documents per-event `messageId`
and `sessionId`, but that alone does not establish a join to an individual
Worker invocation. It is therefore insufficient for this contract until the
provider exposes the same platform-created identity at ingress and lookup.

## Exact-one, failure, and replay behaviour

The future adapter requests the source using the ingress-captured opaque
identifier, not a search over envelope values or time. It accepts exactly one
well-formed record with the same identifier and the configured scope.

- An explicit `pass` creates trusted activity provenance and may enter default
  analytics through the existing authenticity path.
- An explicit `fail` is retained as trusted failure evidence and remains
  excluded.
- Zero records, more than one record, a mismatched identifier, missing or
  malformed fields, an unsupported verdict, a timeout, an unavailable source,
  or an authorization failure all resolve to `unknown` and remain excluded.
  No fallback may use SMTP fields, MIME headers, `Message-ID`, or a later
  successful lookup.

Queue delivery and report replay are at-least-once, so the adapter must retain
the first accepted `(tenant scope, receipt event identifier, immutable receipt
identity)` association durably with the report's existing deduplication path.
A reprocessing attempt may read the same provider event again, but it must not
create a second report/analytics admission or attach one provider event to a
different receipt. A conflicting association, a changed provider response, or
an event already associated with another receipt is an integrity failure:
retain unknown/default exclusion and record only bounded diagnostic state. It
must never select a winner or overwrite the first association.

This retains the present safety property against the MSS-0190 forgery: an
attacker who controls SMTP `MAIL FROM`, recipient content, body, headers, or
arrival timing cannot choose the platform event identifier or make a provider
authentication verdict appear for a different receipt.

## Interim operator override cost

Until that source exists, the only inclusion route for one excluded mailed
aggregate is the authenticated per-report override already in the product.
It is deliberately expensive:

1. An authenticated operator reviews and decides one stored report; there is
   no bulk or automatic promotion of SMTP receipts.
2. The decision has a bounded reason, actor, timestamp, immutable override
   history, and an effective disposition transition. It does not rewrite
   source provenance or claim an authentication pass.
3. An inclusion decision creates the existing durable replay work. The replay
   is bounded and idempotent; an enqueue or processing failure stays visible
   for recovery rather than silently treating the report as analysed.
4. Every consumer continues to distinguish `operator-included` from
   `authentically-included`. An override is operator judgement, not evidence
   that the provider authenticated the mailed report.

That cost is intentional. It preserves the security fix while allowing an
operator to include a specifically reviewed report; it is not a replacement
for a trusted activity source and must not be used to infer a population-level
authentication result.

## Testable unpark condition

MSS-0197 implementation may start only after all of these are available:

1. Current provider documentation and a root-authorised, read-only source
   prove the same opaque platform receipt identity is delivered to the Worker
   and is the exact lookup key for the routing activity event.
2. Root has approved the narrowly scoped read authority and fixed provider
   endpoint/scope configuration, without an account-wide mutation or a
   caller-selectable target.
3. A focused Workers-runtime harness proves one exact `pass` admission and one
   exact `fail` exclusion; zero, duplicate, scope-mismatched, malformed,
   timeout, unavailable, unauthorized, and null/missing-identity outcomes all
   remain unknown and excluded.
4. Replay/concurrency coverage proves duplicate Queue delivery writes no
   duplicate analytics point, and a provider event cannot become the trusted
   identity of two distinct receipts.
5. A security review confirms that no envelope/header fallback, lookup failure,
   or identifier-conflict path reopens MSS-0190.

Only the last approved source may satisfy this condition. A GraphQL search by
time, sender, recipient, `Message-ID`, or analytics `sessionId` that is not
available at Worker ingress does not.

Evidence layer: design plus current primary documentation retrieval and
focused-source review. This document is not production lookup evidence and
does not change MSS-0197's parked status.

## Sources consulted

- Cloudflare, [Email handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
  — current `ForwardableEmailMessage` receipt fields.
- Cloudflare, [Metrics and analytics](https://developers.cloudflare.com/email-service/observability/metrics-analytics/)
  — current per-event routing analytics fields, including `messageId` and
  `sessionId`, and read access through the GraphQL Analytics API.
- `src/ingest/email-routing-activity.ts` and
  `src/ingest/authenticity-provenance.ts` — existing exact-one/fail-closed
  contract and the explicit absence of a trusted receipt identity.
