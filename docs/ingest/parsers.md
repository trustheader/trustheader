---
kind: reference
reader: integrator
---

# Report parsers

Three parsers, one per report type, each entered only after the hostile-input defences in
[Hostile input handling](hostile-input.md) have already run. This page documents how each parser is
built, what makes it reject a payload outright, and — the substance of this page — the wide range of
non-fatal deviations real reporters send that the parsers retain rather than reject.

## DMARC aggregate reports

`src/ingest/parse/aggregate.ts`. <span class="status-implemented">Implemented</span>.

**Approach.** The parser is a hand-written, non-validating streaming SAX consumer built on
`saxes`, deliberately staying off any DOM-oriented XML parser family. The source states the reason
directly:

> This parser stays SAX-style and non-validating so report input is consumed in bounded chunks. The
> minimal parser avoids the DOM-oriented parser family with repeated entity-expansion CVE history.
> Only the five predefined XML entities are allowed; no DTD entity table is installed, and a doctype
> event is a hard parse error.
>
> — `src/ingest/parse/aggregate.ts:19`

Input can be fed as a string, a `Uint8Array`, or an async iterable of either (`parseAggregateReport`,
`parseAggregateReportStream`), chunked internally to `MAX_CHUNK_LENGTH` (16,384 code units) so no
single write call has to hold an unbounded string.

**Hard failures.** The parser returns `ok: false` (no report is stored) when: the XML never opens a
`feedback` root, the root is never closed, a parser-level error fires (malformed XML, a `doctype`
event, XML depth or text-length ceilings exceeded — see
[Hostile input handling](hostile-input.md)), or the `feedback` root declares a namespace that is
neither absent nor the current DMARC namespace (`xml-root-namespace`, fatal). An empty document
(zero bytes, or bytes that never reach a `feedback` element) is reported as `empty-document` and also
fails.

**Schema-generation tagging.** Every successfully parsed report is tagged `rfc9990` if the `feedback`
root declared the current DMARC namespace, or `rfc7489` if it declared no namespace at all — both
shapes are accepted and stored; the tag records which one was seen, it does not gate acceptance.

**RFC 9990 extensions.** The optional file-level `<extension>` container and namespaced elements
appended to a `<record>` are accepted without product-specific interpretation. The parser preserves
each element on the relevant optional `extensions` field as its local name, namespace, attributes,
text, and nested children. Extension data remains sender-controlled input: it enters only after the
normal DOCTYPE/entity, decompressed-size, and container-depth guards, and every retained extension
element consumes the shared parsed-child cardinality budget.

### Non-fatal deviations retained

| Warning code | Meaning | What the parser does with the value |
|---|---|---|
| `empty-element` | An optional element is present but empty, or self-closing | Treated as absent (`null`) |
| `mixed-case-enum` | An enum value (disposition, DKIM/SPF result, policy field, etc.) is not lowercase | Value is lowercased and stored |
| `invalid-integer` / `integer-out-of-range` | A numeric field is not a valid or in-range integer | Value stored as `null` |
| `count-capped` | A record's message count exceeds `1000000000` | Stored as `1000000000`; derived counts can therefore understate the submitted count |
| `ipv6-normalized` | A source IP used a non-canonical IPv6 form (compressed or fully expanded) | Stored in canonical form |
| `xml-tag-mismatch` | A closing tag name did not match its opener | Parser recovers using its own stack, not the mismatched name |
| `missing-selector` | A DKIM authentication result has no `<selector>` child | `selector` stored as `null`; the rest of the result is kept |
| `empty-auth-results` | An `<auth_results>` block has no DKIM or SPF children | Record kept with empty auth-result lists |
| `non-domain-org-name` | The reporter's `<org_name>` does not look like a DNS name | Stored as free text, unmodified |
| `unknown-reason-type` | A `<reason><type>` value is not one of the registered policy-override reason types | Retained as an open string — see below |
| `lang-attribute-unwrapped` | A text element carries an `xml:lang` (or `lang`) attribute | Stored as its plain text value; the attribute is dropped |
| `invalid-period` | The reporting period is unbounded, negative, or begins after it ends | Report is still stored; the malformed period is retained and flagged |
| `obsolete-pct` | An `rfc9990`-generation report still carries `<pct>` | Value retained for compatibility, flagged obsolete |
| `zero-record-report` | The report has metadata and policy but no `<record>` elements | Report stored with zero records |
| `xml-parse-error` | A syntax error the parser recovered from mid-stream | Recorded; may or may not be fatal depending on whether it set `parserError` |
| `missing-root-close` | The `feedback` root was never closed | Recorded; report is not stored (`ok: false`) since this always accompanies a parse failure |

All of the deviations above (except the fatal ones) are exercised against real-reporter shapes in
`test/fixtures/ingest/deviations/`, whose manifest marks each as `observedInWild: true` — including
duplicate report IDs across separate report bodies (handled at storage time, not by this parser
rejecting the second occurrence) and both the compressed and fully-expanded IPv6
representations.

**Open-enum policy.** `unknown-reason-type` is the concrete instance of a general rule: a value from
a registered enumeration that the parser does not recognise is **retained as a string with a
warning, never rejected**. A reporter emitting a value that has never existed in any RFC is a
reporting fact about that reporter, not a parser defect — rejecting the report would throw away
everything else it carries over one field. The known policy-override reason types are exported as
`KNOWN_POLICY_REASON_TYPES` (`src/ingest/parse/aggregate.ts:44`); the fixture corpus specifically
exercises a non-standard reason type (`arc`).

## DMARC failure reports

`src/ingest/parse/failure.ts`. <span class="status-implemented">Implemented</span>.

**Approach.** RFC 9991 failure reports are Abuse Reporting Format (ARF) messages: a
`multipart/report; report-type=feedback-report` MIME envelope carrying, in order, a human-readable
part, a `message/feedback-report` machine-readable field list, and a `message/rfc822` (or
`text/rfc822-headers`) original-message part. The parser uses `postal-mime` to unwrap the MIME
structure, then hand-parses the machine-readable part as RFC 5322-style field lines (name, colon,
value, with folded continuation lines), not as free-form text.

**Hard failures.** The parser rejects outright (returns `ok: false`, one `error` string, and no
stored report) for: exceeding the message or feedback-part byte ceilings, an empty document, a MIME
structure `postal-mime` cannot parse within its own limits, a top-level MIME type that is not
`multipart/report` with `report-type=feedback-report`, a missing `message/feedback-report` part, a
missing original-message part, the two parts appearing out of order, an unexpected fourth MIME part,
a missing human-readable part, a missing required field
(`feedback-type`, `user-agent`, `version`, `auth-failure`), a field that may appear only once
appearing twice, an unsupported `feedback-type` (only `auth-failure` is accepted), conflicting
`Arrival-Date`/`Received-Date` fields, and several structurally invalid field values (see the table
below — most per-field problems are non-fatal, but a handful set `state.invalid = true` and fail the
whole report).

### Non-fatal deviations retained

| Warning code | Meaning | What the parser does with the value |
|---|---|---|
| `unknown-auth-failure` | An `Auth-Failure` value is not one of the registered types (`adsp`, `bodyhash`, `revoked`, `signature`, `spf`, `dmarc`) | Retained as an open string |
| `received-date-alias` | `Received-Date` is present and `Arrival-Date` is not | The historic field name is accepted as an alias for `Arrival-Date` |
| `pre-rfc9991-field` | `Identity-Alignment` (or a field it implies, e.g. `DKIM-Domain`/`SPF-DNS`) is absent | The pre-RFC-9991 report shape is retained rather than rejected |
| `field-comments-normalized` | A token field (e.g. `Feedback-Type`, `Delivery-Result`) carries trailing comment text | Comment text is stripped; the token is kept |
| `invalid-domain-field` | An address-bearing field (e.g. `Original-Mail-From`) has no extractable domain | The domain value is discarded (`null`); the rest of the report is kept |
| `ipv6-normalized` | `Source-IP` used a non-canonical IPv6 form | Stored in canonical form |
| `invalid-base64` | A DKIM canonicalized-header/body field is not valid base64 | Field stored as `null` |
| `unquoted-structured-field` | A quoted ARF structured field (e.g. `DKIM-ADSP-DNS`) was not actually quoted | Value retained without unquoting |
| `invalid-spf-dns` | `SPF-DNS` does not contain an RRTYPE, domain, and record separated by colons | An empty structured record is retained alongside the raw value |
| `orphan-folded-line` | A folded continuation line has no preceding field to attach to | Line is dropped; parsing continues |

Several field-level problems (`duplicate-field`, `invalid-feedback-field`,
`invalid-feedback-field-name`, `invalid-identity-alignment`, `invalid-integer`,
`integer-out-of-range`, `feedback-line-too-long`, `feedback-field-too-long`,
`feedback-field-count-exceeded`) are recorded as warnings but also set `state.invalid = true`,
failing the whole report rather than just the one field — the field-level table above lists only the
codes that leave the rest of the report intact.

**Open-enum policy.** `unknown-auth-failure` is the failure-parser instance of the same rule as the
aggregate parser: an unregistered `Auth-Failure` value is retained as an open string, not rejected.

**Legacy field alias.** `Received-Date` (the field name used before `Arrival-Date` was
standardised) is accepted wherever `Arrival-Date` is expected, with a warning recording that the
alias was used.

**Pre-standardisation shape.** A failure report that omits `Identity-Alignment` — the field RFC 9991
added — and its conditionally-required companions is not rejected; it is retained with
`pre-rfc9991-field` warnings recording exactly which fields were absent, one per field.

## SMTP TLS reports

`src/ingest/parse/tlsrpt.ts`. <span class="status-implemented">Implemented</span>.

**Approach.** SMTP TLS reports are JSON, validated field-by-field against the RFC 8460 report shape
— a hand-written recursive-descent validator over `unknown`, not a schema-validation library. Each
field function (`requiredString`, `requiredRecord`, `requiredCount`, `normalisedEnum`, …) records a
warning and either returns a usable value or `null`; the caller decides whether a `null` at that
position fails the enclosing object.

**Hard failures.** A non-object root, a non-array `policies` list, an empty `policies` array, or any
required field (`organization-name`, `date-range` with valid start/end datetimes, `contact-info`,
`report-id`, and every policy's `policy-type`, `policy-string` (unless `policy-type` is
`no-policy-found`), `policy-domain`, summary session counts) missing or of the wrong JSON type fails
the report.

### Non-fatal deviations retained

| Warning code | Meaning | What the parser does with the value |
|---|---|---|
| `mixed-case-enum` | `policy-type` or `result-type` is not lowercase | Value is lowercased and stored |
| `unknown-result-type` | A failure detail's `result-type` is not one of the eleven registered TLS-RPT result types | Retained as an open string; `operationalMeaning` is `null` instead of the registered description |
| `legacy-field-name` | A failure detail uses `additional-info-uri` instead of `additional-information` | The legacy RFC 8460 field name is accepted as an alias |
| `ipv6-normalized` | `sending-mta-ip` or `receiving-ip` used a non-canonical IPv6 form | Stored in canonical form |
| `empty-field` | An optional string field is present but empty after trimming | Treated as absent (`null`) |
| `invalid-period` | The report's date range starts after it ends | The parser retains the period and warns; storage rejects the report |
| `invalid-field` / `missing-field` | A field has the wrong JSON type, or an optional field is entirely absent | Optional fields become `null`; a required field at this position fails the enclosing object |

Storage also applies the [TLS report limits](../operations/limits.md#decoder-and-receipt-limits).

**`no-policy-found` and `policy-string`.** RFC 8460 §4.4 defines three policy types
(`tlsa`, `sts`, `no-policy-found`); `policy-string` encodes the policy that was applied, so when no
policy was found there is nothing for it to encode. The parser makes `policy-string` optional
specifically when `policy-type` is `no-policy-found`, rather than rejecting every report for a domain
that has not deployed MTA-STS or DANE — the source comment
(`src/ingest/parse/tlsrpt.ts:281`) records this as a deliberate choice, since that population is the
one this product most needs visibility into.

**Open-enum policy.** `unknown-result-type` follows the same rule as the other two parsers: an
unregistered TLS failure result type is a reporting fact, retained as an open string rather than
rejected. `TLS_RPT_RESULT_TYPE_MEANINGS` (`src/ingest/parse/tlsrpt.ts:22`) holds the eleven
registered types and their operational meaning; an unrecognised type gets no meaning text but is not
discarded.

**Legacy field alias.** `additional-info-uri`, the field name used before RFC 8460 settled on
`additional-information`, is accepted as an alias wherever `additional-information` is expected.
