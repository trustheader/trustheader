---
kind: explanation
reader: operator
---

# Hostile input handling

The report ingest address is published in DNS. Anyone can mail it anything, and there is no
authentication on that address — the same is true of the anonymous HTTPS TLS report endpoint. Every
byte that reaches a parser in this system has to survive an untrusted sender first.

!!! danger
    These defences are **mandatory**, not defence in depth to be added later. A new parsing path
    that reads sender-controlled bytes — a new report type, a new archive extraction step, a new
    MIME part handler — **must** route through the guards on this page before it touches a parser.
    A path that bypasses them is a remote denial-of-service against a publicly reachable Worker.

## Enforced limits

All limits below are <span class="status-implemented">Implemented</span> unless marked otherwise. "Configuration key"
is the `wrangler.jsonc` variable that overrides the default; where none is listed, the code exposes
no override and every deployment gets the compiled-in default.

| Limit | Defends against | Constant | Default | Configuration key | Enforced in |
|---|---|---|---|---|---|
| DOCTYPE/ENTITY byte guard | Entity-expansion and external-entity attacks, before any parser runs | — | — (always on) | none | `assertNoDoctypeOrEntity`, `src/ingest/decode/hardening.ts:9` |
| DOCTYPE rejection inside the XML parser | The same class of attack, as a second independent layer inside the SAX parser itself | — | — (always on) | none | `parser.on("doctype", …)` in `src/ingest/parse/aggregate.ts:633` and the `SaxesParser` used by `parseXmlRoot`, `src/ingest/decode/xml.ts` |
| XML entity restriction | Any entity beyond the five predefined XML entities | `SAFE_XML_ENTITIES` | `amp`, `apos`, `gt`, `lt`, `quot` only — no DTD entity table is ever installed | none | `src/ingest/parse/aggregate.ts:40`, set on the parser as `parser.ENTITIES` |
| Cumulative decompressed-size ceiling | Zip/gzip bombs, across an entire nested container tree | `DEFAULT_MAX_DECOMPRESSED_BYTES` | 8 MiB | `maxDecompressedBytes` (mail path); `MAX_DECOMPRESSED_BYTES` Worker var, read by `report-processor.ts` | `assertDecompressedSize` / the running `budget.decompressedBytes` counter in `src/ingest/decode/unwrap.ts` |
| Compressed-input ceiling | An oversized compressed body before it is even opened | `DEFAULT_MAX_COMPRESSED_BYTES` | 32 MiB | none for gzip/zip decode itself; the archived-object read ceiling is `MAX_RAW_REPORT_BYTES` (`src/storage/report-processor.ts:425`) | `src/ingest/decode/gzip.ts:67`, `src/ingest/decode/zip.ts:114` |
| Container nesting depth | Deeply nested gzip-in-zip-in-gzip containers | `DEFAULT_MAX_CONTAINER_DEPTH` | 4 | none | `assertContainerDepth`, `src/ingest/decode/hardening.ts:28`, checked on every gzip/zip descent in `src/ingest/decode/unwrap.ts` |
| XML element depth | Deeply nested XML elements as a resource-exhaustion vector independent of compression | `MAX_XML_DEPTH` | 64 | none | `parseXmlRoot`, `src/ingest/decode/xml.ts`, during report type detection, and again in `src/ingest/parse/aggregate.ts` |
| XML element count | A wide document of many small elements | `MAX_XML_ELEMENTS` | 250,000 | none | `parseXmlRoot`, `src/ingest/decode/xml.ts` |
| XML attributes on one element | One element with a very long attribute list | `MAX_XML_ATTRIBUTES_PER_ELEMENT` | 256 | none | `parseXmlRoot`, `src/ingest/decode/xml.ts` |
| JSON depth | Deeply nested JSON | `MAX_JSON_DEPTH` | 64 | none | `assertJsonStructure`, `src/ingest/decode/hardening.ts`, before every `JSON.parse` of report bytes |
| JSON structure | A wide document that allocates a value for every few bytes | `MAX_JSON_STRUCTURAL_TOKENS` | 250,000 opening brackets and commas | none | `assertJsonStructure`, `src/ingest/decode/hardening.ts` |
| Single XML text node length | An unbounded text node inside one element | `MAX_TEXT_LENGTH` | 1,048,576 bytes | none | `appendText`, `src/ingest/parse/aggregate.ts:603` |
| Raw archived-payload read ceiling | An oversized object read back from the archive during processing | — | 26,214,400 bytes as currently deployed (falls back to `DEFAULT_MAX_COMPRESSED_BYTES`, 32 MiB, if unset) | `MAX_RAW_REPORT_BYTES` | `readBoundedArchive`, `src/storage/report-processor.ts:725` |
| HTTPS request body ceiling | An oversized TLS-RPT submission, checked against both the declared and the observed size | — | matches the deployed `MAX_RAW_REPORT_BYTES` | `MAX_RAW_REPORT_BYTES` | `src/ingest/tlsrpt-http.ts:101` (declared `Content-Length`) and `:166` (`enforceMaximumBytes`, streamed observed size) |
| Failure-report message byte ceiling | An oversized RFC 9991 MIME message | `MAX_FAILURE_MESSAGE_BYTES` | 8 MiB | none | `src/ingest/parse/failure.ts:12` |
| Failure-report machine-readable part ceiling | An oversized `message/feedback-report` part specifically | `MAX_FEEDBACK_BODY_BYTES` | 1 MiB | none | `src/ingest/parse/failure.ts:13` |
| Failure-report field line length | One unbounded field value/folded continuation | `MAX_FEEDBACK_FIELD_LENGTH` | 262,144 bytes | none | `appendBounded`, `src/ingest/parse/failure.ts:659` |
| Failure-report field count | Unbounded field lines inside one feedback part | `MAX_FEEDBACK_FIELDS` | 1,024 | none | `storeFeedbackField`, `src/ingest/parse/failure.ts:648` |
| MIME nesting depth (failure report) | Deeply nested `message/rfc822` parts inside the ARF envelope | `MAX_MIME_NESTING_DEPTH` | 32 | none | passed into `PostalMime.parse`, `src/ingest/parse/failure.ts:16` |
| MIME headers size (failure report) | An oversized header block | `MAX_MIME_HEADERS_SIZE` | 262,144 bytes | none | `src/ingest/parse/failure.ts:17` |
| MIME nesting depth (general mail ingest) | Deeply nested multipart mail | `DEFAULT_MIME_NESTING_DEPTH` | 16 | `maxNestingDepth` | `src/ingest/decode/mime.ts:47` |
| MIME headers size (general mail ingest) | An oversized header block on the ingest path | `DEFAULT_MIME_HEADERS_SIZE` | 262,144 bytes | `maxHeadersSize` | `src/ingest/decode/mime.ts:48` |
| Per-receipt cardinality budget | Wide-not-deep exhaustion — see below | `RECEIPT_INGEST_BUDGET_LIMITS` | see table below | none | `src/ingest/budget.ts` |

## Two independent DOCTYPE/ENTITY layers

The DOCTYPE and ENTITY guard is enforced twice, deliberately, because the two layers see the input
at different points and neither is redundant:

1. **A byte-level guard before any parser runs.** `assertNoDoctypeOrEntity` (`src/ingest/decode/hardening.ts:9`)
   decodes the candidate bytes as UTF-8 and rejects any occurrence of `<!DOCTYPE` or `<!ENTITY`
   (case-insensitive) with a regular expression, before the bytes are handed to any XML parser. It
   runs on every unwrapped leaf and on every gzip/zip container's decompressed output
   (`src/ingest/decode/unwrap.ts:59,80,89`) and again on failure-report bytes immediately before
   parsing (`src/storage/report-processor.ts:284`).
2. **A parser-level rejection inside the XML parser itself.** The `SaxesParser` instances used by
   `parseXmlRoot` (`src/ingest/decode/xml.ts`) and by the aggregate report parser
   (`src/ingest/parse/aggregate.ts:633`) both fail on a `doctype` event, and the aggregate parser
   additionally restricts the parser's entity table to the five predefined XML entities
   (`SAFE_XML_ENTITIES`) with no DTD entity table ever installed.

If the byte-level guard were ever skipped by a new code path, the parser-level rejection is still
there; if a parser were ever swapped for one that does not raise a `doctype` event, the byte-level
guard already ran first. Neither layer alone is the whole defence.

## Per-receipt cardinality budget

A payload cannot exhaust the system by being **wide** instead of deep — many small elements instead
of one large or deeply nested one. `ReceiptIngestBudget` (`src/ingest/budget.ts`) is one counter
object, created once per queue message and threaded through MIME parsing, archive extraction, XML
parsing, JSON parsing, warning emission, and the database write path for that one receipt:

| Dimension | Maximum | What it counts |
|---|---|---|
| `mimeHeaders` | 1,024 | MIME headers parsed for the message |
| `mimeParts` | 128 | MIME body parts encountered |
| `mimeAttachments` | 64 | MIME attachments extracted |
| `mimeBodyLines` | 500,000 | Physical lines in MIME bodies |
| `archiveEntries` | 128 | ZIP central-directory entries |
| `aggregateRecords` | 4,096 | `<record>` elements in one aggregate report |
| `parsedChildren` | 8,192 | Structural children charged across unwrapped payloads, DKIM/SPF/reason elements, TLS-RPT policies and failure details |
| `parseWarnings` | 256 | Non-fatal parser warnings emitted for one receipt |
| `d1LogicalRows` | 12,500 | Logical D1 rows written for one receipt |
| `d1Statements` | 900 | D1 statements executed for one receipt |

`mimeHeaders`, `mimeParts`, `mimeAttachments`, and `mimeBodyLines` are charged directly by the MIME library through
`ReceiptIngestBudget.allocationGuard` (`src/ingest/budget.ts:64`), which is passed into `PostalMime`
as its own allocation guard — the budget is enforced *inside* the third-party parser's allocation
loop, not only checked after the fact.

**Exceeding any single dimension throws `ReceiptIngestBudgetError`** (`src/ingest/budget.ts:69`), a
subtype of `DecodeError` with code `cardinality-budget-exceeded`. Every call site in the storage
processor that can throw this error catches it and converts it into a `PermanentQueueFailure`
(`src/storage/report-processor.ts` — every `ReceiptIngestBudgetError` catch clause), which is
dead-lettered rather than retried. **Retrying would be wrong**: the budget is deterministic given the
same bytes, so a retry would reliably exceed the same dimension again, burning the queue's retry
budget on a receipt that can never succeed. See
[Failure handling](failure-handling.md) for the retry/dead-letter distinction in general.

## Archive-format defences

ZIP handling is bounded before any entry is inflated. `inspectZipCentralDirectory`
(`src/ingest/decode/zip.ts:26`) reads and validates the entire central directory first:

- **Path traversal.** `validateEntryName` (`src/ingest/decode/zip.ts:233`) rejects an entry name
  that is empty, contains a NUL byte, starts with `/` or `\`, or has a `..` path segment.
- **Encrypted entries.** An entry with the general-purpose encryption flag bit set is rejected with
  `unsupported-compression` (`src/ingest/decode/zip.ts:83`).
- **ZIP64.** Any entry whose compressed size, uncompressed size, or local-header offset uses the
  ZIP64 sentinel value (`0xFFFFFFFF`) is rejected outright — the bounded decoder does not support
  ZIP64 (`src/ingest/decode/zip.ts:66`).
- **Multi-disk archives.** An end-of-central-directory record whose disk number, central-directory
  disk number, or per-disk entry count is inconsistent with a single-disk archive is rejected
  (`src/ingest/decode/zip.ts:42`).

Extraction itself (`extractZip`, `src/ingest/decode/zip.ts:107`) re-checks the compressed input
against `maxCompressedBytes`, checks the central directory's *declared* total uncompressed size
against `maxDecompressedBytes` before inflating anything, and then re-checks the *actual* inflated
size against both the per-entry declared size and the running total on every chunk — so a central
directory that under-declares its true output is still caught mid-inflation, not only up front.

Every rejection above is a `DecodeError` (`kind: "malformed-input"`), which the ingest pipeline
treats as an expected hostile-input outcome rather than an internal Worker failure — never thrown as
an unhandled exception, always recorded and turned into a permanent queue failure.
