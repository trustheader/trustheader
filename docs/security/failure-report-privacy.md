---
kind: explanation
reader: operator
---

# Failure-report privacy model

DMARC failure reports describe individual messages. They can include message
content, trace headers, and sender or recipient identifiers. Treat them as a
short-lived diagnostic input, not routine telemetry.

This page describes the receive-side boundary implemented by this application.
It does not claim that a deployment's mail route, archive access policy, or
operator process is configured correctly; those are deployment responsibilities.

## The standard boundary

[RFC 9991](https://www.rfc-editor.org/rfc/rfc9991.html) is the current DMARC
failure-report specification. Its privacy section says that operators enabling
failure reporting are strongly encouraged to limit the scope and duration to
targeted diagnostics, control reporting URIs, minimise sensitive data by
redacting message bodies and headers, and use secure channels
([section 7](https://www.rfc-editor.org/rfc/rfc9991.html#section-7)). It also
warns that a failure report can expose the entire message, trace headers, and
sender or recipient identifiers
([section 7.1](https://www.rfc-editor.org/rfc/rfc9991.html#section-7.1)).

Those are privacy recommendations, not an RFC conformance certificate for a
report consumer. The controls below implement the parts the application can
enforce and name the parts an operator must verify separately.

## What is handled

### Temporary raw copy

The raw failure-report archive is privacy-sensitive. It can contain somebody's
complete message, so it is an explicit exception to the ordinary permanent raw
archive model and expires with the failure-report data
(`src/storage/failure-retention.ts:11-18`). Do not treat the raw copy as
redacted or as safe to use for routine analytics.

### Derived record

The parser contract requires RFC 9991 MIME reports to reach it only after the
normal hostile-input hardening. It then builds a deliberately small derived record
(`src/ingest/parse/failure.ts:8-18`,
`src/ingest/parse/failure.ts:276-305`). That record can retain:

- authentication-failure type, alignment, delivery result, reported domain,
  source IP, arrival time, and the original envelope identifier;
- the domains, rather than local parts, from the original mail-from,
  original recipient, and DKIM identity fields;
- DKIM domain and selector, one SPF DNS value, and the `rfc9991` schema
  generation.

The parser's explicit projection is the derived-data boundary. Address-bearing
fields are reduced to a valid domain; a field without a retainable domain is
discarded and recorded only as a parse warning
(`src/ingest/parse/failure.ts:276-305`,
`src/ingest/parse/failure.ts:326-343`).

The parsed-result type makes original failure-message content unrepresentable
after parsing (`src/ingest/parse/failure.ts:103-105`). The derived projection
does not carry a message body, subject, unstructured original headers, or any
mailbox local part (`src/ingest/parse/failure.ts:276-305`). This statement is
about derived data only: the temporary raw archive above remains capable of
holding the original message.

## Retention and expiry

Failure-report retention is seven days by default. A configured retention value
must be a whole number from 1 through 365 days
(`src/storage/failure-retention.ts:3-4`,
`src/storage/failure-retention.ts:78-92`). Expiry selects failure reports at or
before the calculated cutoff, then deletes the raw archive object and the
derived report state (`src/storage/failure-retention.ts:160-190`,
`src/storage/failure-retention.ts:304-332`).

The same expiry path also covers privacy-scoped raw archive references retained
only in failure-report triage, so a malformed or otherwise unaccepted
failure-report payload does not escape the short failure-report window
(`src/storage/failure-retention.ts:191-235`). Expiry is bounded: each target
class has at most 16 targets per page (up to 16 failure-report targets plus 16
triage archive targets in one pass), and the drain reports whether work remains
(`src/storage/failure-retention.ts:5-9`,
`src/storage/failure-retention.ts:238-275`). A backlog can therefore require a
later scheduled pass; expiry is not a claim of an instantaneous global purge.

## Operator purge

Failure-report detail and purge are restricted to the authenticated `admin` role. The API resolves
the role before reading or deleting any failure-report data and fails closed when role resolution is
unavailable. For one report, use the failure-report review workflow:

1. Open the failure-report detail.
2. Choose **Delete failure report** and confirm the destructive action.
3. Use the separate domain purge only when the intent is to delete multiple
   reports for that one policy domain.

The UI steps and their consequences are described in
[Review or delete a DMARC failure report](../operators/failure-report-review.md).
At the storage boundary, a single-report purge is tenant-scoped, writes a
durable purge tombstone before deletion, deletes the raw object, and then
deletes the associated derived report, warnings, authenticity/replay state, and
matching triage rows (`src/storage/failure-retention.ts:95-131`,
`src/storage/failure-retention.ts:304-332`). The tombstone makes a retry safe
if deletion is interrupted; it is not a recoverable copy of the report
(`src/storage/failure-retention.ts:125-130`,
`src/storage/failure-retention.ts:296-301`).

A domain purge is also tenant-scoped and uses the same per-report deletion
path. It accepts at most 16 targets per request and returns whether another
page remains (`src/storage/failure-retention.ts:133-158`,
`src/storage/failure-retention.ts:278-293`,
`src/storage/failure-retention.ts:398-402`).

## Mapping the model to RFC 9991 guidance

| RFC 9991 section 7 guidance                                | Application boundary                                                                                                                                                | Limit of this claim                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Limit scope and duration to targeted diagnostics           | The derived record is minimised and raw-plus-derived failure data has a short, bounded retention policy.                                                            | The application cannot decide whether an operator requested reports for an appropriate investigation.                                   |
| Redact message bodies and header fields to reduce exposure | The parser emits only the explicit derived projection, reduces address-bearing values to domains, and makes original message content unrepresentable after parsing. | The raw archive is deliberately an exception during its retention window; it can contain the original message.                          |
| Carefully control and validate reporting URIs              | Operators must use a dedicated, access-controlled reporting destination and verify their own policy and data-management obligations.                                | This page does not claim that a particular deployment has validated or secured a route.                                                 |
| Use secure channels and limit access to trained people     | Treat the raw archive as sensitive and restrict its access through deployment controls.                                                                             | Transport security, archive permissions, network segmentation, and staff training are outside this parser and retention implementation. |

For normal visibility, prefer aggregate reporting. Enable failure reporting only
for a bounded investigation, set an end date, and remove the request when that
investigation ends.
