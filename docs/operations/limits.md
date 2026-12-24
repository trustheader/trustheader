---
kind: reference
reader: operator
---

# Ingest and API limits

Every report-receiving path treats its input as hostile. This page records the ceilings enforced by
the current implementation and the rate limits applied before a request or message is admitted. A
limit is not a promise that a payload below it is valid: content must still pass the relevant format,
schema, and storage checks.

## Configured deployment ceilings

The processor passes both values as required positive integers before processing an archived report
(`src/workers/processor.ts`). The tracked processor and
public Worker configuration set the applicable byte ceilings to 25 MiB (26,214,400 bytes):

| Limit | Configuration key | Current value | Where it applies |
| --- | --- | --- | --- |
| Raw report size | `MAX_RAW_REPORT_BYTES` | 25 MiB | The public TLS-report endpoint and authenticated report-import route reject a larger declared or streamed request; the processor also bounds archived input before decoding (`src/ingest/tlsrpt-http.ts`, `src/api/report-import.ts`, `src/storage/report-processor.ts`). |
| Total decoded output | `MAX_DECOMPRESSED_BYTES` | 25 MiB | The decoder accounts for output across every container and attachment in one receipt, and rejects the receipt once it exceeds the configured total (`src/ingest/decode/unwrap.ts`). |

The processor and public endpoint values are declared in `wrangler.jsonc`. A self-hosted deployment
can set different positive integer values; an invalid value leaves the relevant Worker unavailable
rather than silently falling back.

## Decoder and receipt limits

The following implementation defaults remain in force unless the relevant decoding call supplies an
override. They are deliberately documented as defaults, not deployment configuration.

| Limit | Value | Scope | Implementation reference |
| --- | ---: | --- | --- |
| Compressed container size | 32 MiB | A gzip or ZIP container before expansion | `src/ingest/decode/limits.ts`, `src/ingest/decode/gzip.ts`, `src/ingest/decode/zip.ts` |
| Nested container depth | 4 levels | Gzip and ZIP nesting | `src/ingest/decode/limits.ts`, `src/ingest/decode/hardening.ts` |
| MIME nesting depth | 16 levels | General receipt MIME parsing | `src/ingest/decode/mime.ts` |
| MIME header bytes | 256 KiB | General receipt MIME parsing | `src/ingest/decode/mime.ts` |
| XML nesting depth | 64 elements | Aggregate-report parser | `src/ingest/parse/aggregate.ts` |
| XML text node | 1 MiB | One aggregate-report text node | `src/ingest/parse/aggregate.ts` |
| XML input chunk | 16 Ki code units | One aggregate-parser write | `src/ingest/parse/aggregate.ts` |

The aggregate parser rejects `DOCTYPE` and `ENTITY` declarations before handing input to an XML
parser (`src/ingest/decode/hardening.ts`).

Failure-report parsing has narrower, type-specific limits:

| Limit | Value |
| --- | ---: |
| Entire failure-report message | 8 MiB |
| Machine-readable feedback body | 1 MiB |
| One feedback field | 256 KiB |
| Feedback fields | 1,024 |
| Failure-report MIME nesting | 32 levels |
| Failure-report MIME headers | 256 KiB |

These limits and their enforcement are defined in `src/ingest/parse/failure.ts`.

TLS report storage rejects a report with more than 100 policies, more than 1000 failure details,
or a session-count field outside `0` to `1000000000`. All policies must name the same policy
domain, and the reporting period must be ordered, non-negative and end no more than 86400 seconds
after receipt (`src/features/tls/report-writer.ts`). These checks run after parsing.

Each receipt shares one cardinality budget across decoding, parsing, and storage. Exceeding a budget
causes a hostile-input rejection (`src/ingest/budget.ts`).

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

## API request bodies

Every API route that reads a JSON body stops at a size limit chosen for that route. The limit and the
reason for it are written beside the route in `src/api/`. Limits run from 1 KiB for a single choice to
512 KiB for an alert rule that lists many domains. A longer body gets `413`, and a body that is not
complete gets `400`. Hosted SPF, proof DNS, relay, initial MTA-STS, roles, inbound capture, spam check
and report import answer `400` in both cases.

## Admission and API rate limits

| Surface | Limit | Key | Rejection behaviour |
| --- | --- | --- | --- |
| SMTP report ingest | 120 messages per 60 seconds per recipient, with a 30-message sender-domain sub-budget at that default (`INGEST_RECIPIENT_WINDOW_LIMIT`) | Normalised recipient, and normalised recipient plus envelope sender domain; limiter keys are SHA-256 digests | The SMTP message is rejected before archival or queueing (`wrangler.jsonc`, `src/ingest/smtp-admission.ts`, `src/workers/ingest.ts`). |
| Public SMTP TLS report HTTP endpoint | 100 requests per 60 seconds | Tenant and client address | The endpoint returns `429` with `Retry-After: 60`; a missing client address is not admitted (`wrangler.jsonc`, `src/workers/public.ts`, `src/ingest/tlsrpt-http.ts`). |
| Authenticated application API | 100 admitted requests in a rolling 60-second window | Verified Access subject, or verified service common name | The API returns `429` with a calculated `Retry-After` value (`src/coordination/authenticated-api-rate-limiter.ts`, `src/api/rate-limit.ts`). |

Rate limits are admission controls, not a substitute for the content and size ceilings above. When a
required limiter binding is unavailable, the SMTP ingest path fails closed (`src/workers/ingest.ts`).

For other recipient limits, the sender-domain target is one quarter of the configured limit,
rounded down to at least one. The rate limiter uses a weighted increment, so the effective limit is
the configured limit divided by that increment, rounded up. A recipient limit of one has only the
shared recipient budget. Empty and invalid envelope sender domains each share their own sub-budget.

### Inbound-copy admission

Inbound-copy analysis has an independent, tenant-scoped admission policy. The deployment values are
declared in the ingest configuration, and the admission code requires both values to be present,
canonical positive integers. They are not runtime fallbacks: a missing or malformed value refuses
admission rather than silently selecting the source constant's value
(`src/ingest/inbound/admission.ts`).

| Limit | Configuration key | Tracked default | Window | Source |
| --- | --- | ---: | --- | --- |
| Per-tenant inbound-copy rate | `INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE` | 60 messages | Fixed 60-second bucket | `INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute`, `INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute`, and `INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.rate` in `src/ingest/inbound/admission.ts`; tracked in `wrangler.jsonc` |
| Per-tenant daily inbound-copy cardinality | `INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY` | 10,000 messages | UTC day (86,400-second bucket) | `INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay`, `INBOUND_COPY_ADMISSION_DEFAULTS.tenantCardinalityMessagesPerDay`, and `INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.daily` in `src/ingest/inbound/admission.ts`; tracked in `wrangler.jsonc` |
| Raw inbound message size | Not configurable by this policy | 25 MiB (26,214,400 bytes) | Per message | `INBOUND_MESSAGE_MAX_BYTES` in `src/ingest/inbound/admission.ts`, enforced at the edge in `src/ingest/inbound/edge.ts` |

The daily cardinality value also derives the tenant's daily byte quota: one message equivalent is
256 KiB (`INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES`), so the tracked 10,000-message value is
2,621,440,000 bytes (2,500 MiB). One tenth of the daily message and byte capacity is reserved for
correspondents not yet observed in that UTC day: 1,000 messages and 262,144,000 bytes at the
tracked default. These are derived values, not additional configuration keys
(`src/ingest/inbound/admission.ts`).

Admission is per tenant because the state Durable Object is addressed by the resolved tenant ID
(`src/workers/ingest.ts`). A reservation checks the
novelty reserve first, then the daily byte quota, the 60-second message rate, and the UTC-day
cardinality; successful reservations increment all three counters atomically
(`src/ingest/inbound/admission-state.ts`).
An already-observed correspondent cannot consume the protected novelty reserve, so it can receive
`fairness-reserved` before the overall daily limit; a new correspondent can use that reserve
(`src/ingest/inbound/admission-state.ts`).

When admission or bounded header extraction refuses a copy for an invalid or oversized raw size,
disabled or unavailable analysis, an unknown/inactive/ambiguous recipient, a deterministic
extraction bound, missing or invalid configuration, an unavailable correspondent identity, an
unavailable admission policy, a quota/rate/cardinality bound, or the novelty reserve, the edge
cancels or has already consumed only the bounded extraction stream, sends a permanent SMTP
rejection, and queues no inbound-copy message. Capacity and policy refusals use the same external
reason, `inbound analysis capacity unavailable`, so the pseudonymous consuming correspondent key is
not exposed to the sender; extraction rejections use the closed reason from
`INBOUND_EXTRACTION_REJECTION_REASONS`; for those admission outcomes, the structured log retains
the internal reason and bound for operator diagnostics (`src/ingest/inbound/edge.ts`).
