# Ingest and API limits

Every report-receiving path treats its input as hostile. This page records the ceilings enforced by
the current implementation and the rate limits applied before a request or message is admitted. A
limit is not a promise that a payload below it is valid: content must still pass the relevant format,
schema, and storage checks.

## Configured deployment ceilings

The processor passes both values as required positive integers before processing an archived report
([src/workers/processor.ts:798-808](../../src/workers/processor.ts)). The tracked processor and
public Worker configuration set the applicable byte ceilings to 25 MiB (26,214,400 bytes):

| Limit | Configuration key | Current value | Where it applies |
| --- | --- | --- | --- |
| Raw report size | `MAX_RAW_REPORT_BYTES` | 25 MiB | The public TLS-report endpoint and authenticated report-import route reject a larger declared or streamed request; the processor also bounds archived input before decoding. [src/ingest/tlsrpt-http.ts:93-114](../../src/ingest/tlsrpt-http.ts), [src/api/report-import.ts:194-216](../../src/api/report-import.ts), [src/storage/report-processor.ts:120-158](../../src/storage/report-processor.ts) |
| Total decoded output | `MAX_DECOMPRESSED_BYTES` | 25 MiB | The decoder accounts for output across every container and attachment in one receipt, and rejects the receipt once it exceeds the configured total. [src/ingest/decode/unwrap.ts:32-45](../../src/ingest/decode/unwrap.ts), [src/ingest/decode/unwrap.ts:102-110](../../src/ingest/decode/unwrap.ts) |

The processor values are in [wrangler.jsonc:203-214](../../wrangler.jsonc), and the public endpoint's
raw-byte value is in [wrangler.jsonc:539-545](../../wrangler.jsonc). A self-hosted deployment can set
different positive integer values; an invalid value leaves the relevant Worker unavailable rather than
silently falling back.

## Decoder and receipt limits

The following implementation defaults remain in force unless the relevant decoding call supplies an
override. They are deliberately documented as defaults, not deployment configuration.

| Limit | Value | Scope | Implementation reference |
| --- | ---: | --- | --- |
| Compressed container size | 32 MiB | A gzip or ZIP container before expansion | [src/ingest/decode/limits.ts:7-9](../../src/ingest/decode/limits.ts), [src/ingest/decode/gzip.ts:54-72](../../src/ingest/decode/gzip.ts), [src/ingest/decode/zip.ts:112-120](../../src/ingest/decode/zip.ts) |
| Nested container depth | 4 levels | Gzip and ZIP nesting | [src/ingest/decode/limits.ts:7-9](../../src/ingest/decode/limits.ts), [src/ingest/decode/hardening.ts:28-35](../../src/ingest/decode/hardening.ts) |
| MIME nesting depth | 16 levels | General receipt MIME parsing | [src/ingest/decode/mime.ts:47-63](../../src/ingest/decode/mime.ts) |
| MIME header bytes | 256 KiB | General receipt MIME parsing | [src/ingest/decode/mime.ts:47-63](../../src/ingest/decode/mime.ts) |
| XML nesting depth | 64 elements | Aggregate-report parser | [src/ingest/parse/aggregate.ts:34-40](../../src/ingest/parse/aggregate.ts), [src/ingest/parse/aggregate.ts:426-435](../../src/ingest/parse/aggregate.ts) |
| XML text node | 1 MiB | One aggregate-report text node | [src/ingest/parse/aggregate.ts:36-40](../../src/ingest/parse/aggregate.ts), [src/ingest/parse/aggregate.ts:661-675](../../src/ingest/parse/aggregate.ts) |
| XML input chunk | 16 Ki code units | One aggregate-parser write | [src/ingest/parse/aggregate.ts:36-40](../../src/ingest/parse/aggregate.ts), [src/ingest/parse/aggregate.ts:803-816](../../src/ingest/parse/aggregate.ts) |

The aggregate parser rejects `DOCTYPE` and `ENTITY` declarations before handing input to an XML
parser ([src/ingest/decode/hardening.ts:4-17](../../src/ingest/decode/hardening.ts)).

Failure-report parsing has narrower, type-specific limits:

| Limit | Value |
| --- | ---: |
| Entire failure-report message | 8 MiB |
| Machine-readable feedback body | 1 MiB |
| One feedback field | 256 KiB |
| Feedback fields | 1,024 |
| Failure-report MIME nesting | 32 levels |
| Failure-report MIME headers | 256 KiB |

These limits and their enforcement are defined in
[src/ingest/parse/failure.ts:13-18](../../src/ingest/parse/failure.ts) and
[src/ingest/parse/failure.ts:143-175](../../src/ingest/parse/failure.ts).

Each receipt shares one cardinality budget across decoding, parsing, and storage. Exceeding a budget
causes a hostile-input rejection. [src/ingest/budget.ts:20-30](../../src/ingest/budget.ts)

| Budget dimension | Maximum per receipt |
| --- | ---: |
| MIME headers | 1,024 |
| MIME parts | 128 |
| MIME attachments | 64 |
| Archive entries | 128 |
| Aggregate records | 4,096 |
| Parsed child values | 8,192 |
| Parse warnings | 256 |
| D1 logical rows | 12,500 |
| D1 statements | 900 |

## Admission and API rate limits

| Surface | Limit | Key | Rejection behaviour |
| --- | --- | --- | --- |
| SMTP report ingest | 120 messages per 60 seconds (`INGEST_RECIPIENT_WINDOW_LIMIT`) | One normalized recipient; the stored limiter key is a SHA-256 digest of that recipient | The SMTP message is rejected before archival or queueing. [wrangler.jsonc:46-54](../../wrangler.jsonc), [wrangler.jsonc:71-79](../../wrangler.jsonc), [src/ingest/smtp-admission.ts:15-46](../../src/ingest/smtp-admission.ts), [src/workers/ingest.ts:158-184](../../src/workers/ingest.ts) |
| Public SMTP TLS report HTTP endpoint | 100 requests per 60 seconds | Tenant and client address | The endpoint returns `429` with `Retry-After: 60`; a missing client address is not admitted. [wrangler.jsonc:526-534](../../wrangler.jsonc), [src/workers/public.ts:38-49](../../src/workers/public.ts), [src/ingest/tlsrpt-http.ts:75-86](../../src/ingest/tlsrpt-http.ts) |
| Authenticated application API | 100 admitted requests in a rolling 60-second window | Verified Access subject, or verified service common name | The API returns `429` with a calculated `Retry-After` value. [src/coordination/authenticated-api-rate-limiter.ts:1-2](../../src/coordination/authenticated-api-rate-limiter.ts), [src/coordination/authenticated-api-rate-limiter.ts:32-64](../../src/coordination/authenticated-api-rate-limiter.ts), [src/api/rate-limit.ts:8-49](../../src/api/rate-limit.ts) |

Rate limits are admission controls, not a substitute for the content and size ceilings above. When a
required limiter binding is unavailable, the SMTP ingest path fails closed
([src/workers/ingest.ts:139-148](../../src/workers/ingest.ts)).
