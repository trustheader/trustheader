---
id: doc-0004
title: Email security domain contract
type: specification
created_date: '2026-08-17 15:29'
updated_date: '2026-10-11 19:20'
---
# Email security domain contract

**Frozen seams.** Every parallel lane codes against this document. Names, shapes, enum values and
config keys here are the interface; changing one is a cross-lane decision, not a lane-local one.

If a lane hits something this contract does not cover, **stop and return the question** rather than
inventing an answer — an invented seam silently diverges from every other lane.

Read alongside the platform feasibility findings doc, which carries the *why* behind these choices.


## 1. Vocabulary

Used consistently in code, schema, UI copy and task descriptions. These words are not
interchangeable and mixing them is the single most common source of confusion in this domain.

| Term | Meaning |
|---|---|
| **Authentication** | Whether SPF or DKIM produced a valid result *in its own terms*, independent of the visible From header |
| **Alignment** | Whether an authenticated identifier matches the RFC5322 From domain, under relaxed or strict mode |
| **Evaluated result** | DMARC's own verdict — authentication AND alignment. Binary pass/fail |
| **Disposition** | What the receiver actually *did* with the message |
| **Published policy** | What the domain's DNS record *asked* receivers to do |
| **Policy domain** | The domain whose DMARC record was evaluated |
| **Monitored domain** | A domain this platform tracks on the operator's behalf |
| **Reporting domain** | The domain this platform receives reports *at* |
| **Source** | A sending IP address observed in a report, plus everything enriched onto it |
| **Reporter** | The organisation that generated a report |
| **Correspondent** | A sender domain observed in inbound mail flow; it is an observed entity, not proof of identity or ownership |
| **Inbound evidence** | A metadata-only, headers-derived record about an inbound copy; it never contains or points to a message body |
| **Verdict provenance** | Who evaluated an authentication verdict and the channel over which that verdict reached this platform |

Disposition and published policy diverge constantly. Never conflate "policy says reject" with "this
mail was rejected".


## 2. Storage layout

### 2.1 R2 — raw archive with a failure-report expiry exception

The archive is the system of record for aggregate and TLS reports. Every future store can be rebuilt by
replaying it, which is why adopting a columnar layer later is a replay rather than a migration.


Aggregate and TLS raw archives remain keep-forever **by default**. An operator may configure
`RAW_ARCHIVE_RETENTION_DAYS`; when present, the bounded daily maintenance schedule expires aggregate
and TLS raw objects older than that window, selecting at most 33 receipt lifecycles and processing
at most 32 per run. The corresponding D1 detail rows and receipt lifecycles remain, with
`raw_deleted_at` set, so deduplicated accounting and derived evidence do not change. Every surface
that would read expired raw bytes states *retention expired*. This configurable window does not
weaken section 12's stricter failure-report expiry.

Unknown objects whose recipient has resolved to a tenant are never deleted or mutated unless section 12 applies. Section 2.2.1 is the narrow exception for an unknown
archive whose recipient never resolves: its raw bytes expire after 30 days. Section 12 is the mandatory exception:
any raw object that contains or is classified as a DMARC failure report is failure-sensitive as a whole
and is deleted on section 12.1's bounded seven-day schedule, including failure-sensitive triage rows
whose primary kind remains `unknown`, `malformed` or `unmonitored`. When a mixed message also yields
valid aggregate or TLS rows, those rows survive the raw expiry and are deliberately non-rebuildable;
this is section 12.1's mixed-message exception to the normal replay guarantee.

```
raw/{report_type}/{received_date}/{ulid}.{ext}
```

- `report_type` — one of `dmarc-aggregate`, `dmarc-failure`, `tlsrpt`, `unknown`
- `received_date` — `YYYY-MM-DD`, the date of receipt, not the report's own period
- `ulid` — lexicographically sortable, generated at ingest
- `ext` — the original extension as received (`gz`, `zip`, `xml`, `json`, `eml`)

Custom metadata on every object:

| Key | Value |
|---|---|
| `envelope-from` | SMTP MAIL FROM |
| `envelope-to` | SMTP RCPT TO |
| `message-id` | From the message headers |
| `received-at` | RFC 3339 timestamp |
| `raw-size` | Bytes as received |
| `sha256` | Hex digest of the raw bytes |

`unknown` is a first-class type, not an error state. An unrecognised payload is archived and flagged
for triage, never dropped.

### 2.2 D1 — rolling detail window

Every table carries `tenant_id TEXT NOT NULL`. Single-tenant deployments use the literal `'default'`.
This is non-negotiable and costs nothing now.

Core tables:

- `tenant` — tenant_id, name, created_at
- `monitored_domain` — tenant_id, domain, added_at, ingest_mode, report_token, is_active
- `report` — one row per successfully parsed report: id, tenant_id, report_type, reporter_org,
  reporter_email, external_report_id, policy_domain, period_start, period_end, r2_key,
  schema_generation, received_at, record_count
- `dmarc_row` — tenant_id, the detail rows: id, report_id FK, source_ip, count, disposition, dkim_evaluated,
  spf_evaluated, header_from, envelope_from, envelope_to
- `dmarc_auth_dkim` — tenant_id, dmarc_row FK, domain, selector, result, human_result (repeatable — model as a
  child collection, never flattened onto the row)
- `dmarc_auth_spf` — tenant_id, dmarc_row FK, domain, scope, result
- `dmarc_override` — tenant_id, dmarc_row FK, reason_type, comment
- `tlsrpt_policy` — tenant_id, id, report FK, policy_type, policy_domain, mx_host, success_count, failure_count
- `tlsrpt_failure` — tenant_id, tlsrpt_policy FK, result_type, sending_mta_ip, receiving_mx_hostname,
  receiving_mx_helo, receiving_ip, failed_session_count, additional_information, failure_reason_code
- `source` — the enrichment cache: tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
  classification, first_seen, last_seen
- `source_label` — tenant_id, source_ip FK, label, note, is_approved, created_at, updated_at
- `assessment_run` — id, tenant_id, domain, started_at, finished_at, score, grade
- `assessment_finding` — tenant_id, assessment_run FK, check_id, status, severity, observed, expected, detail
- `mta_sts_policy` — tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
- `alert_rule` — tenant_id, id, rule_type, config_json, is_enabled, created_at, updated_at
- `alert_event` — tenant_id, id, alert_rule_id FK, domain, event_type, severity, detail, created_at, delivered_at
- `correspondent` — tenant_id, sender_domain, envelope_sender_hmac, header_from_hmac, first_seen,
  last_seen, observed_count; a tenant-scoped inbound sender-domain entity with no message body,
  subject, raw display name or address local part. `envelope_sender_hmac` and `header_from_hmac` are
  salted HMAC-SHA256 values over their respective lowercased full addresses using the existing
  telemetry subject key. First-contact and repeat-sender detection use the D1 index
  `(tenant_id, header_from_hmac)`, because first contact identifies who the recipient sees. Both
  HMACs are non-reversible D1 identities and neither is an Analytics Engine dimension or index
- `inbound_evidence` — tenant_id, id, correspondent FK, received_at, redacted header-derived
  dimensions including `display_name_mismatch`, authentication verdicts and verdict_provenance;
  no body, raw archive key, subject, raw display name or unredacted address local part.
  `display_name_mismatch` is exactly `match | mismatch | no-display-name | unassessable`

`correspondent` and `inbound_evidence` use tenant-inclusive composite keys and foreign keys exactly
as required by this section. A dedicated Analytics Engine rollup uses one tenant-inclusive sampling
index and fixed, bounded metadata dimensions; it never receives bodies, subjects, address local
parts or arbitrary header values.

Internal relational identifiers on `report`, `dmarc_row`, `tlsrpt_policy`, `assessment_run`,
`alert_rule` and `alert_event` are `INTEGER PRIMARY KEY`. `tenant.tenant_id` is `TEXT PRIMARY KEY` and also satisfies the all-tables tenant key.
`monitored_domain`, `source` and `mta_sts_policy` use tenant-scoped composite keys. Every child
relationship is enforced by a tenant-inclusive composite foreign key: `dmarc_row` and
`tlsrpt_policy` reference `report`; `dmarc_auth_dkim`, `dmarc_auth_spf` and `dmarc_override`
reference `dmarc_row`; `tlsrpt_failure` references `tlsrpt_policy`; `source_label` references
`source`; `assessment_finding` references `assessment_run`; and `alert_event` references
`alert_rule`. Parent tables expose matching tenant-inclusive UNIQUE keys, so cross-tenant
references are impossible at the schema level.

**Dedupe key**: `UNIQUE (tenant_id, reporter_email, external_report_id, period_start, period_end)` on
`report`. Not `external_report_id` alone — uniqueness is not guaranteed in practice despite the
spec's MUST, and at least one major reporter sends duplicates.

Enforce dedupe with a D1 UNIQUE constraint, never KV — KV has no atomic compare-and-swap.

### 2.2.1 Named exception — pre-resolution archive lifecycle

An archive received before recipient resolution has no honest tenant owner.
`pre_resolution_ingest_archive` is the primary named exception to section 2.2’s every-table
`tenant_id` rule: it is keyed globally by `r2_key`, carries no `tenant_id`, and records only the
receipt time, permanent recipient-resolution outcome, first observation time, raw-deletion time and
`replay_attempts`, an integer from zero through eight. Existing lifecycle rows begin at zero;
re-parking and dead-letter upserts never reset that lifetime scheduled-replay budget.

`pre_resolution_processing_lease` is the only auxiliary pre-tenant exception. It coordinates
processing, retention and replay for that same unresolved archive lifecycle, carries no `tenant_id`, and is
reference-bound by its `r2_key` primary key to `pre_resolution_ingest_archive(r2_key)` with cascading
deletion. It records only a bounded claim token, a closed processing, retention or replay claim kind, the
claim time and its expiry; it cannot exist without the corresponding global archive lifecycle row.

A bounded scheduled drain claims `replay` for fifteen minutes before sending an archive pointer and
never clears the parent. Only a live replay claim may be atomically taken over by the processing
consumer; its original expiry is preserved. That handoff permits fresh recipient resolution from the
archived envelope without carrying recipient identity or admission authority in the replay message.
Successful processing clears the parent and cascades the lease; unresolved re-parking retains the
replay-derived processing lease until expiry. Live processing and retention claims remain exclusive.
The drain selects at most 32 oldest raw-present candidates per cycle and reuses the existing
five-minute retained-reconciliation trigger; replay failures never fail that scheduled invocation.
Each scheduled replay spends one of eight lifetime attempts in an atomic update fenced by its live
replay claim token and kind, before any R2 read or Queue send. Transient failures also spend an
attempt; an exhausted lifecycle stays available to retention but is no longer selected for replay.
No automatic budget reset or operator retry action is defined by this change.

A dead letter without a resolved tenant always records this pre-resolution lifecycle, whatever its
failure code, and never writes an `ingest_triage` row with an empty tenant. Recognized recipient
resolution outcomes are retained; other failure codes use the existing closed `unknown` outcome.

These exceptions exist to avoid both fabricating ownership under the default tenant and retaining
attack noise forever. Neither table is tenant-owned or exposed by tenant Diagnostics, and neither is
ever summed with tenant receipt identities.

The raw R2 object is deleted at 30 days; the deduplicated lifecycle row is deleted at 90 days.
`r2_key` is the global payload identity and duplicate processing attempts do not create another
row. Maintenance selects at most 33 identities, processes at most 32 per run, deletes raw bytes
before their lifecycle row, and returns an explicit `retention-window` defer decision when another
identity remains.

### 2.3 Analytics Engine — rollups

**Exactly one index field.** Whatever is chosen becomes the sampling unit, so it must have enough
per-key volume that sampling does not corrupt a number presented as exact.

Index representation (UTF-8 byte length, not character count):

- When `{tenant_id}:{policy_domain}` is at most 96 bytes, use that legacy value byte-for-byte.
- When it exceeds 96 bytes, use `sha256-v1:{hex_sha256(length_prefixed_tenant_and_policy_domain)}`. The input is the UTF-8 encoding of the decimal tenant byte length, a colon, the tenant bytes, the decimal policy-domain byte length, a colon, and the policy-domain bytes. The versioned 74-byte result preserves one deterministic sampling key per tenant/domain pair without truncation ambiguity; SHA-256 collision resistance is the grouping boundary.

Existing rollups and queries remain compatible because every previously valid legacy index is unchanged. Over-limit keys could not be written before this revision and therefore have no legacy history. Query builders must derive the index with the same function; `_sample_interval` weighting is unchanged.

Blobs, in fixed positions — position is the contract, changing it silently corrupts history:

| # | Blob |
|---|---|
| 1 | `report_type` |
| 2 | `policy_domain` |
| 3 | `source_ip` |
| 4 | `disposition` |
| 5 | `dkim_evaluated` |
| 6 | `spf_evaluated` |
| 7 | `reporter_org` |
| 8 | `provider_key` |

Doubles: 1 = `message_count`.

**Every aggregate query must weight by `_sample_interval`.** Counts are `SUM(_sample_interval)`, sums
are `SUM(_sample_interval * col)`. A bare `COUNT(*)` undercounts silently.


## 3. Ingest pipeline seams

### 3.1 Queue message

The email handler does the **minimum**: archive to R2, enqueue a pointer, return. All parsing happens
in the Queue consumer, which unlike the email handler has retries and a dead-letter queue.

Never inline raw bytes — the 128 KB message cap makes it unsafe.

```ts
interface IngestMessage {
  tenantId: string;
  r2Key: string;
  reportTypeHint: ReportType;   // from sniffing; the consumer re-verifies
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string | null;
  receivedAt: string;           // RFC 3339
  rawSize: number;
  sha256: string;
  recipientIdentity?: IngestRecipientIdentity;
}

type ReportType = 'dmarc-aggregate' | 'dmarc-failure' | 'tlsrpt' | 'unknown';

type IngestRecipientIdentity =
  | {
      kind: 'central-token';
      reportToken: string;       // the normalised 192-bit local-part token
      recipientDomain: string;   // the configured reporting domain
    }
  | {
      kind: 'per-zone-domain';
      reportToken: null;
      recipientDomain: string;   // the monitored policy domain
    };

type IngestAddressDirectoryResult =
  | {
      status: 'resolved';
      tenantId: string;
      policyDomain: string;
      ingestMode: 'central' | 'per-zone';
    }
  | { status: 'unknown' | 'inactive' | 'removed' | 'ambiguous' }
  | { status: 'unavailable'; detail: string };
```

**Recipient identity is parsed in the email handler; address-directory resolution is not.** Parsing
the envelope recipient is local, deterministic work over strings and cannot lose a message to a
network or storage failure. A central address contributes its token and the reporting domain; a
per-zone address contributes the recipient domain. The parser returns a closed result and never
throws on malformed input. It does not claim a tenant or policy domain from a central token.

The Queue consumer resolves that identity through the durable address directory before MIME decode
or report parsing. This is deliberately on the retriable side of the Queue boundary: D1
unavailability returns `unavailable` and retries, rather than making the non-replayable `email()`
handler lose the report. `unknown`, `inactive`, `removed` and `ambiguous` are permanent routing
outcomes. They archive and enter ingest triage with that exact outcome, then acknowledge without
parsing or analytics; an unavailable lookup retries and is never reported as unknown.
The directory interface is total: its implementation catches storage errors and returns
`unavailable`, so every lookup has a typed outcome and no caller is asked to infer identity from an
exception.

**Failure ordering in `email()` is fixed.** Gate the reporting namespace, parse
`recipientIdentity`, archive and hash the single raw stream, then enqueue the pointer plus identity,
then return. A malformed identity is archived and queued as an unresolvable identity rather than
being parsed or attributed. An archive failure throws before enqueue. A Queue failure occurs only
after the immutable archive exists and is visible as an operational failure that the archive
reprocess route can recover. No D1, KV, service-binding or HTTP lookup is permitted in this handler.

**Migration `0012` adds the non-fallible address directory.** `ingest_address` is tenant-scoped and
stores `policy_domain`, `ingest_mode`, `address_kind`, `address_key`, `state`, `created_at` and
`updated_at`. `state` is exactly `active | inactive | removed`. It has no foreign key to
`monitored_domain`, because a removed address is a tombstone and must outlive the row whose removal
it records. Two partial unique indexes make an active central token and an active per-zone recipient
domain resolve to at most one tenant/domain; a collision fails visibly rather than returning an
arbitrary match.

Onboarding writes `monitored_domain` and its active directory row in one D1 batch. A token-uniqueness
failure discards that token and retries generation before any DNS write. Deactivation changes the
directory row to `inactive`; reactivation restores it to `active`. A mode change marks the old
identity inactive and creates or activates the new one in the same batch as the monitored-domain
update. Removal marks every identity for that tenant/domain `removed` in the same D1 batch that
deletes `monitored_domain` and, where applicable, enqueues the external-authorisation cleanup. The
directory mutation precedes no provider write and is committed with the application row, so neither
a removed domain with an active address nor an active domain with no address can be produced by a
partial D1 success.

**Compatibility is additive in both directions.** Migration `0012` backfills one directory row for
every applied `monitored_domain` row, mapping `is_active = 1` to `active` and `0` to `inactive`.
Domains deleted before `0012` cannot be reconstructed and continue to read as `unknown`; no removed
identity is invented. New producers always write `recipientIdentity`. Existing queued messages omit
it and existing consumers remain valid because the field is optional; the processor reconstructs
the identity from `envelopeTo` before directory resolution. The directory result, not the legacy
`tenantId` field, is authoritative for new attribution, and a disagreement is a permanent
`ambiguous` routing failure rather than a cross-tenant guess.

The named reachable consumers are `POST /api/v1/domains`, which creates the address together with
the monitored domain, and the deployed ingest `email()` handler followed by the processor Queue
consumer, which carries and resolves the identity before parsing. Applied-schema tests must exercise
token collision, inactive and removed tombstones, a mode change, a D1 lookup failure, a legacy Queue
message with no identity, and the existing domain-removal batch including its cleanup foreign keys;
fakes alone do not satisfy this seam.

### 3.2 Format detection

By **magic bytes**, never by filename extension or declared Content-Type. Both are unreliable in
practice.

| Bytes | Format |
|---|---|
| `1f 8b` | gzip |
| `50 4b 03 04` | zip |
| `3c 3f 78 6d` (`<?xm`) or `3c 66 65` (`<fe`) | raw XML |
| `7b` (`{`) | raw JSON |

Unwrap recursively — a compressed container may hold another.

### 3.3 Parser contract

```ts
interface ParseResult<T> {
  ok: boolean;
  schemaGeneration: 'rfc7489' | 'rfc9990';
  data: T | null;
  warnings: ParseWarning[];     // non-fatal deviations, always recorded
  error: string | null;
}
```

`ParseWarning` is a structured, stable record:

```ts
interface ParseWarning {
  code: string;          // stable kebab-case identifier
  message: string;       // safe human-readable explanation
  path: string | null;   // source field path when one is available
}
```

**`warnings` is never dropped.** Real-world deviation is the norm, and the record of what a reporter
got wrong is the raw material for both debugging and the report-authenticity feature.

### 3.4 Mandatory ingest hardening

Applied in this order, before any parser runs:

1. Reject payloads containing `<!DOCTYPE` or `<!ENTITY`. Legitimate reports never use either; this
   closes entity-expansion attacks generically.
2. Enforce a decompressed-size ceiling, streaming — this closes compression bombs that do not use XML
   entities at all.
3. Enforce a nesting-depth ceiling on container unwrapping.

These are not optional. Every payload arrives from an anonymous third party.

### 3.5 Normalisation, applied unconditionally at parse time

- Lowercase every enum value. Mixed case has silently split analytics into duplicate buckets in real
  deployments.
- Unwrap `lang`-attributed fields — they arrive as objects, not strings, whenever a reporter sets the
  attribute.
- Normalise IPv6 to a canonical form. Do not validate shape strictly; expect IPv4-mapped forms.
- Treat empty-but-present elements as absent.
- Store `fo` as a string. Real senders emit combinations like `1:d` that an integer cannot hold.
- Parse `reason_type` as an **open string**. At least one major reporter emits a value that has never
  existed in either RFC's enum; a closed enum rejects real reports.
- Validate `period_start <= period_end` and bound both.


### 3.6 Opt-in inbound-copy analysis

Inbound analysis is metadata-only and defaults off. `INBOUND_ANALYSIS_ENABLED` must be `true` for
the tenant before an inbound copy is admitted. The tokened address shape is
`inbound-<token>@<reporting-domain>`; token resolution is tenant-scoped and an unknown, inactive or
ambiguous token is never attributed by inference. The feature adds no public HTTP endpoint. It
reuses the `ingest` email Worker, the `processor` Worker and the existing retriable Queue boundary.

The queue union gains an `InboundCopyMessage` variant with `kind: "inbound-copy"`. It carries only
an immutable receipt identity, resolved tenant and correspondent identities, receipt time and the
bounded extracted-header representation needed by the processor. It carries no raw body, R2 key,
subject, raw display name or unredacted address local part. Existing report pointers retain their
current shape; a consumer switches on the new discriminator before parsing.

The ingest path derives two non-reversible per-sender identities before discarding the bounded
allowlisted headers. `envelope_sender_hmac` is a salted HMAC-SHA256 over the lowercased full envelope
sender address; `header_from_hmac` is the same derivation over the lowercased full header `From:`
address. Both use the existing telemetry subject key, so no new secret is introduced. Values
deliberately differ between environments because each environment has an independently generated
telemetry subject key, and that difference is part of the isolation boundary. The D1 index is
exactly `(tenant_id, header_from_hmac)`, which supports first-contact and repeat-sender detection at
the identity visible to the recipient. Many mailbox identities may therefore produce distinct
`header_from_hmac` values under one correspondent-domain row. Keeping both identities makes
forwarding divergence visible and preserves the two identities DMARC alignment compares.

`display_name_mismatch` is the bounded enum `match | mismatch | no-display-name | unassessable`.
It compares the display name against the header `From:` address, never the envelope sender, and is
classified at ingest from the allowlisted header fields. `no-display-name` means none was present;
`unassessable` means the comparison could not honestly be made. A boolean is forbidden because it
collapses those two states. The mismatch enum is a permitted low-cardinality Analytics Engine
dimension. Neither `envelope_sender_hmac` nor `header_from_hmac` is permitted there: both are
per-sender and unbounded, so they remain in D1 only and must never be written as an Analytics Engine
dimension or index.

**Bodies are discarded before any write.** The ingest path extracts the bounded allowlisted header
fields while streaming, derives `envelope_sender_hmac`, `header_from_hmac` and
`display_name_mismatch`, applies the
failure-report redaction discipline to subjects and address local parts, and discards the body, raw
display name and raw local part before Queue, D1, Analytics Engine, logging, triage or DLQ work. Raw
inbound copies are never archived in R2. A failure at any stage may retain only the derived bounded
or non-reversible dimensions, a safe reason and aggregate counters; no error or replay path is
allowed to retain the body, raw display name or raw local part. This is deliberately stricter than
section 12's seven-day failure-report archive window.

Verdict provenance extends the existing trusted-authentication-evidence model; it does not create a
second meaning of trust. A verdict embedded in a copy received over an anonymous SMTP journal or
copy route is attacker-controlled and is stored as `unverified-channel`, even when its syntax is
valid. `provider-api` is reserved for evidence obtained over an authenticated provider API whose
transport establishes provenance. ARC evidence is advisory and never upgrades an
`unverified-channel` verdict. Provenance remains first-class on every persisted verdict and every
rollup derived from it.

### 3.7 Isolated release ingest proof

The release probe is not a tenant. Migration 0099 adds a named exception to the tenant-table rule:
`release_ingest_proof` has no tenant key and is queried only by the release proof path. The released
workflow issues a fresh expiring permit using the resolved shared database. The public Worker reserves
exactly `POST /v1/tls?release-proof=v1` with `x-release-proof` set to `<proof-id>.<permit>`. An incomplete
or invalid marker or header fails closed; it never selects the ordinary TLS sink. The shared HTTPS
admission checks still apply. The permit authorises only the canonical bounded synthetic JSON bytes
for that proof ID and is burned by the coordinator before any archive or Queue write.

The proof archives under `release-proof/v1/`, outside the ordinary raw and staging namespaces. Its
`kind: "release-ingest-proof-v1"` Queue envelope carries only the proof identity, deployment attempt,
body digest and expiry. The processor handles this discriminator before ordinary tenant or dead-letter
processing. Only the hardened TLS decode and parser result can produce a receipt. The release waits
for that fresh receipt, not an HTTP acknowledgement. This path does not measure SMTP ingest or tenant
report writes. Proof authority ends at absolute expiry; the existing five-minute processor schedule
reclaims a bounded page of expired proof state and independently sweeps the reserved archive prefix.

## 4. Assessment engine seams

### 4.1 Check identity

Check IDs are **kebab-case, stable, and permanent** — they appear in stored findings, so renaming one
orphans history.

Format: `{category}-{subject}`, e.g. `spf-lookup-count`, `dkim-key-size-weak`,
`dnssec-chain-broken`, `mx-target-is-cname`.

Categories: `spf`, `dkim`, `dmarc`, `mx`, `dnssec`, `tls`, `bimi`, `hygiene`.

`AssessmentContext` is intentionally opaque until the resolver and assessment-orchestration seams are
frozen. Wave 1 exports it as `unknown`; checks may not assume fields that the contract has not yet named.

```ts
type AssessmentContext = unknown;

interface Check {
  id: string;
  category: CheckCategory;
  severity: 'critical' | 'warn' | 'info';
  title: string;
  rationale: string;                   // why it matters, shown in the UI
  remediation: string;                 // what to actually do about it
  run(ctx: AssessmentContext): Promise<Finding>;
}

interface Finding {
  checkId: string;
  status: 'pass' | 'fail' | 'warn' | 'info' | 'skipped' | 'error';
  observed: string | null;
  expected: string | null;
  detail: string | null;
}
```

`skipped` is distinct from `pass` and must never be scored as one. A check that could not run — no
DNSSEC deployed so no chain to grade, no selectors known so no keys to inspect — is not a passing
check, and conflating them inflates the score dishonestly.

### 4.2 DNS access

**All DNS goes through one resolver module.** No lane calls a DoH endpoint directly. This is what
makes caching, request coalescing, and the concurrency cap enforceable in one place.

```ts
interface Resolver {
  query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse>;
}

interface ResolveOpts {
  dnssec?: boolean;      // sets do=1
  checkingDisabled?: boolean;  // sets cd=1 — for the broken-chain differential
  resolver?: 'primary' | 'secondary';  // secondary enables cross-resolver comparison
}
```

**The resolver enforces a bounded concurrency pool.** The runtime caps simultaneous open connections
at 6 across all I/O, so unbounded parallel lookups will stall. Never `Promise.all()` a full check
run.

The broken-chain signal is a `cd=0` versus `cd=1` differential: SERVFAIL with validation enabled but
NOERROR with it disabled means the domain has *broken* DNSSEC — strictly worse than none, because
validating resolvers worldwide will fail all of its records.

### 4.3 Scoring

Grades are computed from findings, weighted by severity, and always show their working — a score with
no visible derivation is not actionable. Skipped checks are excluded from both numerator and
denominator, never counted as passes.


## 5. Configuration keys

Environment and binding names are frozen. A lane needing a new one adds it here first.

| Binding | Type | Purpose |
|---|---|---|
| `DB` | D1 | Detail and metadata |
| `ARCHIVE` | R2 | Raw report archive |
| `REFERENCE_DATA` | R2 | Mutable versioned reference datasets; never raw report archives |
| `ANALYTICS` | Analytics Engine | Rollups |
| `INGEST_QUEUE` | Queue producer/consumer | Ingest pointers |
| `TLSRPT_RATE_LIMITER` | Rate Limiting | Per-client admission for the anonymous HTTPS TLS-report endpoint |
| `RELEASE_PROOF_STATE` | Durable Object | Public-owned `ReleaseProofState`, bound by public and processor; one-shot permit and expiry, never a public status surface |
| `CACHE` | KV | DNS and enrichment caches |
| `EMAIL` | send_email | Outbound alerts and digests |
| `PENDING_CHANGES_WORKFLOW` | Workflows | Durable approval-gated remediation orchestration in the authenticated `app` Worker; class `PendingChangeWorkflow` |
| `HOSTED_ASSETS` | R2 | Hosted BIMI assets; never raw report archives or inbound copies |
| `CHAT_THREAD_STATE` | Durable Object | Public-Worker chat callback thread, replay and rejection state; class `ChatThreadState`, retained for 30 days |
| `CHAT_PRODUCT` | Service binding | Private RPC from the public callback Worker to the authenticated app Worker named `ChatProductEntrypoint`; never a public HTTP route |
| `SLACK_SIGNING_SECRET_STORE` | Secrets Store secret | Environment-specific callback signing secret resolved before Slack request parsing |
| `TEAMS_BOT_CLIENT_SECRET_STORE` | Secrets Store secret | Purpose-bound bot credential used only for authenticated Teams replies after Connector JWT verification |
| `RELAY_CONTROL` | Service binding | Private relay admission and state RPC; the route-less control Worker owns D1 and never owns `EMAIL` |
| `SMTP_PROBE` | Service binding | Private processor-to-probe RPC; the probe Worker has no public route |
| `SMTP_PROBE_CONTAINER` | Durable Object and Container | Singleton SMTP STARTTLS probe runtime; emits only `EHLO` and `STARTTLS` and never a mail transaction |
| `SMTP_PROBE_SIGNING_IDENTITIES_STORE` | Secrets Store secret | Processor-only versioned Ed25519 private JWK ring and active key id |
| `SMTP_PROBE_VERIFYING_IDENTITIES_STORE` | Secrets Store secret | Probe-only versioned Ed25519 public JWK ring with key-id-to-tenant mapping |
| `OTLP_EXPORT_AUTHORIZATION_STORE` | Secrets Store secret | Direct OTLP authorization; when configured its asynchronous read is authoritative and must not fall back to a plain secret on read failure |

| Variable | Meaning |
|---|---|
| `REPORTING_DOMAIN` | The domain reports are received at |
| `OUT_OF_SCOPE_MAIL_DISPOSITION` | Email-handler action for recipients outside `REPORTING_DOMAIN`: `reject`, `drop` or `forward`; defaults to `reject` |
| `OUT_OF_SCOPE_MAIL_FORWARD_TO` | Optional verified, syntactically valid envelope recipient, present only when disposition is `forward`; missing or invalid values fail closed before archive/queue work, and a real address is never committed in tracked configuration |
| `ACCESS_TEAM_DOMAIN` | Cloudflare Access team domain, for JWKS |
| `ACCESS_POLICY_AUD` | Access application AUD tag |
| `DEFAULT_TENANT_ID` | `default` in single-tenant deployments |
| `DETAIL_RETENTION_DAYS` | Rolling D1 window |
| `MAX_DECOMPRESSED_BYTES` | Ingest hardening ceiling |
| `MAX_RAW_REPORT_BYTES` | Raw HTTPS report body ceiling, enforced before archive writes |
| `DNS_RESOLVER_PRIMARY` / `DNS_RESOLVER_SECONDARY` | DoH endpoints |
| `NOTIFICATION_FROM_ADDRESS` | Envelope and header sender for alert and digest mail. Must be on `REPORTING_DOMAIN` and must not be a report ingest address; its mailbox discards inbound mail. Absent or not on the reporting domain fails the email channel closed with a `permanent-failure` attempt rather than sending from a guessed address |
| `RELAY_FROM_ADDRESS` | Fixed platform sender for the separate relay Worker; independent of `NOTIFICATION_FROM_ADDRESS` and `REPORTING_DOMAIN`, and never caller-selected |
| `ACCESS_ADMIN_IDENTITIES` | Secret; comma-separated Access user email and service-token `common_name` identity keys that resolve to `admin` |
| `AUDIT_RETENTION_DAYS` | Append-only audit retention window; defaults to 365 days |
| `ASSESSMENT_SCHEDULE` | Scheduled assessment cadence: `daily` or `twice-daily`; defaults to `daily` |
| `RAW_ARCHIVE_RETENTION_DAYS` | Optional aggregate/TLS raw archive window; absent means keep forever |
| `OTLP_EXPORT_ENDPOINT` | Optional direct OTLP destination endpoint |
| `OTLP_EXPORT_AUTHORIZATION` | Secret authorization value for direct OTLP export |
| `OTLP_DEPLOYMENT_RUN_ID` | Release-automation deployment identity shaped as the workflow run id plus attempt and emitted as `dmarc.deployment.run_id` on direct OTLP resources |
| `MCP_AUTH_TOKEN` | Secret accepted only by the MCP Worker |
| `DEMO_MODE` | Demo-instance indicator; defaults to `false` |
| `INBOUND_ANALYSIS_ENABLED` | Per-tenant opt-in for inbound-copy analysis; defaults to `false` |
| `PUBLIC_HOSTED_ASSET_ORIGIN` | HTTPS origin of the separately deployed public Worker used to render hosted BIMI asset URLs; the app and public Workers use the same tracked origin |
| `SLACK_SIGNING_SECRET` | Optional public-Worker secret for callback signature verification; absent or blank fails every Slack callback closed before parsing or product reads |
| `TEAMS_APP_ID` | Optional public-Worker installation identifier used to resolve the accepted Teams issuer; absent or blank fails every Teams callback closed before parsing or product reads |
| `TEAMS_JWT_AUDIENCE` | Optional public-Worker JWT audience for Teams callbacks; absent or blank fails every Teams callback closed before parsing or product reads |


## 6. Worker boundaries

Separate Workers, because their access requirements differ irreconcilably — this is a security
boundary, not a packaging preference.

| Worker | Trigger | Access |
|---|---|---|
| `ingest` | `email()` handler | Not HTTP; no Access relevance |
| `processor` | Queue consumer, cron | No public surface |
| `report_auth_dns` | Service-binding RPC from `app` | No HTTP surface; tenant-fixed closed capability and sole holder of reporting-zone DNS credentials, with separate typed operations for report authorisation and hosted SPF |
| `app` | HTTP on the dashboard hostname | **Authenticated** — Worker-level Access, `workers_dev = false`, JWT verified in code |
| `public` | HTTP on policy and report-receiving hostnames | **Public by requirement** — no Access application |
| `mcp` | HTTP on its `workers.dev` hostname only | Token-authenticated by `MCP_AUTH_TOKEN`; read-only tools and no mutation route |

`PendingChangeWorkflow` runs only in `app` through `PENDING_CHANGES_WORKFLOW`. It may coordinate
approval, managed-record application, verification and audit transitions, but it creates no public
route and must not publish DNS directly.

The public Worker owns the anonymous `POST /integrations/slack` and `POST /integrations/teams` callbacks. Each platform request is authenticated and replay-checked before its body is parsed, a tenant or identity is resolved, or product data is read. Missing callback configuration fails closed. Only after verification may the Worker resolve the installation, map the chat identity to the existing Access email identity and role, record the attempt, and delegate a typed capability. `CHAT_THREAD_STATE` stores per-thread continuation, replay and rejection state for 30 days; it is coordination state, not product history. Every rejection and action is also appended to the audit history.

**The `public` Worker must never gain a route on the dashboard hostname, and `app` must never serve a
public path.** Keeping them as separate deployables is what makes that mistake impossible rather than
merely discouraged.

The public TLS-report ingress is `POST /v1/tls`. It accepts only `application/tlsrpt+json` and
`application/tlsrpt+gzip`, requires an honest positive `Content-Length`, enforces
`MAX_RAW_REPORT_BYTES` both before and while streaming, and applies `TLSRPT_RATE_LIMITER` to the
edge-supplied client address before reading the body. It archives immutable bytes to `ARCHIVE` and
enqueues only the standard pointer message through `INGEST_QUEUE` for ordinary submissions; HTTPS reports
use empty SMTP envelope fields and a null message id. Section 3.7 defines the separate release proof
sink. No dashboard path exists on this Worker. The processor accepts at most 100 policies and 1,000 total failure details per TLS-RPT report before any report write. The HTTPS channel authenticates no sender, so persisted submissions and analytics are explicitly sender-unverified and may be forged; a submitted count is never described as independently observed delivery proof.

JWT verification in `app` is mandatory **regardless** of Access configuration. A Worker is reachable
at its `workers.dev` subdomain, preview URLs, routes and custom domains simultaneously; a
hostname-scoped Access policy enforces nothing on the others. In-code verification is the only
control that is routing-independent.


## 7. Hosted policy serving

For MTA-STS policy responses, all of these are load-bearing:

- **CRLF line endings.** The RFC's prose says CRLF while its ABNF permits either; errata flags the
  contradiction. Emit CRLF.
- **`Content-Type: text/plain`.** A SHOULD in the RFC, but real-world enforcement is inconsistent.
- **Never redirect.** Following 3xx is explicitly forbidden to fetchers, so serving one breaks the
  fetch. No canonicalisation middleware on this path.
- **Policy `id` is 1–32 alphanumeric characters**, no punctuation.
- **Write ordering: update the policy body before bumping the TXT `id`.** Reversed, senders can cache
  the old body under the new id.

MTA-STS policy ids identify exact policy bodies. `policyIdFromBody` is the sole generator: the
lowercase hexadecimal encoding of the first eight SHA-256 bytes over the exact UTF-8 policy body.
Returning to an earlier body restores its content-derived id.

Publication history is revision-keyed by `mta_sts_policy_version.id`. History retains every
existing row and allows repeated `(tenant_id, domain, policy_id)` values. Application transitions
append a new revision; they do not reactivate, overwrite or delete an earlier revision. The current
projection resolves its revision as the greatest history id matching its tenant, domain and policy
id. Every current-history reader uses this same selector.

A body transition updates current policy and appends exactly one history revision atomically.
Refresh and publication confirmation compare the captured current revision inside their database
mutation. Confirmation updates only that revision. Content-id equality, publication markers and
timestamps are not operation identity; work captured against an earlier revision cannot mutate a
later revision carrying the same content id.

Public serving selects exactly the current revision and retains its existing anonymous GET/HEAD
behavior, stored-body validation, CRLF serialization and response headers. Published history used
for TLS effectiveness retains repeated ids and orders by publication time followed by revision id.

Refresh and confirmation requests carry both expected policy id and expected revision from the
loaded policy view. A mismatched revision conflicts before DNS work or a mutation, even when the
content id matches. Missing revision is not silently rebound to the current revision.

The pre-publication parity path permits a prepared policy that has never been published or discovery-confirmed to move directly to `mode: enforce` at a bounded `max_age` only when an HTTPS read at request time finds the incumbent hosted policy readable, grammatical and already enforcing, with an MX set exactly equal to the server-derived set. Peer-controlled bytes are validated against RFC 8461 section 3.2 and the imported RFC 5321 Domain grammar before trimming, case conversion, terminal-dot removal or any other transformation. This path exists so a domain that already enforces MTA-STS can cut over without briefly advertising a testing policy or reducing its established `max_age`; a domain without a valid enforcing incumbent keeps the testing-first path.

The revision guarantee covers the mounted initial-preparation, refresh, confirmation and publication paths. `createMtaStsPublicationService` in `src/mta-sts/publication.ts` is mounted with a durable per-domain coordinator. Its publication, retry, rollback and removal critical sections span the external DNS write and revision-bound database confirmation, so separate Worker instances cannot interleave them. If a revision-bound confirmation loses its compare-and-swap after DNS succeeds, the service reconciles discovery to the current revision, or removes discovery when no current policy remains, before reporting the conflict. Content-addressed policy IDs and append-only revision history remain the identity boundaries.

Per-tenant routing is on the `Host` header.

## 8. External SMTP prober

Outbound SMTP probing is an optional external capability. The Workers runtime never substitutes a submission port for SMTP port 25. When no prober client is configured, every dependent assessment emits `status: skipped`; absence is never translated into pass, fail or warn.

### 8.1 HTTP and payload contract

The frozen protocol version is `smtp-probe.v1`. A client sends one target per `POST /v1/smtp/probes` request with `Content-Type: application/json`; request bodies are limited to 32 KiB.

The request contains:

```ts
interface SmtpProbeRequestV1 {
  version: "smtp-probe.v1";
  requestId: string;
  target: { policyDomain: string; mxHost: string; port: 25 };
  clientHelloName: string;
  tlsaRecords: Array<{
    usage: 0 | 1 | 2 | 3;
    selector: 0 | 1;
    matchingType: 0 | 1 | 2;
    associationData: string;
  }>;
}
```

The result echoes `version`, `requestId` and `target`; records `status` as `completed` or `failed`; and supplies ordered `startedAt` and `completedAt` timestamps. Its structured evidence contains:

- STARTTLS advertisement, negotiation, SMTP reply code and any typed failure;
- negotiated TLS version and cipher, peer-name match, the ordered peer certificate chain, and leaf expiry;
- each certificate subject, issuer, serial, validity interval, SHA-256 fingerprint and SPKI SHA-256;
- TLSA status (`matched`, `not-matched` or `not-evaluated`), DNSSEC validation state, matched input indexes and diagnostic detail;
- a top-level typed, retryable failure when the probe itself fails.

A result is rejected if it does not match the request identity and target or violates the versioned shape. The TypeScript source in `src/assessment/prober.ts` is the executable field-level contract.

### 8.2 Authentication and abuse prevention

The endpoint is deny-by-default and accepts only authenticated, authorised signed requests. `signed-request-v1` covers the exact request body together with a key identifier, timestamp and unique nonce. Implementations reject an invalid signature, altered body, nonce replay or timestamp more than 60 seconds outside the accepted window. Nonces are retained for at least that window. Keys are scoped to a tenant and rotated without accepting an unsigned compatibility path.

Authorisation is checked after authentication and before DNS or network activity. Each principal has an explicit target allowlist and tenant scope. The prober resolves the authorised MX host once, rejects private, loopback, link-local, multicast and unspecified addresses, and pins the accepted public address for the connection to prevent DNS rebinding. Redirects are not followed.

Only port 25 and one target per request are permitted. Each principal and target is rate limited, each principal has at most four concurrent probes, and a probe has a 30-second ceiling. Open-relay tests, arbitrary SMTP commands and mail transactions are forbidden. The capability may obtain greeting, EHLO, STARTTLS and TLS handshake evidence only.

### 8.3 Implementation boundary

This contract defines the external seam, validation and skipped fallback. It does not implement, deploy or select the external prober. A later adapter must enforce the authentication and abuse controls above before its result can be consumed by assessment checks.

## 9. Authenticated application API

The frozen API prefix is `/api/v1`. Routes are explicit and versioned; an incompatible request or response change creates a new version rather than silently changing v1.

| Method | Path | Input | Result |
|---|---|---|---|
| `GET` | `/api/v1/reports` | Exactly one validated `policyDomain`; optional integer `limit` from 1 through 100 | Newest report summaries for that tenant and policy domain |
| `GET` | `/api/v1/reports/:reportId` | One positive safe-integer path ID; no query or body | One tenant-scoped report summary or a resource-not-found error |
| `POST` | `/api/v1/assessments` | Body is exactly `{ "policyDomain": "<validated domain>" }`. No query. Any additional body key is rejected | `202` with `{ "policyDomain", "status" }` where status is `queued`, `already-queued` or `running`. This is the frozen on-demand trigger for MSS-0066 |
| `GET` | `/api/v1/assessments` | Exactly one validated `policyDomain`; optional integer `limit` from 1 through 100 | Newest assessment run summaries for that tenant and domain, newest first |
| `GET` | `/api/v1/assessments/:runId` | One positive safe-integer path ID; no query or body | One tenant-scoped assessment run with its findings, or a resource-not-found error |
| `GET` | `/api/v1/report-surface` | Exactly one validated `policyDomain`; optional integer `limit` from 1 through 100; optional single `reporter`, `reportType`, `periodStart` and `periodEnd` filters | `{ policyDomain, sourceVolume, alignment, reports, triageItems }` for the mounted report view; report filters execute in D1 before the bound is applied |
| `GET` | `/api/v1/assessment-surface` | Exactly one validated `policyDomain`; optional `rangeDays` of 7, 30 or 90 and optional positive safe-integer `runId` | `{ history, detail, selectorHealth, complianceTrend }`; absent runs produce `detail: null`, never a fabricated result |
| `GET` | `/api/v1/sources` | No query or body | `{ sources, truncated }`, tenant-scoped and ordered by count-weighted observed volume; at most 100 sources are returned after validating the 101-row sentinel |
| `GET` | `/api/v1/sources/:sourceIp` | One URL-encoded non-empty source address of at most 45 characters; no query or body | `{ source: { data, forwarding } }` or resource-not-found |
| `GET` | `/api/v1/tls` | Exactly one validated `policyDomain`; optional `rangeDays` of 7, 30 or 90 | `{ analytics, rangeDays }` with sender-unverified submitted TLS session totals, failure types, failure-detail MX rankings and reporter coverage; public submissions may be forged |
| `GET` | `/api/v1/export` | Required `resource` and `format`, plus the allowlisted filters and bounded limit in `docs/api/data-export.md` | A lazy streamed CSV or JSON export; not the normal success envelope |

**The product-surface routes are read-only compatibility additions over the already-applied schema.** Their paths, inputs and top-level response keys are checked in `docs/api/openapi-v1.json`; the field-complete nested response contracts are the exported readonly interfaces in `src/features/reports/models.ts`, `src/features/assessments/types.ts`, `src/features/sources/model.ts` and `src/features/tls/analytics-model.ts`. Their named reachable consumers are the authenticated SPA routes `/reports`, `/assessments`, `/sources`, `/sources/:sourceIp` and `/tls`; the export consumer is the documented `GET /api/v1/export` data-exit path. Domain onboarding and source decisions are not part of these read seams and must not be simulated through them.

Failure ordering is fixed: authenticate first, then validate the complete request, then perform tenant-bound reads sequentially under the six-connection cap, then form the response. Report-surface reads are source volume, alignment, the already-filtered report browser and triage in that order. Assessment-surface reads are history, selected detail, selector buckets and trend rows. Source inventory and each source-detail child read validate every returned row including the 101st sentinel before returning the newest 100; truncation is explicit. TLS analytics reads time series, failure types, actual failure-detail MX hosts and reporter coverage in order. A failure before response construction returns the sanitised error envelope and changes no state. Export validates before iterator construction, reads only when the response body is pulled, and may terminate an already-started stream on a later page failure; clients discard an incomplete export and retry.

Compatibility was walked against migrations `0001` through `0004`: these routes add no table, column or write. Unknown parse/authenticity and evaluated-alignment values, missing selector key strength and absent coverage remain explicit unavailable, unknown or gap values rather than passes or failures; unknown values are excluded from both rate numerator and denominator. TLS-RPT uses schema generation `rfc8460`. A future incompatible field change creates a new API version.

**The three assessment routes are the reachable consumer that MSS-0066 requires.** `POST` never runs
the assessment inline — it calls `enqueueSubject` on the coordinator and returns immediately. A
handler that assesses synchronously violates both this contract and the connection-cap rule.

Every concrete handler calls `authenticateAccessRequest` itself before method, body, path, query or repository work. The app Worker also authenticates before dispatch; that outer check is defence in depth and never replaces the handler check. Adding a handler without its own call violates this contract.

Every repository and storage method takes `tenantId` as a required argument. Every SQL read includes `tenant_id = ?`, binds the tenant first and rejects a returned row whose tenant does not match. `DEFAULT_TENANT_ID` supplies the single-tenant value; callers cannot select a tenant through HTTP input.

All normal API responses use `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. The export route is the sole exception: it streams the selected CSV or JSON representation with `no-store`, `nosniff` and an attachment filename. Normal success is:

```json
{ "apiVersion": "v1", "status": "ok", "data": {} }
```

Errors are stable envelopes:

```json
{
  "apiVersion": "v1",
  "status": "error",
  "error": { "code": "invalid-request", "message": "Request input is invalid" }
}
```

The v1 error codes are `authentication-required`, `access-denied`, `configuration-error`, `invalid-request`, `method-not-allowed`, `route-not-found`, `resource-not-found` and `internal-error`. Validation is allowlist-based: unsupported methods, GET bodies, repeated or unknown query keys, invalid domains, out-of-range limits, invalid IDs and unexpected detail-route queries are rejected before storage access. Internal storage details are never returned.

### 9.1 Domain management

Onboarding is the seam where the product either works or silently does not. These routes are the frozen contract for MSS-0071 and MSS-0081, and the external-authorisation write is MSS-0037.

| Method | Path | Input | Result |
|---|---|---|---|
| `GET` | `/api/v1/domains` | No query or body | `{ domains }`, every monitored domain for the tenant, active first then by `addedAt` descending |
| `POST` | `/api/v1/domains` | Body is exactly `{ "domain": "<validated domain>", "ingestMode": "central" \| "per-zone" }`. No query. Any additional body key is rejected | `201` with `{ domain }` as the field-complete detail, including the exact records to publish |
| `GET` | `/api/v1/domains/:domain` | One URL-encoded validated domain; no query or body | `{ domain }` detail, or a resource-not-found error |
| `DELETE` | `/api/v1/domains/:domain` | One URL-encoded validated domain; no query or body | `{ domain, removal }` stating what was removed and what was retained |
| `PATCH` | `/api/v1/domains/:domain` | One URL-encoded validated domain; body is exactly `{ "ingestMode"?, "isActive"?, "preview"?, "acknowledgeAddressChange"? }` with at least one of `ingestMode` or `isActive` present. No query. Any additional body key is rejected | `{ domain, change }`; with `preview: true` nothing is written |
| `POST` | `/api/v1/domains/:domain/verify` | One URL-encoded validated domain; no query or body | `{ domain, verification }` naming every required record and, for each, exactly what DNS holds |

**Frozen data shapes.** These are the field-complete contract; the UI renders them and adds nothing.

```ts
type IngestMode = 'central' | 'per-zone';
type RecordKind = 'dmarc-policy' | 'external-authorization';
type RecordStatus = 'published' | 'missing' | 'mismatch' | 'unverifiable';
type VerificationStatus = 'verified' | 'incomplete' | 'unverifiable';
type PublishedBy = 'customer' | 'platform';

interface RequiredDnsRecord {
  kind: RecordKind;
  name: string;              // fully qualified, lowercase, no trailing dot
  type: 'TXT';
  value: string;             // the exact string to publish, verbatim
  publishedBy: PublishedBy;
  rationale: string;         // why this record exists, in operator language
}

interface RecordVerification {
  kind: RecordKind;
  name: string;
  expected: string;
  observed: readonly string[];   // every TXT string present at the name
  status: RecordStatus;
  detail: string | null;         // what is wrong, when status is not 'published'
}

interface DomainVerification {
  status: VerificationStatus;
  checkedAt: string;
  records: readonly RecordVerification[];
  missingRecords: readonly RequiredDnsRecord[];  // records needing action
}

interface RemovalOutcome {
  reportsRetained: number;
  assessmentRunsRetained: number;
  archiveRetained: true;
  ingestDisposition: 'rejected-as-unknown';
  summary: string;
}

interface DomainSummary {
  domain: string;
  ingestMode: IngestMode;
  reportingDomain: string;
  reportAddress: string;         // where receivers send aggregate reports
  addedAt: string;
  isActive: boolean;
  health: DomainHealth | null;   // null only before any snapshot has been stored
}

interface DomainHealth {
  status: VerificationStatus;    // the same three states the detail view uses
  observedAt: string;            // when the snapshot this derives from was taken
  isStale: boolean;
  staleAfterHours: number;       // frozen at 36
  actionNeededCount: number;     // records that are 'missing' or 'mismatch'
  uncheckedCount: number;        // records that are 'unverifiable'
}

interface DomainDetail extends DomainSummary {
  requiredRecords: readonly RequiredDnsRecord[];
  verification: DomainVerification | null;   // null only when no resolver
  removal: RemovalOutcome;                   // shown before any destructive action
}

type DomainMutationEffect = 'report-address-unchanged' | 'report-address-changed';
type RecordChangeAction = 'publish' | 'update' | 'withdraw' | 'unchanged';

interface RequiredDnsRecordChange {
  action: RecordChangeAction;
  record: RequiredDnsRecord;
  previousValue: string | null;
}

interface DomainChangePreview {
  currentIngestMode: IngestMode;
  requestedIngestMode: IngestMode;
  currentIsActive: boolean;
  requestedIsActive: boolean;
  currentReportAddress: string;
  resultingReportAddress: string;
  effect: DomainMutationEffect;
  reportTokenPreserved: true;    // always true; rotation is a separate operation
  requiredRecordChanges: readonly RequiredDnsRecordChange[];
  consequence: string;           // what stops working, and until when, in operator language
}
```

**Which records a domain requires.** In `central` mode the report address is the domain's 192-bit report token at the reporting domain, and the customer publishes one `dmarc-policy` record at `_dmarc.<domain>` whose `rua` names that address. In `per-zone` mode the report address is at the monitored domain itself and the customer must additionally operate inbound mail for it; the platform publishes no record.

An `external-authorization` record is required when, and only when, the reporting domain is neither equal to nor a subdomain of the monitored domain. Its name is `<monitored-domain>._report._dmarc.<reporting-domain>` and its value is `v=DMARC1;`, as required by RFC 9990 section 4, which mandates that `v=DMARC1` appear first. Because that name sits inside the zone the platform operates rather than the customer's, its `publishedBy` is `platform` and the platform writes it. Comparing labels rather than organisational domains is deliberate and conservative: it can only ever require a record that is redundant, never omit one that is required.

**Failure ordering on add is fixed, and the order is load-bearing.** Authenticate, then validate the complete body, then generate the report token, then insert the `monitored_domain` row, then publish any `external-authorization` record, then form the response. The D1 insert precedes the DNS write so that a failed DNS write leaves a tracked domain whose verification names the missing authorisation record and can be retried. The reverse order would leave an authorisation record in the platform's zone for a domain the platform does not track, with nothing to reconcile it against. A DNS write failure therefore does not fail the request; it returns the domain with the authorisation record reported as absent. The DNS write is idempotent: an existing record with the expected value is left untouched.

Adding a domain that already exists for the tenant is rejected as `invalid-request` and writes nothing. Adding the reporting domain itself is rejected the same way, because monitoring the reporting namespace would make ingest attribution ambiguous. Removal deletes only the `monitored_domain` row; reports, assessment runs and the R2 archive are retained, and subsequent mail to the removed report address resolves as unknown rather than being attributed. That retention outcome is present on the detail response so the UI states it before offering the destructive action, not after.

**Verification distinguishes absent from unknowable, and never conflates either with a pass.** A definitive DNS answer with no matching record is `missing`. A record present whose value does not name the expected address is `mismatch`, and `detail` names what was found. A lookup that could not complete is `unverifiable`, which is neither a pass nor a failure, exactly as a skipped assessment check is. `missingRecords` carries every record whose status is `missing` or `mismatch` — the ones the operator must act on. A record that could not be checked is never listed there, because reporting an unknown as absent is the same conflation the scoring rules forbid. A domain is `verified` only when every required record is `published`; it is `unverifiable` when no record failed but at least one could not be resolved, and `incomplete` otherwise.

**Detail always verifies, and the record it displays is the one that is safe to publish.** Without reading DNS there is no way to know a policy already exists, and the baseline record carries `p=none`, so presenting it unverified invites the operator to publish a policy downgrade. `GET` and `POST` both verify before responding, and where verification produced a merged suggestion the record's `value` carries that merged value rather than the baseline. The value displayed and the value copied are therefore always the same string, and always the safe one.

**Verification must resolve uncached.** The cached resolver applies a one-hour TTL floor, so a user who publishes a record and immediately verifies would be told it is missing. The verify handler constructs a plain resolver. This is a correctness requirement, not a performance preference.

**Mutation preserves the report token, and a mode change discloses its consequence before it is applied.** `PATCH` changes `ingestMode`, `isActive` or both. It never writes `report_token`: the token is the identity tying published DNS to this system, and every mutation that is not an explicit rotation preserves it. Token rotation is deliberately not part of this contract, because it necessarily breaks published DNS and needs an overlap period in which both addresses resolve.

Changing `ingestMode` does change the report address, because `central` and `per-zone` derive it differently. That change is disclosed rather than discovered: a `PATCH` carrying `preview: true` computes and returns the full `DomainChangePreview` and writes nothing, and a `PATCH` that changes `ingestMode` without `acknowledgeAddressChange: true` is rejected as `invalid-request` with no write. The preview is the only way to obtain the consequence text, so a consumer cannot apply a mode change without first being able to state what it does. `acknowledgeAddressChange` on a request that does not change `ingestMode` is accepted and has no effect.

**Failure ordering on mutation is fixed.** Authenticate, then validate the complete body, then load the existing `monitored_domain` row and return resource-not-found if it is absent or belongs to another tenant, then compute the preview, then return it unchanged if `preview` is true, then reject an unacknowledged mode change, then update the row, then reconcile the `external-authorization` record idempotently, then verify, then form the response. The row update precedes the DNS reconciliation for the same reason it does on add: a failed DNS write must leave a tracked domain whose verification names the record that is missing, and must not fail the request. Reconciliation publishes the record when the new mode requires one, and withdraws the record the platform itself published when the new mode does not. It never withdraws a record it did not publish.

**Deactivation is not removal, and it is not a DNS change.** `isActive: false` retains the `monitored_domain` row, the report token, every stored report, every assessment run and the R2 archive. Ingest attribution matches only active monitored domains, so mail arriving at an inactive domain's report address resolves as unknown exactly as mail to a removed domain does, and is archived under the unknown prefix rather than attributed. Nothing withdraws the customer's published `rua`, so receivers keep sending: deactivation stops attribution on this side and changes nothing on theirs. The `consequence` string says so, because an operator who reads deactivation as "stop the reports" will otherwise conclude the product is broken when the mail keeps arriving. Reactivating restores attribution from that moment; it does not retrospectively attribute mail that arrived while inactive.

**Health is a projection of the stored snapshot, never a second resolver.** `DomainSummary.health` is derived from the latest persisted snapshot for that domain, read through `DomainDnsSnapshotStore.latest`. The list route resolves no DNS, and adding a resolver call to it violates this contract. This is the named consumer that MSS-0158 requires and the surfacing layer that MSS-0154 owns; MSS-0118 consumes the same store for drift.

`status` reuses `VerificationStatus` rather than introducing a parallel vocabulary: `verified` when every required record is `published`, `unverifiable` when no record failed and at least one could not be resolved, and `incomplete` otherwise. `actionNeededCount` counts `missing` and `mismatch` records; `uncheckedCount` counts `unverifiable` ones. An unresolved lookup is never counted as action needed, for the same reason a skipped check is never a pass.

**Staleness is orthogonal to status, and both are shown.** The re-check interval is the existing daily scheduled run; there is no second schedule. `staleAfterHours` is frozen at 36 and `isStale` is `observedAt` older than that, compared strictly greater than. Thirty-six hours is one missed daily run plus half a cycle: a single late or failed run must not read as stale, and two must. A stale result keeps its status and is presented as that status last checked at `observedAt`, never downgraded to a failure and never presented as current. `health: null` means no snapshot exists yet and is presented as not yet checked, which is distinct from all three statuses.

**Every applied change is written to a durable ledger, because a later alert has to be able to tell
a change this product made from one it did not.** Section 11 raises a `critical` alert on DNS drift
and policy downgrade, and the single most predictable false positive is this product alerting on the
record it published itself, minutes earlier, on the operator's explicit instruction. Suppressing that
requires knowing what was changed and when, and a preview computed and discarded at request time
knows nothing an hour later. Migration `0012` adds `domain_change`, keyed by tenant and an opaque
change ID.

```ts
type DomainChangeSource = 'operator' | 'platform-reconciliation';

interface DomainChangeRecord {
  changeId: string;
  domain: string;
  at: string;
  source: DomainChangeSource;
  action: RecordChangeAction;          // publish | update | withdraw | unchanged
  recordName: string;                  // the fully qualified name that changed
  recordType: string;
  previousValue: string | null;        // null on publish
  newValue: string | null;             // null on withdraw
  actor: string | null;                // the Access identity; null when platform-driven
}
```

One row per record actually changed, written after the `monitored_domain` update and as part of the
reconciliation step of the failure ordering above — never before, because a ledger entry for a change
that did not happen would suppress a real drift alert. An `unchanged` action writes no row.

**A change is attributed to this product when a ledger entry falls between the two snapshots the
drift was detected across.** Drift is detected by comparing consecutive DNS snapshots, so the honest
window is exactly the interval those two snapshots bound: a `domain_change` row for the same record
name with `at` inside `[previous.observedAt, current.observedAt]` explains the difference and the
alert is not raised. This needs no arbitrary propagation grace period and cannot drift out of step
with the snapshot cadence the way a fixed window would. A change outside that interval explains
nothing about this comparison and does not suppress.

The ledger is append-only and is never rewritten when a change is later reverted; a revert is its own
row. It is the record of what this product did, not a description of current state, and current state
is what the snapshots are for.

**The named reachable consumer is the authenticated SPA route `/domains`**, which lists domains, adds one, copies each required record verbatim, runs verification, renders `missingRecords` as the precise remediation, removes a domain after showing `removal`, edits ingest mode and active state after showing `DomainChangePreview`, and renders each row's `health` without the operator opening the domain. Health is conveyed by a text label and a shape or glyph, never by colour alone; staleness is a separate textual qualifier rather than a fourth status; and the indicator carries an accessible name stating the status and when it was observed. Compatibility: apart from the `domain_change` ledger migration `0012` adds, these routes add no table or column and change no existing one. They read and write `monitored_domain`, which migration `0001` already applies, including its existing `is_active` and `report_token` columns, and they read the snapshot tables migration `0005` applies. `PATCH` is additive: a client that never calls it sees identical behaviour, and `health` is an added response field that an older client ignores.

### 9.2 Report import and reprocess

Two operations that put bytes through the ingest pipeline without an inbound message. They exist for
different reasons and must not be collapsed into one.

**Import** accepts a report the operator supplies — an export from whatever tooling they used before,
a saved message from an old mailbox, a file obtained anywhere — and puts it through the real path so
the product's own history is populated. This is the migration story for an operator adopting the
tool, and it is the only way a freshly onboarded domain has anything to show before the first
receiver report arrives a day later.

**Reprocess** re-enqueues an object already in the archive. This is the operational one: when a
parser defect is fixed, the archive is the system of record and every affected object can be replayed
rather than asking reporters to resend, which they will not do.

| Method | Path | Input | Result |
|---|---|---|---|
| `POST` | `/api/v1/reports/import` | Exactly one validated `policyDomain` query key. Body is the raw payload bytes, not JSON. `Content-Type` must be one of `message/rfc822`, `application/gzip`, `application/zip`, `application/xml`, `text/xml` or `application/json` | `202` with `{ import }` |
| `POST` | `/api/v1/reports/reprocess` | Body is exactly `{ "objectKey": "<archive key>" }`. No query | `202` with `{ import }` |

```ts
type ImportSource = 'operator-upload' | 'archive-reprocess';

interface ImportOutcome {
  source: ImportSource;
  objectKey: string;             // the archive key, existing or newly written
  detectedFormat: ReportType;    // 'unknown' is a result, not an error
  rawSize: number;
  sha256: string;
  queued: boolean;
  rejectedReason: string | null; // non-null only when queued is false
}
```

**A body is the one place this API is not JSON, and that changes nothing about hardening.** The
import payload is bytes because a report is a file. Section 3.4's mandatory hardening applies
identically and without relaxation: the declared and actual length are checked against the ingest
ceiling before the body is read, and DOCTYPE and ENTITY rejection, the decompressed-size ceiling and
the nesting-depth ceiling all run in the queue consumer exactly as they do for mailed reports. This
route is authenticated, which is not a reason to trust its content. The operator is importing a file
they did not write, from a system they do not control, and a compression bomb does not care how it
arrived.

**Import writes a real archive object and enqueues the frozen message.** The key follows section
2.1's layout with `received_date` set to the date of import, not the report's own period, because
that field means date of receipt everywhere else and an import is a receipt. Custom metadata is
populated the same way, with `envelope-from` set to the reserved sentinel `operator-upload@invalid`
and `envelope-to` set to the stated domain's report address. The `.invalid` TLD is reserved by RFC
2606 and cannot collide with a real reporter, so an imported report stays distinguishable in the
archive permanently. The enqueued message is an unmodified `IngestMessage`: the queue contract does
not change, the consumer is not told the report was imported, and no parse or storage path branches
on origin. That is the point — an imported report must be indistinguishable downstream from a mailed
one, or it proves nothing about the mailed path.

`policyDomain` must name a monitored domain that is active for the tenant; anything else is rejected
as `invalid-request` before the body is read. It selects the envelope recipient only. Attribution
itself runs unchanged in the consumer, so a report whose own declared policy domain differs from the
stated one is handled exactly as a mailed report with the same mismatch would be, and surfaces as a
triage item rather than being silently coerced to the stated domain.

**Reprocess never writes to the archive.** Archive objects are immutable, so reprocess reads the
object's custom metadata, reconstructs the `IngestMessage` from it, and re-enqueues against the same
key. The object key must match the frozen `raw/{report_type}/{received_date}/{ulid}.{ext}` shape and
resolve to an object that exists; a key that does not is `resource-not-found`, and a key that is
syntactically wrong is `invalid-request`. Neither reads the object body.

**Failure ordering.** Authenticate, then validate the query, content type and declared length, then
validate the monitored domain, then read the bounded body, then compute the digest, then write the
archive object, then enqueue, then form the response. The archive write precedes the enqueue so a
queue failure leaves an object that reprocess can replay; the reverse would enqueue a pointer to
nothing. A queue failure therefore returns `202` with `queued: false` and a `rejectedReason`, because
the bytes are safely stored and the operation is recoverable — reporting a hard failure would invite
a re-upload that duplicates the archive object. A payload rejected by the length ceiling is rejected
before any write.

**Duplicate imports are safe and are not errors.** Aggregate reports carry a report ID and the
existing store-time deduplication applies unchanged, so importing the same export twice stores the
reports once. The archive will hold two objects with the same digest, which is correct: the archive
records what arrived, and two arrivals happened.

**The named reachable consumers are the authenticated SPA route `/reports`**, which offers import for
a selected monitored domain and reprocess from a report's archive entry, and the documented operator
procedure for bulk import. Compatibility: these routes add no table or column, change no existing
one, and change neither the queue message nor the parser contract. They are the reachable reprocess
consumer that MSS-0035 requires.

### 9.3 Source decisions

A source ranked by volume is an observation. Whether it is supposed to be sending is a judgement, and
the product is useless without somewhere to record it: the whole workflow is deciding, once, that a
given sender is legitimate, and never being asked again.

| Method | Path | Input | Result |
|---|---|---|---|
| `PATCH` | `/api/v1/sources/:sourceIp` | One URL-encoded source address of at most 45 characters. Body is exactly `{ "decision"?, "tags"?, "note"?, "mutedUntil"?, "forwardingVerdict"? }` with at least one key present. No query | `{ source }` with the applied decision and its history |
| `POST` | `/api/v1/sources/decisions` | Body is exactly `{ "sourceIps": [...], "decision"?, "tags"?, "mutedUntil"? }`; between 1 and 100 addresses. No query | `{ applied, rejected }`; partial success is a success |
| `GET` | `/api/v1/sources/:sourceIp/history` | One URL-encoded source address; optional integer `limit` from 1 through 100 | `{ history }` newest first |
| `GET` | `/api/v1/sources/:sourceIp/observations` | One URL-encoded source address; optional integer `limit` from 1 through 100 and optional opaque `cursor`; `cursor` may not accompany a changed `limit` | `{ observations, nextCursor }` newest first; `nextCursor` is null at the end |

```ts
type SourceDecision = 'unreviewed' | 'approved' | 'third-party' | 'unauthorized';
type ForwardingVerdict = 'confirmed' | 'rejected';

interface SourceDecisionRecord {
  sourceIp: string;
  decision: SourceDecision;
  tags: readonly string[];              // lowercase, deduplicated, at most 16
  note: string | null;                  // at most 1000 characters
  mutedUntil: string | null;            // RFC 3339; null means not muted
  forwardingVerdict: ForwardingVerdict | null;
  decidedAt: string | null;             // null only when never reviewed
  decidedBy: string | null;             // Access identity, or service-token common name
}

interface SourceDecisionHistoryEntry {
  at: string;
  by: string;
  fromDecision: SourceDecision;
  toDecision: SourceDecision;
  tagsAdded: readonly string[];
  tagsRemoved: readonly string[];
  noteChanged: boolean;
  mutedUntil: string | null;
  forwardingVerdict: ForwardingVerdict | null;
}

interface BulkDecisionOutcome {
  applied: readonly SourceDecisionRecord[];
  rejected: readonly { sourceIp: string; reason: string }[];
}
```

**Observation history is cursor-paginated, not offset-paginated.** A busy source accumulates
authentication results faster than an operator pages through them, and an offset re-reads shifting
rows: the same result appears on two pages, or is skipped between them, and the operator investigating
an incident cannot tell which. The cursor encodes the last row's ordering key, is opaque to the
client, and is rejected as `invalid-request` if it accompanies a different `limit` than the page it
came from. `nextCursor` is null exactly when the last page has been returned; an empty page with a
non-null cursor is never produced. This is the full-history seam MSS-0075 requires, and it reads
observations only — a source's decision history is the separate append-only store above.

**A decision is durable and its history is append-only.** The current decision is one row; every
change appends one history entry recording what changed and who changed it. History is never edited
or deleted, because the question an operator asks six months later is not what the decision is but
who made it and when, and a decision store that cannot answer that is a store of unattributed
assertions. `decidedBy` comes from the verified Access identity, never from request input.

`unreviewed` is the absence of a decision and is the state of every source that has never been
touched. A source with no row reads as `unreviewed` rather than as missing, so the API never
distinguishes "not decided" from "no row", and clearing a decision writes `unreviewed` with a history
entry rather than deleting the row.

**`decidedAt` and `decidedBy` are therefore nullable, and null means never reviewed.** A source that
has no row has no decision time and no decider, and there is nothing honest to put in those fields.
Filling them with the read time and the reading identity would assert that someone reviewed the
source and concluded nothing, which is a different and false claim. This is the same distinction the
assessment scoring draws between a check that passed and a check that could not run.

Null is not the same as `decision === 'unreviewed'`. A source deliberately returned to `unreviewed`
by an operator clearing an earlier decision **keeps** its `decidedAt` and `decidedBy`, because
someone did make that decision. Null appears only where nobody has ever acted on the source. A
consumer that needs "never touched" must test the null, not the decision value.

**Muting suppresses alerting, never data.** `mutedUntil` stops a source contributing to alert
evaluation until that instant passes. It never removes the source from volume, ranking, drilldown or
export, and it never changes a compliance figure. Hiding a source from the numbers because someone
muted its alerts would understate the domain's exposure in precisely the way the scoring rules exist
to prevent. A `mutedUntil` in the past is accepted and is equivalent to not muted.

`forwardingVerdict` is the operator confirming or rejecting the system's forwarding classification
for that source. It records a judgement about an inference and never rewrites the inference itself,
so the classifier's own output stays visible next to the verdict that disagrees with it.

**Failure ordering.** Authenticate, then validate the complete body, then resolve the identity, then
read the existing decision, then write the decision row and its history entry in one statement batch
so a decision can never land without its history, then form the response. Bulk applies each address
independently after validating all of them: an address that fails validation is rejected up front and
none of the batch runs, while an address that fails at write time appears in `rejected` with its
reason while the rest apply. Partial application is reported explicitly and is not an error envelope,
because the alternative — failing the whole batch because one address was bad — loses ninety-nine
good decisions.

**Compatibility.** Migration `0009` is additive and applies `source_decision` and
`source_decision_history`, both tenant-scoped with a composite tenant key like every other table.
It is `0009` rather than `0007`: `0007` was never created and `0008` is applied, so introducing a
lower number after a higher one has already run would apply out of lexical order. Never backfill a
skipped migration number.
Nothing existing is altered. Sources with no decision row behave exactly as they do today, so every
read route is unchanged for a deployment that never writes a decision.

**The named reachable consumers are the authenticated SPA routes `/sources` and `/sources/:sourceIp`**,
which offer approve, tag, mark as third-party and mute inline on the drilldown, offer bulk decision
from the ranked list, and render history. This is the mutation seam MSS-0110 owns, the inline
operator actions MSS-0075 requires, and the confirmation storage MSS-0079 requires.

### 9.4 Raw archive retrieval and stored report evidence

The archive is the system of record, and an operator investigating a disputed report needs the bytes
the reporter actually sent, not this product's interpretation of them. Two things are missing: a way
to fetch one archived object, and anywhere to keep what the parser observed while reading it.

| Method | Path | Input | Result |
|---|---|---|---|
| `GET` | `/api/v1/reports/:reportId/raw` | One positive safe-integer path ID; no query or body | The archived bytes as an attachment, or resource-not-found |
| `GET` | `/api/v1/reports/:reportId/evidence` | One positive safe-integer path ID; no query or body | `{ evidence }`, what the parser observed for this report |
| `PUT` | `/api/v1/reports/:reportId/authenticity-override` | One positive safe-integer path ID; body is exactly `{ "decision": "include" \| "exclude", "reason": "<non-empty operator reason>" }` | `{ evidence }` with the newly-effective override and replay state |
| `DELETE` | `/api/v1/reports/:reportId/authenticity-override` | One positive safe-integer path ID; no query or body | `{ evidence }` after returning to the stored assessment's default |

```ts
type ReportEvidence = RecordedReportEvidence | UnrecordedReportEvidence;

interface RecordedReportEvidence {
  evidenceRecorded: true;
  reportId: number;
  objectKey: string;
  receivedAt: string;
  rawSize: number;
  sha256: string;
  detectedFormat: ReportType;
  schemaGeneration: string;
  warnings: readonly ParsedWarning[];
  authenticity: ReportAuthenticity;
}

interface UnrecordedReportEvidence {
  evidenceRecorded: false;
  reportId: number;
  objectKey: string;
  receivedAt: string;
  detectedFormat: ReportType;
  schemaGeneration: string;
  reason: 'predates-evidence-capture';
  rawSize: null;
  sha256: null;
  warnings: null;               // null, never [] — an empty array claims a clean parse
  authenticity: null;
}

interface ParsedWarning {
  code: string;
  path: string | null;      // where in the payload, when the parser knows
  message: string;
}

interface ReportAuthenticity {
  envelopeFrom: string;
  spfAligned: boolean | null;   // null when not evaluated at receipt
  dkimAligned: boolean | null;
  assessedAt: string | null;
  detail: string | null;
  provenance: ReportAuthenticationProvenance | null;
  confidenceScore: number | null;    // integer 0 through 100
  flagged: boolean | null;
  excludedFromAnalyticsByDefault: boolean | null;
  reasons: readonly ReportAuthenticityReason[] | null;
  override: ReportAuthenticityOverride | null;
}

interface ReportAuthenticationProvenance {
  source: 'arc-sealed-receipt' | 'operator-upload';
  sourceEventId: string | null;      // stable ARC-seal digest; null for an upload
  observedAt: string;
}

interface ReportAuthenticityReason {
  code: string;
  signal: 'supporting' | 'concerning' | 'unknown';
  detail: string;
}

interface ReportAuthenticityOverride {
  decision: 'include' | 'exclude';
  reason: string;
  actor: string;                     // authenticated Access identity
  at: string;
  replayState: 'not-required' | 'pending' | 'completed' | 'failed';
}
```

**Retrieval is tenant-scoped through D1 and never through the key.** The handler resolves the report
ID against `report` for the tenant, reads `objectKey` from that row, and only then reads R2. It never
accepts a key, a prefix or a path from the client. An object key is guessable in structure — the
layout is documented in section 2.1 — so a route that took a key would let any authenticated caller
walk another tenant's archive, and single-tenant today is not a reason to build a route that breaks
the moment it is not.

The response streams with `no-store`, `nosniff` and an attachment filename derived from the report
ID rather than from anything in the payload. **It is served as `application/octet-stream` regardless
of what the payload claims to be.** These bytes are hostile input that this product deliberately
retained; serving them with a content type a browser will render is handing an attacker a stored
cross-site scripting vector on an authenticated origin. The attachment filename never echoes reporter
input for the same reason.

**A report whose evidence was never recorded is a `200`, not a `404`.** Every column this
evidence is drawn from arrived with migration `0011`, so every report ingested before it has a null
`rawSize`, `sha256` and `envelopeFrom` and cannot satisfy the recorded shape. Returning
resource-not-found for a report row that demonstrably exists — the same ID answers on
`/raw` and in the browser list — tells the operator the report is gone when it is not, and makes an
absent capability indistinguishable from an absent report. `resource-not-found` on this route means
one thing only: no such report row for this tenant.

`evidenceRecorded` is the discriminant and it is the same flag the browser list projection already
carries, so the detail route and the list agree rather than disagreeing about the same report.
**`warnings` is `null` on the unrecorded variant, never an empty array.** The distinction between
"parsed and raised nothing" and "never recorded" is the same pass-versus-skipped rule this project
applies everywhere else, and encoding it in the type makes it impossible for a consumer to render an
unrecorded report as having parsed cleanly. A renderer must show unrecorded evidence as unavailable,
never as a clean result.

**Authenticity is what was observed at receipt, and it is never re-derived on read.** SPF and DKIM
alignment for the report message itself can only be judged when the message arrives; re-checking
later resolves today's DNS against a message from weeks ago and produces a confident answer to a
question nobody asked. Null means it was not evaluated, and is not a failure. Sender-supplied
authentication headers are never trusted as the source, per MSS-0039.

**Trusted authentication provenance comes only from a cryptographically verified ARC instance-1
set in the archived RFC 5322 message.** Header position and platform-looking text are never trust
anchors. The verifier requires exactly one ARC-Authentication-Results, ARC-Message-Signature and
ARC-Seal at instance 1; `cv=none`; the receiving platform's expected sealing domain and authserv-id;
RSA-SHA256 keys resolved from the sealing domain's selector; valid body, signed-header and ARC-Seal
signatures; and exactly one registered DMARC pass or fail whose evaluated header domain equals the
report metadata's reporter-email domain. It reuses the inbound programme's RFC 8601 parser rather
than maintaining a second authentication-results dialect.

An absent, duplicate, malformed, tampered, misaligned, DNS-unavailable or otherwise unverifiable ARC
set records unknown evidence and default exclusion. An explicit sealed failure is retained and
excluded. Message-ID and SMTP envelope values remain sender-controlled correlation data and never
establish identity or admission. The stable digest of the verified ARC-Seal signature bytes forms
`provenance.sourceEventId`; raw headers, DNS responses, account identifiers and zone identifiers are
not stored. `spfAligned` and `dkimAligned` remain null because the trusted stored verdict is the
receiver's sealed DMARC result, not a fabricated per-mechanism alignment result.

Operator uploads have `source: 'operator-upload'`, a null source event ID and null SPF/DKIM
alignment: authentication of the API caller proves who asked for the import, not who sent the
archived message. Archive replay reuses the provenance already stored for that object and never
upgrades unverified historical headers into trusted evidence.

**Reporter history is the stored report history, and the baseline is frozen.** The identity key is
the tenant, normalized `reporter_email` domain and policy domain; `org_name` is never part of the key
because it is self-declared free text. The current observation is compared with the most recent 30
earlier reports for that key received in the preceding 90 days. Only reports with recorded
provenance that were not effectively excluded contribute. The current report never contributes to
its own baseline, a duplicate never contributes twice, and an operator-excluded report is removed
from later baselines. Fewer than five eligible earlier reports means the history-derived signals are
`unknown`, not pass.

Identity is `supporting` when the normalized envelope-sender domain has appeared in that baseline,
`concerning` when a baseline exists and it has not, and `unknown` without a baseline or trusted
envelope evidence. Period plausibility uses the report duration and end time: a non-positive
duration, a duration over seven days or an end more than 24 hours after receipt is concerning; once
five baseline reports exist, a duration below one half or above twice the baseline median is also
concerning. Volume is the sum of DMARC row `count` values, not the number of rows. It is concerning
only when a five-report baseline exists and the value exceeds four times the baseline median; a
zero-record report is permitted and is not made concerning merely for being zero. Median is used so
one forged or exceptional report cannot move the threshold as a mean would. Every contributing
report and threshold is read in one ordered D1 query before the current report is inserted.

The existing scoring function remains the only authenticity vocabulary: sender authentication,
reporter-domain match, reporter identity consistency, period plausibility and volume plausibility
produce the stored score, flag, default exclusion and ordered reasons. This section extends
`ReportAuthenticity`; it does not introduce a parallel trusted/untrusted verdict. A failed trusted
sender-authentication result is flagged and excluded from analytics by default. Unknown remains
unknown and receives the existing neutral weight; it is never treated as a pass or a failure.

**Assessment and report persistence are one D1 unit; Analytics Engine follows it.** Resolve the
ingest address, decode and parse, verify or fail closed on the archived ARC evidence, read the baseline,
compute authenticity, then insert the report, its detail rows, evidence, reasons and effective
analytics disposition in one D1 batch. Only after that batch succeeds may rollups be written. A D1
failure retries the Queue message and writes no rollup. Unavailable or unverifiable ARC evidence records unknown provenance and continues with default
exclusion; it never turns DNS or verification failure into admission. A trusted explicit authentication
failure persists the report and evidence but skips rollups by default. The raw archive is retained
in every case.

**Replay across D1 and append-only Analytics Engine has an accepted exactly-once boundary.** The duplicate-write path is closed before the analytics append: the report batch, effective disposition and replay outbox are durable in D1, and a duplicate or archive reprocess does not create a second default write. After D1 commits, however, a failure before an Analytics Engine append is indistinguishable from a failure after the append accepted the points. Analytics Engine supplies neither a transaction with D1 nor an idempotency key or read-back capable of resolving that ambiguity. A retry may therefore append a duplicate point; refusing the retry may omit one. This product accepts possible duplication rather than silently losing the included report. D1 and the archived report remain authoritative, replay state reports whether the best-effort writer returned, and no surface may describe Analytics Engine replay as exactly once. This is a known limitation accepted on 2026-08-20; do not re-architect the seam or add a second rollup path to disguise it.

**Overrides are append-only decisions, not edits to receipt evidence.** Authenticate, validate the
complete body, load the tenant-scoped report and return resource-not-found for an absent or foreign
row, then append the decision and actor, then update its effective analytics disposition and replay
outbox in the same D1 batch, then form the response. `include` on a report excluded before any
rollup creates a pending replay; the processor rebuilds points from the stored D1 detail rows and
marks the outbox completed after the existing best-effort rollup writer returns. A Queue or
Analytics Engine failure leaves the outbox pending or failed and visible for retry rather than
claiming inclusion. `exclude` prevents future replay and future baseline use. Analytics Engine is
append-only, so excluding a report whose rollups were already written cannot subtract historical
points; the response and UI state that limitation explicitly. Deleting an override appends a clear
decision and restores the stored assessment default; it never deletes audit history.

**Migration `0012` carries this schema additively.** It adds nullable provenance, score, flag,
default-exclusion and effective-disposition columns to `report`; `report_authenticity_reason` keyed
by tenant, report and reason index; append-only `report_authenticity_override`; and
`report_authenticity_replay`, keyed by tenant and report, with `pending | completed | failed` state
and bounded failure detail. The applied `report` unique keys, the tenant/report foreign keys from
detail and warning tables, and the indexes from migrations `0001` and `0011` all remain intact.
Rows predating `0012` keep every new field null and render authenticity assessment unavailable; no
score, reason or provenance is invented from old bytes.

Replay compatibility is explicit. A legacy Queue message with no recipient identity is resolved by
section 3.1 before assessment. A duplicate report returns the already-stored assessment and writes
neither a second history observation nor a second default rollup. Archive reprocess preserves the
original receipt time, provenance and current override; it may complete a pending override replay
but never re-baselines or silently changes a historical score. A partially populated authenticity
row is a write-path defect that fails loudly, just as partially populated evidence already does.

Applied-schema tests must walk the exceptional paths, not only repository mocks: an absent, ambiguous, malformed and cryptographically unverifiable ARC set; a five-report baseline boundary; a duplicate;
a foreign-tenant override; D1 failure before rollup; override enqueue failure after the durable
outbox exists; include replay; exclusion after a prior rollup; a legacy row from `0011`; and every
foreign key and unique index surviving the complete migration sequence.

**Warnings are persisted at parse time, not recomputed.** Recomputing means re-parsing on every read,
and a parser that has since been fixed would show warnings the stored data was never processed under.
The stored warnings are what this report was actually understood by.

**Failure ordering.** Authenticate, validate the path ID, resolve the tenant-scoped report row,
return resource-not-found if absent or foreign, then read R2 or the evidence rows, then respond. A
missing archive object for a present report row is `resource-not-found` with the row left intact:
the archive is immutable and never deleted, so this means an operational fault worth surfacing rather
than a stale row worth cleaning up.

**Compatibility.** Migration `0011` is additive: `report_warning` keyed by tenant and report, and
authenticity columns on `report`, all nullable so every existing row remains valid and reads as not
evaluated. A row with a null `raw_size` is the definition of unrecorded evidence, and is the only
condition that selects the unrecorded variant; a recorded row has all three of `raw_size`, `sha256`
and `authenticity_envelope_from` non-null, and a row with some but not all of them is a write-path
defect that must fail loudly rather than degrade to unrecorded. No backfill is possible or attempted:
the bytes are still in the archive but what the parser observed at the time is not, and re-parsing
now would attribute today's parser's output to a report processed by an older one.

The write path itself is proven, not assumed. A report ingested after `0011` was applied returns the
recorded variant with its size, digest, schema generation, authenticity envelope and stored warnings
populated; the unrecorded variant is reachable only for rows that predate the migration, and that set
never grows.

**The named reachable consumers are the processor Queue consumer and the authenticated SPA route
`/reports`.** The processor resolves provenance, reads the baseline, persists the assessment and
enforces default analytics exclusion before rollup. `/reports` offers download, renders every stored
reason and provenance availability beside the report, accepts the authenticated include/exclude
override, exposes replay state and states the append-only Analytics Engine limitation. This is the
raw-download and evidence-persistence seam MSS-0078 requires and the processor plus authenticated
override seam MSS-0039 requires.

### 9.5 DKIM selector evidence

Selector health needs more than the record text. It needs what was published, when it was observed,
how strong the key is, and whether anything changed — and all four have to come from one observation
rather than four independent lookups disagreeing about a moment in time.

The store already exists. Section 9.1's snapshot captures DKIM selectors with their lookup name,
selector key, answer index and explicit present, absent or unresolved state, on the same schedule as
everything else. Selector health is a projection over that, and **must not resolve DNS itself**.

```ts
type SelectorKeyType = 'rsa' | 'ed25519' | 'unknown';

type SelectorState =
  | 'present'
  | 'absent'
  | 'unresolved'
  | 'ambiguous';   // more than one TXT record at the selector name

interface SelectorEvidence {
  selector: string;
  state: SelectorState;
  answerCount: number;             // TXT records at the name; > 1 means ambiguous
  observedAt: string;
  keyType: SelectorKeyType;
  keyBits: number | null;          // null for ed25519 and for unparseable keys
  isRevoked: boolean;              // an empty p= tag, which is a revocation
  isTestMode: boolean;             // t=y
  flags: readonly string[];
  firstObservedAt: string | null;
  lastChangedAt: string | null;
  discoveredBy: 'catalogue' | 'observed-in-report' | 'operator';
}
```

**A selector observed in a report and a selector found by catalogue sweep are different claims.**
One is proof the selector signs real mail; the other is a guess that happened to resolve.
`discoveredBy` keeps them apart, because advising an operator to remove a selector they are actively
signing with would break their mail, and a catalogue hit with no observed traffic is exactly the
candidate for removal that an observed one is not.

**More than one TXT record at a selector name is `ambiguous`, and this product never picks a
winner.** RFC 6376 section 3.6.2.2 states that TXT resource records must be unique for a particular
selector name, and that if there are multiple records in an RRset the results are undefined. Undefined
is the operative word: a verifier may take any of them, and different verifiers may take different
ones, so there is no fact of the matter about which key signs this operator's mail. Reducing the set
to one — first answer, longest key, the non-revoked one, any rule at all — would invent that fact and
report a selector as healthy on the strength of a record some receivers will never look at.

The mixed case makes the cost concrete. A selector with one revoked record and one live record is
reported as `ambiguous`, never as present-and-healthy, because a receiver that picks the revoked one
fails every signature and the operator has a live delivery problem that a reduced view would hide.
`keyType`, `keyBits`, `isRevoked`, `isTestMode` and `flags` are null or empty on an `ambiguous`
selector: there is no single record to describe, and describing one of them would be the reduction
this rule forbids. `answerCount` carries the count so the surface can say how many were found, and
the condition is itself a finding worth raising rather than a rendering problem to smooth over.

Multiple character-strings inside a *single* TXT record are a different thing entirely and are not
ambiguity. Section 3.6.2.2 requires them to be concatenated with no intervening whitespace before
use, which is exactly how a key longer than 255 octets is published. Concatenating them yields one
record and one unambiguous answer. Conflating the two would report every 2048-bit RSA selector in
existence as ambiguous.

**Snapshot history is read in one ordered pass per selector key, and the ordering is part of the
contract.** Selector history is read as the snapshots for one tenant and lookup name ordered by
`observedAt` ascending, and every derived field comes from that one ordered sequence:
`firstObservedAt` is the first snapshot in which the selector appears, `lastChangedAt` is the
`observedAt` of the most recent snapshot whose key material differs from its predecessor, and
`observedAt` and `state` come from the last element. Reading them independently lets three queries
land on three different snapshot generations and produce a selector that changed before it was first
observed. One ordered read, one moment in time.

A gap in the sequence is not a change. A selector absent from a snapshot because the run did not
complete is `unresolved` for that snapshot and is skipped when comparing key material, rather than
being read as a rotation to nothing and back.

**An empty `p=` tag is revocation, not absence.** It is a published statement that this key is
retired, which is materially different from the selector having no record at all, and different again
from a lookup that could not complete. Three states, never collapsed — the same rule as everywhere
else in this contract.

`keyBits` is null for ed25519 because the concept does not apply, and null for a key that will not
parse. Neither is a weak key, and neither may be scored as one.

**Rotation is derived from the snapshot history, not tracked separately.** `firstObservedAt` and
`lastChangedAt` come from comparing successive snapshots for the same selector key. A selector whose
key material changed between two snapshots rotated; one that has not changed since first observation
has not. Both are null when only one snapshot exists, which is not evidence of no rotation.

**Operator provenance is persisted, because it cannot be derived.** `catalogue` and
`observed-in-report` are both recoverable from data this product already holds — a catalogue sweep
knows what it swept and a report names the selectors that signed it — but a selector an operator
typed in is a fact about a human decision, and there is nowhere in the snapshot or report data it
could be inferred from. Without a durable record an operator-added selector is indistinguishable from
a catalogue guess on the next run and gets recommended for removal. Migration `0012` adds
`dkim_selector_provenance`, keyed by tenant, policy domain and selector, holding `discovered_by`,
`first_recorded_at` and a nullable `note`.

Provenance is recorded at the strongest claim and never downgraded. A selector first added by an
operator and later also found by catalogue sweep stays `operator`; one first found by sweep and later
observed signing a real report is promoted to `observed-in-report`, which is the strongest of the
three because it is proof rather than intent or guess. The ordering is `observed-in-report` above
`operator` above `catalogue`, and a row moves up it only.

**Compatibility.** Migration `0012` adds `dkim_selector_provenance` and nothing else for this
section; a selector with no provenance row reads as `catalogue`, which is the weakest claim and the
only honest default for a selector nobody recorded a reason for. Everything else here is a read
projection over the snapshot tables migration `0005` already applies, plus the report-observed
selector data already stored. **The named reachable
consumer is the authenticated SPA route `/assessments`**, whose selector-health surface is already
mounted and currently renders unavailable fields. This is the data seam MSS-0076 requires.

## 10. Durable coordination and scheduling

Frozen 2026-08-18. **Revised 2026-08-18 after wave 3 correctly refused to implement it.** The first
version froze method *names* without data shapes, dispatch, failure ordering or migration
compatibility, and named `assessment_run` and `alert_event` columns that do not exist in the applied
baseline schema. Freezing a name is not freezing a seam. This version is complete and implementable;
where it contradicts anything written earlier, this wins.

**The split is absolute. A Durable Object owns coordination; D1 owns history.** A DO must never
become the query surface for reporting, and D1 must never be used to serialise concurrent work — a
conditional `UPDATE` in D1 is an advisory hint, not a lock, and two isolates can both observe
success. Where an invariant is "exactly once", the DO owns it.

### 10.1 The coordinator

One Durable Object class, `TenantCoordinator`, SQLite-backed, one instance per tenant. Binding name
`TENANT_COORDINATOR` on the processor and app Workers. Instances are addressed by tenant only:

```ts
const coordinator = env.TENANT_COORDINATOR.getByName(tenantId);
```

`getByName` is the only permitted addressing form. Never `idFromString`, and never an id derived from
HTTP input — a caller cannot select a tenant through the wire, exactly as section 9 requires of the
repositories.

Its entire public surface is RPC methods on the class. It has no `fetch` handler; adding one is a
contract violation.

`LeaseKind` is a closed union: `'assessment' | 'alert-evaluation' | 'index-refresh' | 'backfill'`.
Adding a kind is a contract change, not a lane decision.

| Method | Contract |
|---|---|
| `acquireLease(kind, ttlMs): Promise<LeaseResult>` | Returns `{ acquired: true, leaseId, expiresAt }` to at most one caller while a lease of that `kind` is live, `{ acquired: false, expiresAt }` to every other. `ttlMs` is clamped to 1_000..900_000, never rejected. An expired lease is reacquirable without an explicit release — a crashed holder must never wedge a tenant permanently. |
| `releaseLease(kind, leaseId): Promise<boolean>` | Releases only if `leaseId` matches the live holder. A stale holder releasing after expiry returns `false` and changes nothing; it must never release its successor's lease. |
| `scheduleNextRun(kind, atEpochMs): Promise<void>` | Records intent and sets the alarm to the earliest pending time across all kinds. Alarms do not repeat; the handler reschedules. |
| `claimEvent(key, withinMs): Promise<ClaimResult>` | Phase one of alert suppression. See 10.4. |
| `confirmEvent(key, claimToken): Promise<boolean>` | Phase two. Makes the suppression durable. |
| `releaseClaim(key, claimToken): Promise<boolean>` | Abandons a claim so the key is immediately reclaimable. |
| `enqueueSubject(kind, subject): Promise<EnqueueResult>` | Adds one subject — a policy domain for the `assessment` kind — to that kind's pending queue and schedules the alarm for now unless one is already due sooner. **Idempotent**: enqueuing an already-pending subject returns `{ enqueued: false, state: 'already-queued' }` and changes nothing. This is what the `POST /api/v1/assessments` handler calls. |
| `getRunState(kind): Promise<RunState>` | Read-only view for diagnostics. Never a data source for a user-facing response. |

**`createEventIfNotRecent` is RETIRED.** It was named in the first version of this section and in
MSS-0115. It cannot express the two-phase protocol in 10.4 and must not be implemented.

### 10.2 Frozen data shapes

These are the public seam. No lane may add, rename or widen a field.

```ts
type LeaseKind = 'assessment' | 'alert-evaluation' | 'index-refresh' | 'backfill';
type RunOutcome = 'complete' | 'partial' | 'failed';
type AlertSeverity = 'info' | 'warn' | 'critical';

interface LeaseResult {
  acquired: boolean;
  leaseId: string | null;      // null when acquired is false
  expiresAt: number;           // epoch ms; when not acquired, when the current holder expires
}

interface RunState {
  kind: LeaseKind;
  status: 'idle' | 'scheduled' | 'running';
  leaseHolder: string | null;        // leaseId, null when not running
  leaseExpiresAt: number | null;     // epoch ms
  nextRunAt: number | null;          // epoch ms
  lastStartedAt: number | null;      // epoch ms
  lastFinishedAt: number | null;     // epoch ms
  lastOutcome: RunOutcome | null;    // null means never run under the coordinator
  lastErrorCode: string | null;
  consecutiveFailures: number;
  cursor: string | null;             // chunk resume point; non-null means work remains
}

interface AlertEvent {
  tenantId: string;
  alertRuleId: number;         // references alert_rule.id within the tenant
  domain: string | null;       // null for a tenant-wide event
  eventType: string;
  severity: AlertSeverity;
  detail: string | null;       // JSON-encoded, or null
  eventKey: string | null;     // null means unsuppressible, see 10.4 and 11.4
  createdAt: string;           // ISO 8601 UTC
}

interface ClaimResult {
  claimed: boolean;
  claimToken: string | null;   // null when claimed is false
  suppressedUntil: number | null;  // epoch ms, set when claimed is false
}

interface EnqueueResult {
  enqueued: boolean;
  state: 'queued' | 'already-queued' | 'running';
  scheduledFor: number | null;   // epoch ms of the alarm that will pick it up
}

// Coordinator-level failure. NOT an assessment of a domain — see 10.5.
interface CoordinatorFailure {
  tenantId: string;
  kind: LeaseKind;
  errorCode: string;
  retryCount: number;
  cursor: string | null;
  occurredAt: string;          // ISO 8601 UTC
}
```

`AlertEvent` maps one-to-one onto the `alert_event` table plus `event_key`. It deliberately carries
no `id` and no `deliveredAt` — those are assigned by D1 and by the delivery adapter respectively.

### 10.3 Alarm dispatch

Work is dispatched per `LeaseKind` through one frozen interface. The registry is a
`Record<LeaseKind, LeaseKindHandler>` in a single root-owned module; a lane supplies a handler, never
a new dispatch path.

```ts
interface ChunkResult {
  outcome: RunOutcome;
  cursor: string | null;       // non-null: more work remains, reschedule immediately
  errorCode: string | null;    // set when outcome is 'failed'
}

interface LeaseKindHandler {
  readonly kind: LeaseKind;
  runChunk(ctx: CoordinatorRunContext): Promise<ChunkResult>;
}

interface CoordinatorRunContext {
  tenantId: string;
  leaseId: string;
  cursor: string | null;       // resume point from the previous chunk
  deadlineAt: number;          // epoch ms; the handler must return before this
}
```

`alarm(alarmInfo)` runs this exact ordering. The ordering is part of the contract, not an
implementation detail:

1. **Reschedule first.** Set the next alarm from the pending schedule before doing any work, so a
   thrown handler still has a next alarm.
2. **Poison check.** If `alarmInfo.retryCount >= 5`, write a **`coordinator_failure`** row with
   `error_code = 'poison-alarm'`, clear that kind's schedule, and **return normally — never throw.**
   An alarm that always throws retries indefinitely and bills for it.

   **This row does NOT go in `assessment_run`.** Wave 4 found the defect: `assessment_run.domain` is
   `TEXT NOT NULL` in the applied baseline and the poison path has no domain in its frozen inputs —
   it may fail before any subject is dequeued. Do not invent a sentinel domain, do not make the
   column nullable, and do not rebuild the table. A poison alarm is a **coordination fault, not an
   assessment of a domain**, and belongs in its own table. Same rule for a handler that throws
   before dequeuing any subject.
3. **Dispatch due kinds sequentially, never concurrently.** For each: `acquireLease` → `runChunk` →
   write the history row → `releaseLease`. A kind whose lease is already held is skipped, not queued.
4. **Never hold a lease across the return.** Acquire, work, release, inside the handler.
5. **Chunk to fit.** If `ChunkResult.cursor` is non-null, call `scheduleNextRun(kind, now)` to
   continue. A tenant with more domains than one invocation can assess schedules a follow-on alarm;
   it does not run longer.
6. A handler that throws **after** dequeuing a subject is recorded as a `failed` `assessment_run`
   row for that subject, and does not prevent the remaining kinds dispatching. A handler that throws
   **before** dequeuing any subject is recorded as a `coordinator_failure` row, for the same reason
   as step 2.

**Write targets, stated once so no path has to infer them:** anything attributable to a specific
domain goes to `assessment_run`; anything attributable only to the tenant and the kind goes to
`coordinator_failure`. Every exceptional path in this section resolves to exactly one of those two,
and neither requires a column the path cannot populate.

### 10.4 Alert suppression is two-phase, and may duplicate rather than lose

Owner decision. **The accepted failure mode is that an alert may be delivered twice. An alert being
silently suppressed and never delivered is not acceptable** — it is the same principle as
skipped-never-pass: a security tool that quietly drops the signal it exists to raise is worse than
one that repeats itself.

A non-null `eventKey` is the suppression identity. It is caller-constructed and must be stable for
"the same condition on the same subject": `${alertRuleId}:${domain}:${eventType}` unless a rule
documents otherwise. A null `eventKey` is unsuppressible and follows section 11.4 step 1.

The exact ordering, which no lane may reorder:

1. `claimEvent(key, withinMs)`. If `claimed` is false, **stop** — the condition is suppressed, no row
   is written and nothing is delivered.
2. If `claimed` is true, **write the `alert_event` row to D1.**
3. If the D1 write fails, call `releaseClaim(key, claimToken)` and **do not deliver.** The key is
   immediately reclaimable and the next evaluation retries cleanly.
4. If the D1 write succeeds, **deliver, then** `confirmEvent(key, claimToken)`.
5. **Deliver before confirming, never the reverse.** Confirming first converts a delivery failure
   into a silent miss, which is the one outcome this design exists to prevent.
6. An unconfirmed claim expires after `CLAIM_GRACE_MS = 60_000` and the key becomes claimable again.
   A process that dies between steps 1 and 4 therefore re-delivers on the next evaluation. That is
   the intended behaviour.

### 10.5 What D1 owns, and how it changes

**The baseline schema in `0001_initial.sql` is authoritative and already has consumers.** Both tables
exist with columns this section does not get to redefine. `assessment_run` carries
`id, tenant_id, domain, started_at, finished_at, score, grade`; `alert_event` carries
`id, tenant_id, alert_rule_id, domain, event_type, severity, detail, created_at, delivered_at`.

The coordinator needs five additions. **All are additive and nullable, so every existing row and
every existing consumer keeps working with no backfill and no rewrite.** This is migration `0004`:

```sql
ALTER TABLE assessment_run ADD COLUMN kind TEXT;
ALTER TABLE assessment_run ADD COLUMN outcome TEXT;
ALTER TABLE assessment_run ADD COLUMN error_code TEXT;
ALTER TABLE alert_event  ADD COLUMN event_key TEXT;

CREATE INDEX IF NOT EXISTS alert_event_by_tenant_key_created_at
  ON alert_event (tenant_id, event_key, created_at DESC);

-- Coordination faults that cannot be attributed to a domain. Added because
-- assessment_run.domain is TEXT NOT NULL and the poison-alarm path has no
-- domain to supply. See 10.3.
CREATE TABLE IF NOT EXISTS coordinator_failure (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  error_code TEXT NOT NULL,
  retry_count INTEGER NOT NULL,
  cursor TEXT,
  occurred_at TEXT NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE INDEX IF NOT EXISTS coordinator_failure_by_tenant_kind_occurred_at
  ON coordinator_failure (tenant_id, kind, occurred_at DESC);
```

`coordinator_failure` is a **new** table, so it carries no legacy rows and its columns may be NOT
NULL. It is the only structural addition; everything touching an existing table stays additive and
nullable.

**Exceptional paths walked against the applied schema, so no lane has to rediscover them.** Wave 4's
lesson was that a field-complete contract still fails if its exceptional paths were never traced:

- **Foreign keys are enforced.** `0001` and `0002` both set `PRAGMA foreign_keys = ON`. A row whose
  tenant does not exist is rejected, not silently accepted.
- **The default tenant row is seeded** by `0001`, so `coordinator_failure`'s FK to `tenant` holds
  from the first write. Do not add a defensive upsert.
- **`alert_event` has a foreign key to `alert_rule`**, so an alert event cannot be written before its
  rule row exists. The alert engine creates or resolves the rule first; a delivery path that
  synthesises an event with no rule will fail the FK at write time, after the DO claim has already
  been taken. Resolve the rule *before* `claimEvent`, never between claim and write.
- **A `failed` `assessment_run` row still needs `started_at`**, which is NOT NULL. The
  failed-after-dequeue path has one; the poison path does not, which is the second reason it uses
  `coordinator_failure`.
- **`assessment_finding` writes nothing on a failed run.** Its NOT NULL columns are only reached on
  a run that produced findings.
- **Migration `0004` follows `0003`'s form**, which does not repeat the pragma. Match the file it
  follows rather than `0001`.

Rules that go with it:

- **No backfill.** Rows predating the coordinator keep `kind`, `outcome` and `error_code` NULL. A
  NULL `outcome` means "ran before the coordinator existed", which is distinct from `failed` and must
  be rendered as unknown, never as a failure and never as a pass.
- Readers must tolerate NULL in all four new columns indefinitely. Do not add a NOT NULL constraint
  in a later migration.
- Tenant scoping is unchanged and non-negotiable: `tenant_id` first in every bind, every returned row
  rejected on mismatch, exactly as section 9 requires.
- The DO decides *whether* an event fires; D1 records *that* it fired. **Suppression is never
  computed by querying `alert_event`.** The index above exists for history and UI queries, not for
  the suppression decision.

### 10.6 Cost and failure posture

Only schedule an alarm when there is work. Do not wake every tenant on a short fixed interval — each
invocation bills, and a per-tenant heartbeat across a large tenant set is the standard way to make
this expensive by accident.

A coordinator that is unreachable degrades to **skipped**, never to a silent pass and never to
running unserialised. Same rule as a failed check: a coordination step that could not run is
excluded, not assumed successful.

### 10.7 Testing

`@cloudflare/vitest-pool-workers`, with `runInDurableObject` for storage assertions and
`runDurableObjectAlarm` to fire alarms without waiting. Each of these is an invariant the whole
cluster rests on and none is guaranteed by the type system:

- lease exclusion — a second `acquireLease` while one is live returns `acquired: false`;
- expiry reacquisition — a lease past `expiresAt` is acquirable without an explicit release;
- stale-release rejection — an expired holder's `releaseLease` returns `false` and does not release
  its successor;
- claim suppression — a second `claimEvent` inside `withinMs` returns `claimed: false`;
- claim expiry — an unconfirmed claim is reclaimable after `CLAIM_GRACE_MS`;
- release-on-D1-failure — `releaseClaim` makes the key immediately reclaimable;
- poison alarm — `retryCount >= 5` writes a `failed` row and returns without throwing;
- chunk continuation — a non-null `cursor` schedules a follow-on alarm;
- **poison with no subject dequeued** — writes a `coordinator_failure` row and NOT an
  `assessment_run` row, and does not throw. This is the path wave 4 found unimplementable; it needs
  a test that would have caught it;
- **handler throws after dequeuing** — writes a `failed` `assessment_run` row for that subject and
  the remaining kinds still dispatch;
- **enqueue idempotence** — enqueuing an already-pending subject returns
  `{ enqueued: false, state: 'already-queued' }` and does not duplicate work;
- **on-demand round trip** — `POST /api/v1/assessments` enqueues and returns `202` without running
  the assessment inline, and the run subsequently appears on `GET /api/v1/assessments`.

## 11. Alerting

MSS-0115 owns the engine, and `src/alerting/engine.ts` already implements evaluation, dedupe and
suppression against the `alert_rule` and `alert_event` tables migration `0001` applies. This section
freezes what it lacked: the versioned rule configuration, the channel and delivery-attempt shapes,
the digest, the API, the failure ordering and the reachable consumer. **Extend that engine; do not
replace it.**

### 11.1 Severity is already frozen, and is not renamed

The enum is `'critical' | 'warn' | 'info'`, as `src/shared/types.ts` already declares. It is not
`warning`. Renaming it would rewrite every stored row to buy nothing, and a read-side mapping between
two spellings is a permanent source of one of them leaking into a comparison that then matches
nothing. There is one spelling.

Severity selects delivery: `critical` delivers immediately, `warn` and `info` accumulate into the
daily digest. A rule may override this per rule, but the default is derived from severity and an
absent `delivery` in stored configuration reads as that derivation.

### 11.2 Frozen data shapes

```ts
type AlertSeverity = 'critical' | 'warn' | 'info';
type AlertDeliveryMode = 'immediate' | 'digest';
type AlertChannelKind = 'webhook' | 'email' | 'slack' | 'teams';

interface AlertRuleConfigV1 {
  configVersion: 1;
  delivery: AlertDeliveryMode;
  scope: 'all' | readonly string[];        // policy domains this rule applies to
  channelIds: readonly string[];
  threshold: number;
  evaluationIntervalSeconds: number;
  dedupeWindowSeconds: number;
  baselineWindowDays: number | null;       // null when the rule needs no baseline
  comparisonWindowDays: number | null;     // null when the rule compares no window
  suppressions: readonly AlertSuppression[];
  parameters: Readonly<Record<string, string | number | boolean>>;
}

interface AlertChannelRecord {
  channelId: string;                       // stable slug, operator-chosen, lowercase
  kind: AlertChannelKind;
  enabled: boolean;
  target: string;                          // never returned in full; see 11.5
  targetPreview: string;                   // the redacted form the API returns
  createdAt: string;
  lastAttemptAt: string | null;
  lastOutcome: AlertAttemptOutcome | null;
}

type AlertAttemptOutcome = 'delivered' | 'retryable-failure' | 'permanent-failure';

interface AlertDeliveryAttempt {
  attemptId: string;
  eventId: number | null;                  // null on a digest attempt
  digestId: string | null;                 // null on an event attempt
  channelId: string;
  attemptNumber: number;                   // 1-based, bounded by 11.4
  at: string;
  outcome: AlertAttemptOutcome;
  statusCode: number | null;
  detail: string | null;                   // never carries the channel target
}

type AlertEventDeliveryState =
  | 'pending' | 'delivered' | 'digested' | 'failed';

type AlertChannelObligationState =
  | 'pending'              // still owed, budget remains
  | 'delivered'
  | 'permanently-failed'   // a non-retryable outcome; budget not spent
  | 'exhausted';           // three retryable failures, budget spent

interface AlertChannelObligation {
  eventId: number;
  channelId: string;                       // resolved at event-write time, never re-read
  state: AlertChannelObligationState;
  attemptCount: number;                    // 0 through 3
  resolvedAt: string | null;               // null while pending
}

interface AlertHistoryEntry {
  eventId: number;
  ruleId: number;
  ruleType: string;
  eventKey: string | null;                 // null means unsuppressible
  policyDomain: string | null;
  eventType: string;
  severity: AlertSeverity;
  detail: string | null;
  createdAt: string;
  deliveryState: AlertEventDeliveryState;
  obligations: readonly AlertChannelObligation[];  // empty on a digest event
  attempts: readonly AlertDeliveryAttempt[];
}

interface AlertDigestRecord {
  digestId: string;
  channelId: string;                       // a digest is always for exactly one channel
  periodStart: string;                     // inclusive
  periodEnd: string | null;                // exclusive; null while state is 'open'
  eventIds: readonly number[];
  state: AlertDigestState;
  attemptCount: number;                    // 0 through 3
  attempts: readonly AlertDeliveryAttempt[];
}

type AlertDigestState =
  | 'open'        // accumulating members; no delivery obligation yet
  | 'pending'     // membership and period frozen; delivery owed
  | 'delivered'
  | 'failed';
```

### 11.3 API

| Method | Path | Input | Result |
|---|---|---|---|
| `GET` | `/api/v1/alerts/rules` | No query or body | `{ rules }`, every rule for the tenant with its parsed `AlertRuleConfigV1` |
| `PATCH` | `/api/v1/alerts/rules/:ruleId` | One positive safe-integer path ID; body is exactly `{ "enabled"?, "severity"?, "delivery"?, "scope"?, "channelIds"?, "threshold"?, "parameters"? }` with at least one key | `{ rule }` with the merged configuration |
| `GET` | `/api/v1/alerts/channels` | No query or body | `{ channels }` with redacted targets |
| `POST` | `/api/v1/alerts/channels` | Body is exactly `{ "channelId", "kind", "target" }` | `201` with `{ channel }` |
| `DELETE` | `/api/v1/alerts/channels/:channelId` | One URL-encoded channel ID; no query or body | `{ channel, detachedFromRules }` |
| `POST` | `/api/v1/alerts/channels/:channelId/test` | No query or body | `{ attempt }`, the real delivery attempt against a synthetic event |
| `GET` | `/api/v1/alerts/history` | Optional single `policyDomain`, `severity` and integer `limit` from 1 through 100 | `{ events }` newest first, each with its attempts |
| `GET` | `/api/v1/alerts/digests` | Optional integer `limit` from 1 through 100 | `{ digests }` newest first |

`ruleId` is the existing integer `alert_rule.id`. Rules are not created or deleted through the API:
the shipped rule types are seeded by migration and the operator enables, scopes and tunes them. A
rule type with no seeded row is a deployment defect, not an operator action.

### 11.4 Failure ordering, and what happens when a channel is down

Section 10.4's claim ordering is unchanged and no lane may reorder it. This section defines what
"deliver" means in step 4 when there is more than one channel.

1. **A null `eventKey` skips claiming entirely.** It is unsuppressible by construction: it never
   matches a claim window, so it goes straight to the D1 write and then delivery, every time. This is
   the frozen meaning of the nullable column migration `0004` added.
2. The `alert_event` row is written before any channel is attempted. Delivery never precedes
   persistence, so a delivered alert with no history row is impossible. **The claim token is written
   on that same row, in the same statement.** Section 10.4 confirms a claim with the token returned
   by `claimEvent`, and that token lives only in the memory of the isolate that claimed it. Retry
   runs later, from an alarm, in a different isolate, so without persisting the token no retry can
   ever confirm the claim it is retrying — the claim would always expire and the alert would
   re-deliver on every subsequent evaluation forever. Persisting it in the same write keeps the
   token and the row atomic: either both exist or neither does.
3. **A `digest` event is confirmed on enrolment, not on delivery.** It is written with
   `deliveryState: 'digested'`, added to the pending digest, and step 4 of 10.4 confirms the claim at
   that point. The digest itself carries the delivery obligation from then on.
4. **An `immediate` event's channel obligations are written with the event row, before the first
   attempt, and are never re-read from the rule afterwards.** The set of channels a rule names is
   resolved once, at the moment the event is raised, and persisted as one `AlertChannelObligation`
   row per channel in the same write as the `alert_event` row and its claim token. This is the same
   rule step 8 already applies to digest membership, for the same reason: retry runs later, from an
   alarm, in a different isolate, and a rule's `channelIds` may have changed in between. Re-reading
   the rule at retry time would deliver to a channel nobody chose when the alert was raised, or
   silently stop owing a channel the operator was promised, with no trace either way. Obligations
   record what was owed; attempts record what was tried.

   An event with obligations written and zero attempts made is the crash-recovery case, and it is
   recoverable precisely because the obligations are durable: the alarm finds `pending` obligations
   and continues. Without them a crash between the event write and the first attempt leaves nothing
   saying delivery was ever owed.

   The event then attempts every enabled obligated channel **independently**. One channel being down
   never prevents another from delivering, and channels are attempted sequentially within the
   connection cap, never fanned out unbounded. A channel deleted between enrolment and attempt keeps
   its obligation and records a `permanent-failure` attempt naming the missing channel ID, exactly as
   11.6 already specifies for a `channelIds` entry naming no existing channel.
5. The event becomes `delivered` when **at least one** obligation reaches `delivered`, and the claim
   is confirmed at that point. Partial success is success: the operator has been told. The event's
   `deliveryState` is derived from its obligations and is never stored independently of them, so the
   two can never disagree about whether an alert was delivered.
6. A `retryable-failure` is retried through the coordinator alarm, never an inline loop and never a
   sleep. The budget is **three attempts per channel**, exponentially backed off. A `4xx` other than
   `408` and `429` is a `permanent-failure` and is not retried, because a malformed webhook target
   will not become well-formed.
7. **When every obligation is terminal — `exhausted` or `permanently-failed` — and none reached
   `delivered`, the event becomes `failed`, the claim is confirmed, and retrying stops.** This is not the silent suppression 10.4 forbids: the failure is a row in
   `/api/v1/alerts/history` with every attempt and its status code attached, and it is surfaced in
   the UI. The prohibition is on losing the signal without trace. Retrying a dead channel forever
   would consume the daily alarm budget and delay every other alert, which loses signal for real.
8. **A digest is emitted per channel on the existing daily schedule**, by the same coordinator
   alarm. There is no second schedule and no second cron, and the cadence is owned by this contract
   rather than configured per rule: a rule chooses `immediate` or `digest`, not how often the digest
   runs.

   Per channel is the only coherent answer. Events enrolled in a digest come from different rules
   naming different channels, so a single global digest would have no defined destination. One
   digest per channel carries exactly the events whose rules named that channel, and an event whose
   rule names three channels is a member of three digests.

   **Channel membership is resolved at enrolment and stored on the membership row**, not read from
   the rule at send time. A rule's `channelIds` may change between an event being enrolled and the
   digest being sent, and resolving late would deliver an event to a channel that was not chosen when
   it was raised, or silently drop it from a digest it was already counted in. The membership is a
   snapshot of the decision at the moment it was made.

   **A digest is `open` while it accumulates and `pending` once its membership is frozen, and the
   two are different states rather than one.** An `open` digest is the single accumulation point for
   its channel: enrolment adds members to it, and it carries no delivery obligation and no
   `periodEnd`. The daily alarm freezes it — `periodEnd` is set to the alarm's evaluation instant,
   the state becomes `pending`, and a new `open` digest is created for that channel to receive
   everything raised from that instant on. From the freeze onward the membership is closed: nothing
   joins a `pending`, `delivered` or `failed` digest, ever.

   Collapsing the two into one `pending` state is the defect this replaces. A retry of a failed
   digest runs from a later alarm, and without the distinction it has no way to tell the members it
   is obliged to deliver from members enrolled after it was frozen. It would either send a digest
   whose contents no longer match the period it claims, or re-freeze a period boundary that has
   already been reported, and both break the half-open guarantee below. `periodEnd` is nullable for
   the same reason: while a digest is open there is no honest exclusive bound to record, and writing
   a provisional one that later moves would make every stored boundary untrustworthy.

   **Period boundaries are half-open and frozen per channel.** `periodStart` is the `periodEnd` of
   the last frozen digest for that channel — `pending`, `delivered` or `failed` alike, because the
   boundary is set at freeze and does not depend on the delivery outcome — or the `createdAt` of the
   oldest member when there is none. `periodEnd` is the alarm's evaluation instant at freeze.
   Half-open `[periodStart, periodEnd)` means consecutive digests can neither overlap nor leave a
   gap, so no event is reported twice or lost between two periods.

   **Exactly one `open` digest exists per channel at a time**, enforced by the schema rather than by
   convention. Two would split a period's events across two digests with no defined boundary between
   them.
9. **A failed digest is retried as a whole and its members are never re-emitted individually.**
   Member events keep `deliveryState: 'digested'`. Re-emitting a day of accumulated `warn` and `info`
   events as immediates because one digest send failed would bury the operator in exactly the noise
   the digest exists to prevent. A digest that exhausts its budget is `failed` and visible on
   `/api/v1/alerts/digests`, and its members are then enrolled into that channel's current `open`
   digest rather than abandoned. That carry-forward is an explicit re-enrolment onto the open digest,
   not an extension of the failed one: the failed digest keeps its own frozen period and membership
   as the durable record of what was attempted and lost, and the events appear once more in the next
   period they are actually delivered in. An event may therefore be a member of two digests for one
   channel — one failed, one delivered — and a reader must count delivered membership, not membership.
10. **A channel test writes no `alert_event` row at all.** `alert_event` requires a non-null
    `alert_rule_id` with a foreign key and, before the change in 11.6, a non-null `domain`. A test
    send has no rule and no domain, so satisfying those columns would mean inventing a rule identity
    and a policy domain and then writing them into the operator's alert history, where they would be
    indistinguishable from a real alert about a real domain. The test instead builds a synthetic
    payload in memory, hands it straight to the channel adapter, and records only an
    `AlertDeliveryAttempt` with both `eventId` and `digestId` null. **Both null is the frozen meaning
    of a channel test**, and it is the only case in which both are null.

11. **A tenant-wide event carries a null policy domain rather than a fabricated one.** Ingest
    pipeline health is a property of the tenant, not of any single domain, so there is no honest
    value for `domain`. A sentinel string would be a fabricated domain sitting in history and in
    every filter that groups by domain. `AlertHistoryEntry.policyDomain` is already nullable in
    11.2; 11.6 makes the column match it. Null means tenant-wide, and a per-domain filter must
    exclude tenant-wide events rather than silently matching them.

12. Every attempt, successful or not, appends an `AlertDeliveryAttempt` row. Attempt history is
    append-only.

### 11.5 Channels

Four kinds, in the order they are built: `webhook` and `email` first, then `slack`, then `teams`.

**A channel target is a credential and is never returned.** A Slack or Teams incoming-webhook URL is
a bearer secret: anyone holding it can post as that integration. `GET /api/v1/alerts/channels`
returns `targetPreview` — the scheme, host and a fixed-length suffix mask — and never `target`.
`AlertDeliveryAttempt.detail` never carries the target either, which matters because attempt detail
is the field most likely to end up in a log line or a screenshot.

`webhook` posts the event as JSON to an operator-supplied HTTPS URL. `http` is rejected. The request
carries a bounded timeout and no redirects are followed, because a redirect turns an operator-vetted
destination into an unvetted one.

**The URL is validated at creation and re-validated identically at every send.** A stored target is
not trusted because it passed once: the validator is one function, called from both paths, so the
two can never diverge. It requires the `https:` scheme, rejects userinfo in the authority — a
credential in a URL is a credential in every log line and every `targetPreview` — rejects any port
other than 443, and rejects a host that is an IP literal in any form, a bare label, or ends in
`.local`, `.internal`, `.localhost`, `.home.arpa` or `.invalid`. A registrable public hostname is the
only accepted form.

**This runtime cannot implement the resolve-then-pin defence, and this contract does not pretend
otherwise.** The textbook mitigation for DNS rebinding is to resolve the hostname, validate the
resolved address against a deny list and then connect to that exact address. Workers `fetch()` owns
resolution internally and exposes no way to pin a connection to an address the Worker chose, so
between any check a Worker could make and the connection it opens there is a gap it cannot close.
Specifying a rebinding check here would produce code that looks like a control and enforces nothing.

The defences that do hold on this runtime are these, and they are the whole of it:

- **The platform refuses the destinations that matter.** A Worker requesting a host it cannot reach
  fails with error `1021`, and a subrequest resolving to a Cloudflare-owned IP address fails with
  error `1024`. Both are runtime refusals, upstream of anything this product decides, and neither can
  be talked out of by a rebinding answer.
- **`1024` is a `permanent-failure`, named as itself.** An operator whose webhook host sits behind
  Cloudflare will hit it every time, and it will never become a success. Retrying it three times per
  event spends the alarm budget to no purpose, and reporting it as a generic failure leaves the
  operator debugging a firewall that is not the problem. The attempt detail says the destination is
  not reachable from this runtime and why.
- **No redirects, already stated above, is the rebinding control that actually applies here.** A
  redirect is the one mechanism by which a validated URL becomes a different destination within a
  single send, and refusing to follow one removes it.
- **The response is discarded.** Only the status code and a bounded, non-echoing detail string are
  recorded on the `AlertDeliveryAttempt`; the body is never read into storage, never returned by any
  API and never rendered. Reading a response back is what converts an outbound request into a
  read primitive, and this product has no use for a webhook's reply.

Egress that genuinely needs to reach an operator's private network is out of scope and is not
approximated. There is a supported Cloudflare path for it, and adopting one is a deliberate decision
with its own task, not something a webhook validator gets to allow by loosening a check.

`email` sends through the Worker `send_email` binding from the reporting domain. Two operational
facts belong here rather than being rediscovered: the sender must be on an onboarded domain, and
messages sent through `send_email` **appear as "dropped" in the Email Routing summary even when they
were delivered successfully**. That summary is not evidence of failure and must not be treated as
delivery telemetry — the `AlertDeliveryAttempt` row is.

**The sender identity is a fixed configured address on the reporting domain, and it is never the
report ingest address.** The ingest address is published in DNS precisely so that anyone may mail it,
and every byte arriving there is treated as hostile input. Sending operator notifications from it
would invite replies into the ingest pipeline and make a notification indistinguishable in origin
from an unauthenticated third-party submission. The notification sender is its own configuration key
under section 5, and its mailbox discards inbound mail: nothing in this product has an inbound path,
per the rule stated above for chat channels.

**Template selection is by event type, with one frozen fallback, and an unmapped type never blocks
delivery.** Each rule's `eventType` maps to exactly one renderer; a type with no mapping renders
through a generic notification template carrying severity, domain, event type, detail and a link to
`/alerts`, and records a `delivered` attempt. Refusing to send because a template is missing would
turn a cosmetic gap into a lost `critical` alert, which is the failure this whole section exists to
prevent. A digest has one renderer regardless of the event types it contains, because its subject is
the period, not any one event.

A notification names the domain and the finding and links back to the application; it does not
reproduce report contents or authentication detail in the message body. Alert mail is delivered to an
operator's ordinary mailbox with no guarantee about where it is stored or forwarded, and the
application behind Access is where that detail belongs.

`slack` and `teams` post to incoming webhooks. Teams additionally gets an operator-run setup flow so
the integration can be installed without hand-assembling a URL; that flow is one-directional by
design. Nothing in this product receives from a chat platform, and no channel kind has an inbound
path. A notification integration with a receive path is a remote command surface on a security tool,
and there is no requirement that justifies it.

The in-memory channel rate limiter is per Worker isolate and is **best-effort burst damping only**.
It does not enforce a global tenant or channel limit across isolates, restarts or concurrent Worker
instances. A durable global limit requires a coordinating Durable Object or equivalent persistent
seam; until that exists, the chat-delivery acceptance criterion requiring a real rate limit remains
unmet.

### 11.6 Seeded rules and compatibility

Migration `0008` is additive. It applies `alert_channel`, `alert_delivery_attempt`, `alert_digest`
and `alert_digest_member`, all tenant-scoped with composite tenant keys, and adds a nullable
`delivery_state` column to `alert_event`. It seeds one `alert_rule` row per shipped rule type with
`configVersion: 1`: new sender (`warn`, digest), compliance and posture regression (`critical`,
immediate), DNS drift and policy downgrade (`critical`, immediate), failure spike and delivery health
(`warn`, digest) and ingest pipeline health (`critical`, immediate). Seeded rules are enabled with no
channels attached, so a deployment that configures nothing evaluates rules, records events in history
and delivers nowhere — visible, and not a surprise send to an address the operator never chose.

**Migration `0010` carries the schema the four gaps above need**, additively where SQLite allows it
and by table rebuild where it does not:

- `alert_event.claim_token`, nullable, holding the section 10.4 claim token so an alarm-driven retry
  in a later isolate can confirm the claim it is retrying. Nullable because rows written before this
  migration have no token; a retry finding a null token treats the claim as unconfirmable and lets it
  expire rather than guessing one.
- `alert_rule_evaluation`, keyed by tenant, rule and domain, holding `last_evaluated_at`. The
  `AlertStorage` interface already declares `lastEvaluatedAt` and `markEvaluated`, but no table backs
  them, so `evaluationIntervalSeconds` currently has nothing durable to compare against and a fresh
  isolate has no memory of when a rule last ran. A rule with an interval and no stored state
  evaluates on the next alarm and records it; it does not skip.
- `alert_digest` gains `channel_id`, and `alert_digest_member` stores the channel membership resolved
  at enrolment.
- **`alert_event.domain` becomes nullable.** SQLite cannot drop a `NOT NULL` constraint in place, so
  this is a table rebuild: create the replacement, copy, drop, rename, recreate every index, all
  inside the migration. Walk the exceptional paths against the applied schema rather than a mock —
  the foreign key from `alert_event` to `alert_rule` and the indexes migration `0004` added on
  `(tenant_id, event_key, created_at)` and `(tenant_id, domain, created_at)` must all survive, and
  the second of those now indexes a nullable column.
- `alert_delivery_attempt` permits both parent IDs to be null only for the channel-test case in
  11.4 step 10; both non-null remains invalid.

Read-only production proof immediately before migration construction found zero `alert_digest` and
zero `alert_digest_member` rows. Migration `0010` therefore rebuilds both tables with `channel_id`
non-null and no default. An unexpected legacy row makes the migration fail visibly rather than
fabricating a channel membership. This is the compatibility boundary for a pre-`0010` digest.

**Migration `0012` carries the schema the delivery-obligation, cadence and digest-lifecycle freezes
need.** It is one migration covering the whole of this wave's schema change: section 9.1's
`domain_change` ledger, section 9.5's `dkim_selector_provenance`, section 3.1's `ingest_address`
directory and section 9.4's report-authenticity columns, reason, override and replay tables are part
of the same numbered file. Its alerting portion is a rebuild of `alert_digest` and
`alert_rule_evaluation` plus one new table:

- **`alert_event_channel`**, keyed by tenant, event and channel, holding `state` and `resolved_at`.
  This is the durable record of what delivery was owed to which channel, written in the same
  statement as the `alert_event` row and its claim token so an event can never exist with its
  obligations missing. `state` is constrained to `pending`, `delivered`, `permanently-failed` and
  `exhausted`. The channel ID is stored as a value and is deliberately **not** a foreign key onto
  `alert_channel`: an obligation must survive the channel being deleted, because what was owed is
  history and deleting a channel does not un-owe it. 11.4 step 4 already defines what a deleted
  channel records.
- **`alert_digest.state` gains `open`** and **`period_end` becomes nullable**. SQLite can alter
  neither a `CHECK` constraint nor a `NOT NULL` in place, so this is a table rebuild on the same
  pattern as `0010`: create the replacement, copy, drop, rename, recreate every index, all inside the
  migration, and walk the exceptional paths against the applied schema rather than a mock. The
  foreign key from `alert_digest_member` onto `(tenant_id, digest_id, channel_id)` and the one from
  `alert_delivery_attempt` onto `(tenant_id, digest_id)` must both survive the rebuild, and
  `alert_digest_by_tenant_state_period_end` now indexes a nullable column.
- **`alert_rule_evaluation` gains a scope identity, so a tenant-wide rule has somewhere to record
  that it ran.** The table `0010` applied is keyed by `(tenant_id, alert_rule_id, domain)` with
  `domain NOT NULL`, and the seeded ingest pipeline health rule is tenant-wide: it has no domain, so
  it has no key, so `evaluationIntervalSeconds` has nothing durable to compare against for exactly
  the rule most likely to fire during an outage. The rebuild adds
  `scope_kind TEXT NOT NULL CHECK (scope_kind IN ('domain', 'tenant'))` and makes `domain` nullable,
  null meaning tenant-wide on the same terms as `alert_event.domain`.

  **Uniqueness is enforced by two partial indexes, not by a primary key over a nullable column.**
  One unique index on `(tenant_id, alert_rule_id, domain)` where `scope_kind = 'domain'`, and one on
  `(tenant_id, alert_rule_id)` where `scope_kind = 'tenant'`. SQLite permits nulls in a rowid table's
  `PRIMARY KEY` and treats distinct nulls as distinct for uniqueness, so a nullable `domain` inside
  the key would silently allow one duplicate tenant-wide row per evaluation — the rule would appear
  never to have run, evaluate on every alarm, and the interval would be inert with nothing failing.
  The partial indexes give correct uniqueness for both scopes without inventing a sentinel domain.

- **A partial unique index enforces exactly one `open` digest per tenant and channel**, on
  `(tenant_id, channel_id) WHERE state = 'open'`. 11.4 step 8 requires this and a uniqueness rule
  that lives only in application code is a rule that a concurrent alarm breaks.

Read-only production proof immediately before this migration was constructed found zero
`alert_digest`, zero `alert_digest_member`, zero `alert_event` and zero `alert_channel` rows, with
the five seeded rules present and enabled. The rebuild therefore has no legacy digest to interpret,
and an unexpected row makes it fail visibly rather than inventing a state for it.

**`attemptCount` on both `AlertChannelObligation` and `AlertDigestRecord` is derived, not stored.**
It is the count of `alert_delivery_attempt` rows for that event-and-channel or that digest. Attempt
history is append-only per 11.4 step 12, so a stored counter could only ever drift from it, and the
budget check must be made against the same rows the operator sees in history rather than against a
second number that claims to summarise them.

Reading legacy rows is defined and requires no rewrite:

- `config_json` without `configVersion` reads as version 1. `delivery` is derived from severity,
  `scope` defaults to `'all'`, and the existing `channels`, `threshold`,
  `evaluationIntervalSeconds`, `dedupeWindowSeconds` and `suppressions` fields are carried through
  unchanged under the names they already have.
- A `channelIds` entry naming no existing channel is not an error at evaluation time. It records a
  `permanent-failure` attempt whose detail names the missing channel ID, so a mistyped channel is
  visible in history rather than silently delivering to nothing.
- `alert_event` rows predating `delivery_state` read as `delivered` when `delivered_at` is non-null
  and `pending` when it is null.
- `event_key` stays nullable and null keeps meaning unsuppressible, per 11.4 step 1.
- `alert_event.domain` rows written before `0010` are all non-null, so nothing needs interpreting;
  null appears only on tenant-wide events raised afterwards.

**What this section does not own.** Each rule's own detection semantics belong to its own task, not
here: what a baseline is measured over, what counts as a regression, what a spike is relative to.
This contract freezes only where those live — `baselineWindowDays` and `comparisonWindowDays` on
`AlertRuleConfigV1` — so every rule expresses a window the same way. Correlating a detected change
against a change the operator made deliberately through this product belongs to MSS-0118, and its
seam is the domain-mutation trail from section 9.1 rather than anything new: a drift alert for a
record this product changed minutes earlier on the operator's instruction is noise, and MSS-0118 owns
deciding that.

**The named reachable consumers are the authenticated SPA route `/alerts`** — rules with their
enable, scope and channel controls, channels with add, test and remove, and history with per-attempt
outcomes — **and the coordinator alarm handler** that evaluates rules, dispatches immediate
deliveries and emits the daily digest. Neither is optional: a rules API with no evaluator, or an
evaluator with no way to see what it did, fails the reachable-consumer requirement on its own.


## 12. Failure reports

MSS-0164 landed parser compatibility with what deployed generators actually emit. This section
freezes what was still missing: where a parsed failure report is stored, what of it is deliberately
never stored, and how the processor dispatches it. Until this exists the processor routes
`dmarc-failure` to `unsupported` and the parser is never invoked.

### 12.1 This is the most sensitive data this product handles

An aggregate report is a count of messages. A failure report is a *message*. RFC 9991 section 7.1
states that failure reports may contain message content as well as trace header fields, and can
expose sender and recipient identifiers; it observes that although the reporting format supports
redaction, reports remain capable of exposing the entire message to the report consumer.

**The redaction guidance in RFC 9991 section 7 and RFC 6590 is addressed to the generator, and this
product is the consumer.** Section 2 of RFC 9991 tells generators to include as much of the header
fields and body as possible, consistent with their own privacy policies, and the RFC sets no
normative requirement to redact anything. A generator with no privacy policy therefore sends the
whole message, lawfully, and nothing upstream prevents it. The boundary has to be enforced here, on
receipt, or it is not enforced at all.

**Failure-report raw bytes are the deliberate exception to section 2.1 permanent archive.** The default retention period is seven days. When `FAILURE_REPORT_RETENTION_DAYS` is absent the processor uses seven days; a present value must be a canonical whole number from 1 through 365. An invalid present value emits a configuration error and falls back to seven days, so a bad setting cannot leave failure-report mail retained indefinitely. Before any raw deletion, D1 records a permanent tenant-and-object purge tombstone. The tombstone transaction commits and is visible to every later write before R2 deletion begins. Raw R2 deletion is then first among the destructive steps, while the still-present D1 row keeps the object key available for an idempotent retry. Derived cleanup runs in a later, independently idempotent transaction. Insert triggers reject late report or triage writes for a tombstoned object.

Sensitivity belongs to the whole archived message, not only to the child which identified it. If any decoded attachment is or is hinted to be a DMARC failure report, the shared R2 object and every triage row for that object use the failure-report retention boundary. Successful, malformed, unmonitored and still-unknown failure-sensitive inputs all expire; an `unknown` primary kind does not turn somebody’s mail into permanent archive data. Other valid children in the same message are still processed and stored, but they do not make the shared raw object permanent. After that shared raw object expires, the valid aggregate or TLS derived rows remain deliberately non-rebuildable from raw evidence; this is the mixed-message exception to the normal replay guarantee.

The processor daily scheduled handler drains expiry in bounded pages of at most 16 combined report and triage targets per tenant, keeping the selection plus three binding operations per target below 100 subrequests. It reports exhausted work only after all tenants receive their turn. A row received exactly at the cutoff expires. The authenticated application also exposes tenant-scoped manual purge per failure report and per policy domain. Both scheduled and manual flows commit the purge tombstone and make it visible before deleting R2, so an in-flight or delayed queue delivery cannot recreate purged report or triage rows. They then remove `report`, `dmarc_failure_report`, stored warnings, authenticity evidence and replay state, and triage rows that reference the same object. The narrowly authorized failure-report purge removes append-only override history for that report; override history for every other report type remains immutable. Purge tombstones remain as minimal tenant-and-object deletion guards and contain no message content.

The seven-day default is the narrowest reversible choice that still leaves a short operator window
for triage and reprocessing. It is not evidence that keeping raw mail for seven days is harmless;
it is a bounded operational compromise, made explicit because permanent retention would be the
privacy-unsafe default.

### 12.2 What is persisted, and what is discarded on receipt

```ts
interface FailureReportRecord {
  reportId: number;
  feedbackType: string;                    // RFC 6591; 'auth-failure' in practice
  authFailure: readonly string[];          // repeatable; 'dmarc' per RFC 9991 section 4
  identityAlignment: string | null;        // null on a pre-RFC-9991 generator
  deliveryResult: string | null;
  reportedDomain: string | null;
  sourceIp: string | null;
  arrivalDate: string | null;
  originalEnvelopeId: string | null;
  originalMailFromDomain: string | null;   // DOMAIN ONLY; the local-part is discarded
  originalRcptToDomain: string | null;     // DOMAIN ONLY; the local-part is discarded
  dkimDomain: string | null;
  dkimSelector: string | null;
  dkimIdentityDomain: string | null;       // DOMAIN ONLY
  spfDns: string | null;
  schemaGeneration: string;
}
```

Four things are **discarded before any write**, and a lane may not persist them behind a
configuration flag, a debug mode or a "temporarily, for troubleshooting" comment:

- **The message body, in whole or in part.** Not truncated, not summarised, not hashed. A hash of a
  body is still a correlatable identifier for that exact message and buys this product nothing.
- **The subject.** A subject line is content and frequently the most disclosing single field in a
  message.
- **Every header the parser does not name above.** The persisted set is exactly the fields that
  support authentication and alignment analysis. Anything else is somebody's mail.
- **Every local-part.** `Original-Mail-From`, `Original-Rcpt-To` and the DKIM identity are stored as
  their domain and nothing else. This is the highest-value redaction available and it is nearly
  free: alignment is evaluated against the domain, so the local-part contributes no analytical value
  and identifies a person. A report about mail to one named individual must not become a row naming
  that individual.

**A discarded field is discarded at parse time, not filtered at read time.** A read-side filter is
one forgotten `SELECT *` away from leaking, and it leaves the value sitting in a database that gets
backed up, exported and queried by every surface built later. What is not written cannot leak.

**Parser warnings never quote payload content.** Section 3.3 already requires `ParseWarning.message`
to be a safe human-readable explanation; for this report type that is load-bearing rather than
stylistic. A warning names the field and what was wrong with it, never the value, because warnings
are persisted through section 9.4's evidence route and rendered in the interface.

MSS-0130 owns further redaction and may add to this list. **It may not remove from it.** This is the
floor, not the proposal.

### 12.3 Processor dispatch

The processor invokes the failure parser for `dmarc-failure` and stops emitting `unsupported` for
this type. `unsupported` means no parser exists for the detected format, and after MSS-0164 that
statement is false; continuing to emit it would report a working path as an unimplemented one and
hide real parse failures inside a category nobody investigates.

A parse returning `ok: false` is `malformed` triage, carrying its warnings, with the archive object
retained and reprocessable through section 9.2's route. A parse returning `ok: true` writes the
`report` row and the failure row in one transaction, and its warnings through the `report_warning`
store migration `0011` already applies — there is no second warning store and no failure-specific
warning vocabulary.

**The pre-RFC-9991 compatibility warnings are warnings, never errors.** No deployed generator emits
`Identity-Alignment`, `DKIM-Domain`, `DKIM-Selector`, `DKIM-Identity` or `SPF-DNS`; a report missing
all of them is the normal case today, not a defect, and rejecting it would reject every failure
report in existence. The RFC 6591 required fields stay fatal.

### 12.4 Failure ordering

Archive, then parse, then write the `report` row, then the failure row and its warnings in the same
transaction, then acknowledge the queue message. Identical to every other report type and for the
same reason: an acknowledged message whose rows were never written is a silently lost report.

Section 3.4's hardening applies with no relaxation. A failure report is a MIME message from an
anonymous sender and is exactly as hostile as anything else arriving at a published address.

### 12.5 Compatibility

Migration `0013` adds `dmarc_failure_report`, tenant-scoped with a tenant-inclusive composite
foreign key onto `report`, matching every other child table in section 2.2. Additive: no existing
table or column changes, and a deployment that has never received a failure report has an empty
table. The section 2.2 dedupe key on `report` applies unchanged, so a generator resending the same
report identifier for the same period is deduplicated exactly as an aggregate reporter is.

Reports already sitting in triage as `unsupported` are not migrated. They are reprocessable through
section 9.2 once dispatch works, which re-reads the retained archive object and produces a real row;
rewriting triage rows to claim an outcome no parser produced would fabricate history.

**The named reachable consumer is the authenticated SPA route `/reports`**, whose failure view is
MSS-0132, and the synthetic reporter harness MSS-0173 through MSS-0175 which proves the path end to
end over real mail transport.

## 13. Domain sending intent and recommendations

`monitored_domain.intentionally_non_sending` is a nullable operator assertion. `1` means intentionally non-sending, `0` means intended to send, and `NULL` means intent is unknown. Missing and null are identical at API boundaries; unknown must never be interpreted as sending.

Domain collection and detail responses expose `intentionallyNonSending: boolean | null`. `PATCH /api/v1/domains/{domain}` accepts `intentionallyNonSending: true | false | null` independently of ingest-mode and active-state changes. Preview responses include both current and requested intent.

Domain detail also exposes `recommendation`, with `complete` and a typed recommendation group. A consumer may expose copy or publication actions only when `complete` is true. Incomplete, skipped or unavailable evidence remains explicit and must never be turned into a publishable recommendation. An intentionally non-sending hardening set requires both an explicit `true` assertion and zero observed messages; contradictory observed mail blocks it conservatively.

## 14. Authenticated control-plane coordination

### 14.1 Global authenticated API rate limit

`AUTHENTICATED_API_RATE_LIMITER` is an app-local SQLite Durable Object namespace whose object name is the verified Access identity: `sub` for a human identity or `common_name` for a service identity. Each object admits at most 100 requests in one rolling 60-second window. Every authenticated API request makes one Durable Object RPC before route handling; a missing binding, missing stable identity or failed RPC fails closed and has no location-local fallback.

### 14.2 Reporting-zone DNS publisher capability

`REPORT_AUTH_DNS` is the authenticated app Worker service binding to the
non-HTTP `report_auth_dns` Worker. Binding props fix `tenantId`. The existing
report-authorisation RPC surface remains `reconcile(policyDomain)` and
`processDue()`. Hosted SPF adds the separate closed operations
`reconcileHostedSpf(targetId, desiredRevisionId)` and
`processHostedSpfDue()`.

The service derives every zone, record name, record type, value, TTL and
provider record identifier from durable tenant state and `REPORTING_DOMAIN`.
Callers never supply those values or a credential. Report-authorisation
operations remain restricted to their existing names and values. Hosted-SPF
operations may address only TXT records beneath the fixed
`_spf.<reporting-domain>` suffix. Neither operation can invoke the other or
expand its accepted target shape.

Only `report_auth_dns` binds `DB`, `REPORTING_DOMAIN`,
`REPORT_AUTH_DNS_TOKEN_STORE` and `REPORT_AUTH_ZONE_ID_STORE`. The app binds
`REPORT_AUTH_DNS` but no reporting-zone credential. Ingest, processor and
public bind neither the capability nor those credentials. The public Worker
has no hosted-SPF route; receivers obtain the DNS-only TXT RR from the
authoritative zone. An unavailable RPC fails closed and leaves durable desired
state retryable.

### 14.3 Hosted SPF control plane

Hosted SPF uses one immutable, random opaque target label per tenant-owned
policy domain. Its derived public name has the shape
`<targetId>._spf.<reporting-domain>` and carries no tenant or domain name.
The target label is generated server-side and is never accepted from HTTP
input.

```ts
type HostedSpfStatus =
  | 'pending'
  | 'active'
  | 'failed'
  | 'stale'
  | 'rollback';

interface HostedSpfTarget {
  tenantId: string;
  targetId: string;
  policyDomain: string;
  desiredRevisionId: string | null;
  activeRevisionId: string | null;
  status: HostedSpfStatus;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt: string | null;
  staleAt: string | null;
  failureCode: string | null;
}

interface HostedSpfRevision {
  tenantId: string;
  revisionId: string;
  targetId: string;
  sourceCidrs: readonly string[];
  txtValue: string;
  txtSha256: string;
  ttl: 300;
  parentSpfBefore: string;
  parentSpfAfter: string;
  graphProofSha256: string;
  graphLookupCountBefore: number;
  graphLookupCountAfter: number;
  graphVoidLookupCount: number;
  previousActiveRevisionId: string | null;
  requestedAt: string;
  requestedBy: string;
  activatedAt: string | null;
  authoritativeVerifiedAt: string | null;
  recursiveVerifiedAt: string | null;
  providerVersion: string | null;
  failureCode: string | null;
  failureDetail: string | null;
}

interface HostedSpfAuditRecord {
  auditId: string;
  tenantId: string;
  targetId: string;
  desiredRevisionId: string | null;
  activeRevisionId: string | null;
  previousActiveRevisionId: string | null;
  action:
    | 'request'
    | 'validate'
    | 'publish'
    | 'authoritative-read-back'
    | 'recursive-read-back'
    | 'activate'
    | 'mark-stale'
    | 'freeze'
    | 'rollback';
  outcome: 'accepted' | 'rejected' | 'succeeded' | 'failed';
  actor: string | null;
  occurredAt: string;
  txtSha256: string | null;
  providerVersion: string | null;
  authoritativeObservedAt: string | null;
  recursiveObservedAt: string | null;
  retryCount: number;
  failureCode: string | null;
  detail: string | null;
}

interface HostedSpfProjection {
  targetId: string;
  desiredRevisionId: string | null;
  activeRevisionId: string | null;
  status: HostedSpfStatus;
  pendingAgeSeconds: number | null;
  lastVerifiedAt: string | null;
  activeValueSha256: string | null;
  sourceCount: number;
  packedLength: number;
  lookupCountBefore: number | null;
  lookupCountAfter: number | null;
  voidLookupCount: number | null;
  parentSpfBefore: string | null;
  parentSpfAfter: string | null;
  previousActiveRevisionId: string | null;
  retryCount: number;
  failureCode: string | null;
  failureDetail: string | null;
}
```

`DomainDetail` gains `hostedSpf: HostedSpfProjection | null`. This projection
is available only through the authenticated `app` boundary after in-code JWT
verification and tenant scoping. `null` means no target exists; it never means
a check passed.

Revisions are immutable. A new desired revision retains the previous
known-good active revision and is reconciled asynchronously under a durable,
per-target compare-and-set lease. Duplicate work for the same revision and
hash is idempotent. An expired lease is recoverable from durable state and
cannot let an older revision overwrite a newer desired revision.

The publisher validates the complete desired revision and lookup proof,
re-reads the expected provider value and version, applies one TXT update,
then verifies the exact value and TTL through both the authoritative service
and an independent recursive resolver. `activeRevisionId` changes only after
both read-backs match and the outcome is appended durably. An API success alone
is not activation evidence. Transient failures remain retryable with bounded
backoff; a non-retryable validation, authority or mismatch failure becomes
`failed` without changing the active revision.

The operator states mean exactly:

- `pending`: desired state is durable but both exact read-backs have not
  completed;
- `active`: desired and active revisions match and the required read-backs are
  current and exact;
- `failed`: the desired revision was refused or reached a non-retryable
  reconciliation failure;
- `stale`: a previously active answer cannot honestly be represented as
  current because exact-value verification is overdue, unavailable or
  mismatched; and
- `rollback`: a previous known-good revision is being restored through the
  same serialised publication and read-back path.

Rollback creates a new desired revision containing the previous exact TXT
value and TTL. A failed rollback leaves the prior active pointer unchanged.
It never publishes an empty record or synthesises `v=spf1 -all`.

Every request, refusal, attempt, provider write, read-back, activation,
staleness transition, emergency freeze and rollback appends
`HostedSpfAuditRecord`. Audit events follow `AUDIT_RETENTION_DAYS`, defaulting
to 365 days. Audit expiry never deletes the target, current desired revision,
active revision or previous known-good revision required for operation and
rollback. Credentials and raw opaque targets are excluded from general
telemetry.

The customer-record transformer inserts exactly one hosted include immediately
before one unambiguous final `all` mechanism and preserves that mechanism's
qualifier. It rejects multiple or malformed SPF records, a missing or duplicate
terminal `all`, mechanisms after `all`, every `redirect`, malformed or duplicate
modifiers, unknown macro behaviour, and any rewrite that would drop, reorder or
weaken an existing term. The product renders the exact before and after values;
it never mutates the customer zone.

Activation requires a complete traversal of every reachable SPF evaluation
path. The analyser follows nested includes and redirects, counts every
lookup-causing term on every path, enforces the two-void policy and applicable
per-mechanism address bounds, and rejects cycles, ceilings, timeouts, DNS
errors, malformed dependencies, unknown macro expansion and unbounded fan-out.
Every path that can reach the hosted tail must use at most nine lookup-causing
terms before insertion and at most ten afterward. The exact parent and
dependency RRsets are hashed and re-read before publication; changed or
unavailable inputs invalidate the proof. Incomplete analysis is unsafe, never
a pass.

### 3.6.1 Observed inbound shape and non-assessability (Wave 47)

The admitted message shape, never the tenant setup provider path or authentication header value,
selects the syntax policy: a recognized embedded journal original uses the journal ARC dialect;
a plain dual-delivery original uses the standard ARC dialect. The stored provider path remains
declared setup metadata. Neither dialect verifies an ARC seal or upgrades unverified-channel trust.

An admitted non-outbound message matching neither shape, or lacking an evaluable sender, emits
only the metadata-only Queue variant `InboundNotAssessableMessage`: `kind: "inbound-not-assessable"`,
`tenantId`, `receiptId`, `receivedAt`, and `reason: "no-evaluable-evidence"`. No header, sender,
body, address, archive key or capture crosses that path. The processor records the existing
`inbound_assessability` not-assessable state, without manufacturing an inbound evidence row,
correspondent or qualifying receipt. Older queued quality observations cannot replace a newer
assessment. Outbound copies remain excluded. Existing report and inbound-copy variants retain
their shapes.


## Wave 48 inbound operational seams

Inbound admission reserves against the selected original correspondent domain, never the journal wrapper envelope. The edge derives a tenant-bound, purpose-separated HMAC; no raw identity enters admission telemetry. Missing selected identity fails closed. The single configured daily message capacity derives its byte ceiling at 256 KiB per message-equivalent; the former independently configured byte limit is retired. Ten percent of daily message and byte capacity is reserved for correspondents not yet observed in that UTC day. The independent per-minute ceiling remains. Exhaustion produces explicit structured bound/reason and a consuming pseudonymous key, never a key in an SMTP rejection. SMTP rejection remains deliberate back-pressure, with the consequence that it can bounce to the sender. Header extraction retains all existing raw-byte, header, decompression and nesting ceilings before reservation.

INBOUND_EVIDENCE_RETENTION_DAYS defaults to 30 beside the existing retention configuration. The five-minute processor path expires at most 128 old evidence rows, atomically updates the touched correspondents to remaining evidence counts and first/last times, and removes empty correspondents with their dependent state. It emits actual D1 deletion counts, eligible backlog before/after and oldest eligible timestamps. Migration 0073 adds an oldest-first index. Configured capacity is not a measured deletion rate; production reclaim requires the released scheduled path and eligible rows.

Plain Authentication-Results dimensions contain only headerCount and parsed method/result/provenance tuples. Each plain header is parsed as strict RFC 8601, except that on the Microsoft 365 journal route (authentication evidence policy rfc8617-arc-microsoft-365) a header whose leading authserv-id is the provider's own (mx.microsoft.com, optional version 1) is parsed in the Microsoft 365 receiver dialect; plainAuthenticationResultsDialect in src/ingest/inbound/authentication-results.ts is the single selector. Raw header values remain excluded. Capture structure overflow is reported by three bounded, count-free outcomes: header-name-cardinality-exceeded after collapsing each consecutive non-approved header-name run to one `other-header` sentinel, approved-header-cardinality-exceeded above 32 approved entries, and capture-structure-bytes-exceeded above 4 KiB. The 96-name ceiling applies to the collapsed outer and embedded sequences separately. Every overflow omits the entire structure rather than truncating it; ordinary evidence admission remains independent of capture omission. These outcomes do not establish that any historical live message hit a particular guard.

Coverage selection is intact carried sealed-chain survival, not sender policy strictness. An enforcing sender can survive; outer wrapper ARC does not establish the original header shape. All inbound verdicts remain unverified-channel unless their separate verification boundary is satisfied.


Wave 48 review clarification: a selected header domain is not authenticated identity. Rotating spoofed valid domains can consume the novelty reserve; HMAC prevents disclosure and cross-tenant correlation, not spoofing. Missing or invalid original domain is rejected before enqueue rather than exempted from admission, including senderless no-evaluable evidence. This preserves bounded admission at the cost of recording no ordinary evidence for that input.

Retention compares timestamp instants, not lexical timestamp strings. Migration 0073 supplies oldest-first expression and correspondent-scoped indexes. Correspondent sender HMAC state is refreshed from the newest retained row. Invalid retention configuration emits a generic configuration error and uses the 30-day default. Retention failures remain visible as failed scheduled outcomes after independent reconciliation and replay have run; a nonzero eligible backlog alone is bounded continuation, not an exception.

## Wave 50 inbound presentation and receiving-path state

Correspondent inventory remains keyed by sender domain. Observed verdict mix uses the evaluated DMARC result; passing SPF or DKIM must not mask a failing DMARC result. Conflicting DMARC pass/fail observations are displayed conservatively as fail. Quality/provenance exclusions remain authoritative over scoring. First-contact evidence is present when any retained evidence row records the derived first-contact marker; no marker is inferred from a single-row inventory. ARC-bearing and mailing-list rows retain their inventory volume but are excluded from posture-bearing verdict mix. Their evidence surface shows only ARC-result, seal and list counts with an explicit exclusion treatment.

A missing trusted tenant receiving-route mapping persists unavailable/receiving-route-unavailable, with remediation to configure that trusted route. It does not claim a DNS request failed. Missing or invalid DNS snapshots and other MX observation failures remain unavailable/mx-observation-unavailable. Both states are excluded from scores and rates; no monitored-domain guess or untrusted header creates a receiving identity. This adds a bounded diagnostic reason to the existing state contract and no operator route or storage column.


## Wave 51 approved stored inbound capture activation

Owner decision 2026-09-08 approves GET and POST /api/v1/inbound/capture-window for admin and operator only. POST accepts exactly durationSeconds, an integer from1 through3600. Timing and tenant come from the server. Migration0074 stores an immutable activation ledger with tenant, opening actor and timestamps; one unretired activation per tenant, atomic expired retirement plus insert, no live extension or replacement. Ledger retention follows the existing audit retention setting and a500-row cleanup bound. Generic audit remains best effort; the activation ledger is the authoritative opening record when the generic audit sink fails.

The edge reads the live stored window without a mutable cache; lookup failure disables optional capture only. The existing shape-only queue contract is unchanged. Delayed persistence atomically requires the matching tenant and expiry, an opening no later than capture time, and an unexpired window at database time. Five-minute maintenance expires capture results. Configuration-only activation is retired by the release. This surface opens no production window as part of implementation.

The trusted receiving-route and channel remain one row per tenant. Multiple receiving providers require a separately approved model; no queued header can supply trusted receiving identity.

## Wave 52 extraction observations, disclosure and capture disposition

The extractor preserves every established limit, rejection condition and error identity. A pure synchronous observer reads only already-consumed lines under the existing parser phase and exact MIME boundary. The original thrown object receives a non-enumerable diagnostic with exactly reason, partOrdinal, contentTypeClass, sizeBucket, wrapperClassification, totalPartCount and nestingDepth. Unknown observations are null; early rejection cannot know future total parts. No filename, boundary value, subject, address, message identifier or body value is emitted or stored.

The extraction catch emits a freshly constructed closed diagnostic and rethrows the same error after optional bounded observation. Tenant identity is already resolved at that boundary. INBOUND_EXTRACTION_COUNTER addresses InboundExtractionCounterState by tenant. Durable synchronous reservation precedes each D1 attempt, at most60 attempts per server-clock UTC minute; failure or timeout consumes the reservation without retry or release. The edge waits at most50milliseconds. Saturation has no D1 call or additional reservation mutation. Bootstrap schema creation is separate from the per-minute reservation-write budget.

Migration0077 adds inbound_extraction_rejection_bucket keyed by tenant_id, bucket_start and reason, storing rejection_count only. The six closed reasons are the five established inbound-header/non-message errors and cardinality-budget-exceeded. No shape or message identity is stored in this counter. Its counts are lower bounds: reservation and D1 are deliberately non-atomic and observation can fail. The reader returns extractionLoss with the requested window, whole-contained-minute buckets, partial or unavailable observationState, recordedRejections or null, byReason, and rejectionShare:null. No rows mean unavailable, never zero observed. Inventory, correspondent detail, signals, posture and setup API responses carry that observation; population UI surfaces disclose incomplete coverage and unknown rejection share.

Migration0078 adds count-only inbound_capture_disposition and an exact-cohort index. GET and POST /api/v1/inbound/capture-disposition require admin/operator and accept no body or query. They select the latest expired activation for the authenticated tenant. POST refuses any active window or cohort over4096, then atomically records before/deleted/after counts and deletes only captures within that activation opening/expiry, with identical tenant and expiry. Nonzero after-count rolls back; retry returns the original durable ledger. GET selects the latest expired window before looking for its ledger, so an older disposal cannot mask a newer undisposed activation. The response contains only disposition time and counts. Ledger retention follows the activation parent. Existing capture activation duration and Queue schema remain unchanged.

Migration0079 adds dkim_selector_snapshot_history, a derived newest-twelve snapshot projection per tenant, domain and lowercased selector. Legacy whitespace grouping and observed-at/snapshot-id/answer ordering remain unchanged. Inserts maintain and prune the sidecar; snapshot/domain deletion cascades. Original snapshot history is retained and authoritative. Selector headroom is measured and warned before staging migrations; current snapshot-history reads are structurally bounded per selector, while growth in selector count remains outside the projection.


## Wave 53 receiving identity amendment

Supersedes the Wave51 singleton receiving-route statement under owner decision MSS0378.

Root freeze, Wave53 implementation: migration 0080 uses expand/contract storage so old deployed
SQL stays valid. New `inbound_channel_v2` and `inbound_receiving_route_v2` use PRIMARY KEY
`(tenant_id, channel_id)`; `channel_id` is a stable random lowercase 32-hex string, generated once
when copying each existing trusted token row or creating a new channel. The address token remains
unique. Existing singleton tables are retained unchanged for this compatibility release, not used
as new route fallback. Existing routes are explicitly legacy/unattributed (`channelId: null` in
the API); no route or evidence receives an inferred channel backfill.

Queue field `receivingChannelId: string | null` is additive. New edge producers always emit the
trusted token's ID. Consumers accept omission for one compatibility release and normalize it to
null; malformed non-null IDs reject. Null means no receiving route, even for a singleton. New
evidence persists nullable `receiving_channel_id`; all historical evidence stays NULL. Correspondent
aggregation remains tenant-global and must never be presented as route-specific. Tenant-global
assessability remains conservative: more than one enabled channel or a null message identity means
unavailable, never last-message-wins assessable. Route-specific classification uses only the explicit
tenant/channel route and current active monitored-domain binding.

GET setup returns existing `enabled`, `privacy`, `extractionLoss`, plus `channels` (array of
`{channelId,address,providerPath,receiptVerification}`), `receivingRoutes` (array of
`{channelId,receivingDomain,expectedMailboxDomains,approvedGatewayDomains,updatedAt}`), and
`legacyReceivingRoute` (old route fields plus `channelId:null`, or null). Compatibility `channel`
and `receivingRoute` are retained only for one unambiguous channel/route respectively, otherwise
null. POST retains `{providerPath}` as idempotent singleton enable only when at most one channel
exists; explicit `{providerPath,createAdditional:true}` creates another, and `{providerPath,channelId}`
updates that tenant-owned channel. PATCH requires `{channelId,receivingDomain,expectedMailboxDomains,
approvedGatewayDomains}`; omitted channelId is accepted only for exactly one enabled channel as an
explicit operator write, never as historical attribution. Ambiguous writes return 409. The UI lists
each channel separately, supports explicit addition/selection, and labels legacy setup unattributed.

Rollout ordering: additive migration first, new processor consumer second, new ingest producer third,
app last. Root verifies this order in release automation. No second channel is created during a
mixed deployment. Old queue bodies consumed after upgrade remain null/no-route; old consumers see
only old producer bodies until retired. Retain old storage and queue compatibility for this release;
removal needs a later migration after the queue retry horizon. Receipt verification updates only
the explicitly resolved channel, never every tenant channel. This freeze deliberately makes no
retrospective route coverage claim and does not change retention.



Wave 53 reviewed assessability amendment: the existing tenant snapshot inbound_assessability gains nullable receiving_channel_id in migration 0080, NULL for old state without backfill. Timestamp-guarded upsert saves trusted channel identity atomically. Reads require exactly one enabled v2 channel matching snapshot identity; absent, NULL, or multiple channels means unavailable. Assessable state additionally requires an active current v2 route and assessed_at not earlier than route updated_at. Historical NULL evidence stays excluded from route coverage but is not a permanent veto on newly attributed quality. Null not-assessable Queue identity persists unavailable on normal and DLQ paths. This does not change retention or create per-channel quality storage.


## Wave 53 bounded extraction amendment

Owner decision MSS0376 supersedes the Wave52 non-message rejection boundary. Non-message parts cross into opaque streaming discard after the unchanged64KiB threshold. Request-wide discarded wire-body bytes after each threshold are capped at8MiB, delimiter lines excluded; total non-message traversal also includes up to128times64KiB pre-discard allowance. Existing16KiB line,128part and header budgets remain. Discarded lines and post-threshold read attempts each cap at131072; opaque traversal has enclosing depth1, no nested decode. A1000ms deadline per discarded part bounds pending reads but does not replace deterministic count bounds. Non-awaited handled cancellation cannot delay rejection. Exactly one new closed reason is inbound-discard-bytes-exceeded; six diagnostic fields unchanged. One-shot count-only handoff records migration0082 inbound_extraction_discard_bucket by tenant/minute/reason with count,sum,max and six closed size bins. Success reason extracted is not capacity admission or evidence persistence. The new recorder shares the existing60reservation/60D1attempt tenant-minute limit,50ms edge timeout and fail-open/no-retry contract; a rejection with discard can use two shared slots. No body bytes or additional diagnostic field are retained. Retention of evidence remains30days. Migration0081 repairs selector projection delete/update maintenance and adds authoritative expected/drift views; missing drift proof is unproven, not headroom acceptance.


Wave53 J15 reviewed correction supersedes the wire-unit statement above: legacy16KiB line and64KiB part thresholds use canonical decoded/reencoded UTF8 line bytes plus2per completed body line,including LF and EOF. A non-retaining byte-state counter preserves those exact units. The new8MiB cumulative discard budget and volume metric use canonical-equivalent bytes,not actual wire bytes,conservatively bounding wire traversal. Delimiter lines remain excluded. Successful metric volume is exact in those units; over-cap rejection saturates at8MiB+1. No diagnostic field,retention or pre-existing threshold changed.

## Wave 57 additive initial hosted-policy preparation

MSS-0396 adds authenticated GET and PUT `/api/v1/domains/:domain/mta-sts` for initial policy preparation. Existing preview, publication, DNS and public-serving contracts remain unchanged. PUT requires resolved operator or administrator authority, an active domain owned by the tenant, and an explicit bounded confirmation. The service derives the complete MX set server-side and creates only an initial `testing` policy with `max_age: 86400`; malformed, mixed-malformed, null or unavailable MX cannot produce a partial policy.

Current and matching version history are created atomically only by the winning initial insertion, with active ownership checked in the insertion itself. Existing or concurrently created policies and their timestamps remain unchanged. Existing policy reads precede fresh DNS resolution. Absent storage is distinguished from incomplete, conflicting or invalid storage; the latter fails closed. This path neither publishes DNS nor marks publication complete.

The confirmation explicitly states that saving makes the policy body publicly available wherever the existing hostname is routed. Pending discovery is not a private draft, proof of HTTPS reachability, or proof of current DNS verification. Responses and the console display the stored winning policy, its actual mode and original timestamps. This initial-only path cannot refresh stale MX or overwrite an existing policy.

## MSS-0445 per-channel inbound assessability (owner decision 2026-09-28)

Supersedes the tenant-singleton read rule in the Wave 53 receiving identity and assessability amendments. The owner approved the recommended design on 2026-09-28: tenant score null under partial coverage; historical unattributed rows stay visible with a label; field names below are frozen; the singleton stays for one compatibility release.

Inbound assessability is keyed by `(tenant_id, channel_id)` and is never inferred from the tenant's latest message. The trusted Queue channel is the only channel attribution source. Historical NULL identities and quality fields remain unattributed and excluded; there is no backfill. Each evidence and signal observation persists the quality decision made for that observation. Present-time channel assessability requires an enabled tenant-owned channel, a current active v2 route, and an assessment no older than the route update. A missing or stale channel excludes only that channel. Correspondents remain tenant-global. Tenant inbound rates sum definite eligible pass/fail observations across assessable channels and disclose all excluded counts; unavailable, skipped, forwarded/list, unknown and unattributed observations are never a pass. With any enabled channel unavailable, tenant inbound score is null and coverage is partial; per-channel scores and a labelled eligible-observation rate may still appear. The signal API and UI identify each event's channel and event-time quality, with explicit NULL/unattributed labelling. The old singleton assessability remains only through an additive compatibility window and is never a source for per-channel backfill.

Storage (next free migration number after 0087; additive only; no change to 0080 or 0083 in place):
- New table `inbound_channel_assessability`: `tenant_id`, `channel_id`, `status`, `assessed_at`, `reason`; primary key `(tenant_id, channel_id)`; tenant-inclusive foreign key to `inbound_channel_v2` with cascade. Timestamp-guarded upsert inside that key with a deterministic equal-time rule; a message on channel A never overwrites B. Never seeded from the singleton `inbound_assessability`.
- `inbound_evidence` gains nullable `quality_status`, `quality_reason`. `inbound_signal` gains nullable `receiving_channel_id`, `quality_status`, with tenant/channel ownership guards. Written by the processor from the trusted Queue identity and the exact quality decision for that observation. No backfill; NULL means unattributed and unassessable for scoring.
- The processor dual-writes the singleton for one compatibility release, never writing a NULL identity into the keyed table. The singleton table is dropped only by a later contract migration once readers, rollback paths and the Queue retry horizon are clear.

API (frozen names): GET signals and correspondent responses carry `quality: { status: 'assessable' | 'partial' | 'unavailable', channels: [{ channelId, status, assessedAt, reason, remediation, exclusion }], eligiblePass, eligibleFail, excludedCount, eligibleObservationRate, tenantScore }`. Each signal carries `receivingChannelId: string | null` and `qualityState`. `passRate = eligiblePass / (eligiblePass + eligibleFail)`, null on a zero denominator. `tenantScore` is null whenever `status` is not `assessable`. `CorrespondentPosture.score` (DNS posture) is unrelated and never repurposed. Existing `coverage` and `extractionLoss` disclosures are unchanged.

Release order: migration, then processor (dual-write), then app. No old or new response marks a legacy row assessable. Production changes only through a release.

## Assessment failure codes (2026-12-07)

Additive to sections 10.3 and 10.5. A thrown assessment handler records `deadline-exceeded` when
its work budget expires, `d1-timeout` when a D1 operation rejects with a timeout, or `handler-threw`
for other exceptions. A failed assessment has no score, grade or findings. If writing the history
row itself fails, `RunState.lastErrorCode` remains `history-write-failed`; the structured handler
error retains the original code. No rewrite of historical rows or change to the write targets.

## Interrupted runs (2026-12-23)

Additive to section 10.3. The coordinator stores the subject it is running until that run is settled.
If a restart cuts the run short, the next alarm after the lease expires records `run-interrupted`,
counts it as one of the subject's attempts and queues the subject again, or drops it at the limit. An
assessment that had already saved its result is not repeated.

For `alert-evaluation`, the coordinator also records the active run until settled and bounds both
interrupted and thrown runs to three attempts per wake cycle. Checkpointing pending rule progress
and delivery receipts in Durable Object storage prevents a retry from repeating an evaluation or
delivery that already succeeded before the restart.
