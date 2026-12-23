---
kind: design
reader: contributor
design_status: built
---

# Hosted dynamic SPF serving

This page records a design. For how it works today, see
[Hosted SPF](../operators/hosted-spf.md).

Status: implemented in the control plane, reporting-zone publisher (`report_auth_dns`), D1 storage
and authenticated domain UI. Live DNS publication remains gated on each deployment configuring its
own reporting-zone credentials (`REPORT_AUTH_DNS_TOKEN` and `REPORT_AUTH_ZONE_ID`).

## Frozen product shape

Hosted SPF is a **tail-only include** in a customer's existing SPF record. The
customer retains its domain and terminal policy. A transformation has this
public-safe shape:

```text
v=spf1 <existing terms> <final-all>
v=spf1 <existing terms> include:<opaque-id>._spf.<reporting-domain> <final-all>
```

`<final-all>` is the customer's existing `all` mechanism, including its
existing qualifier. The product never weakens, replaces or moves it. The
opaque target has exactly one DNS-only TXT RR containing only canonical `ip4`
and `ip6` mechanisms followed by `-all`, for example:

```text
v=spf1 ip4:192.0.2.0/24 ip6:2001:db8::/32 -all
```

The authoritative provider answers the query. Hosted SPF is not per-query
program execution, an HTTP route or a customer-zone delegation. The product
changes a bounded, operator-approved authoritative source set while preserving
the customer's visible policy and dependency tree.

## Position on flattening and pruning

Hosted SPF dynamically maintains the approved-source CIDRs at its hosted
target as those sources change. It does not statically flatten, remove or
rewrite the customer's existing SPF terms, so it cannot disguise stale sender
sprawl as a shorter customer record.

The separate SPF activity surface provides an evidence-led reduced-record
preview for customer review. That preview never publishes or automatically
removes customer terms; an operator and the sender owner decide whether any
proposed customer-zone change is appropriate.

## Authority decision

Hosted targets live inside the existing reporting-domain authoritative zone at
the fixed suffix:

```text
<opaque-id>._spf.<reporting-domain>
```

They inherit that zone's existing DNSSEC posture. The decision makes no new
claim about DNSSEC state and authorises no DNS or credential mutation. The
repository and product owner is the accountable operations and incident role.
The durable authority, rotation, emergency-disable and availability decision
is recorded in
[hosted-spf-zone-authority.md](../architecture/hosted-spf-zone-authority.md).

Each target label is random, immutable, generated server-side and owned by one
tenant. It appears in public DNS but contains no tenant name, policy domain,
source name or other customer identifier. Approved CIDR ranges are necessarily
public policy data once activated.

## Conservative tail transformation

The transformer parses one syntactically valid SPF TXT record and returns an
exact before string, exact proposed after string and a typed refusal. It never
repairs or guesses.

Transformation is permitted only when all of these are true:

- exactly one SPF record exists at the customer name;
- the record has exactly one `all` mechanism, that mechanism is the final
  mechanism, and no `redirect` modifier is present;
- the final `all` qualifier is syntactically valid and is preserved exactly;
- every term and modifier is well formed, with no ambiguous terminal,
  trailing mechanism after `all`, duplicate modifier or unparsed tail; and
- inserting the one hosted include immediately before `all` passes the complete
  evaluation-graph proof below.

The transformation preserves every existing byte except the single inserted,
space-delimited include. It rejects malformed records, multiple SPF records,
missing or multiple terminal `all` mechanisms, any redirect, macro behaviour
the analyser cannot bound, or any rewrite that would drop, reorder or weaken a
term. A generated proposal is advisory: the product does not publish the
customer-zone record.

## Complete evaluation-graph lookup proof

RFC 7208 section 4.6.4 limits lookup-causing terms (`include`, `a`, `mx`,
`ptr`, `exists`, and `redirect`) to ten over an SPF evaluation. The hosted
include contributes exactly one such term. Its target contributes none because
it contains only `ip4`, `ip6` and `-all`.

Before creating a desired revision, the analyser performs a conservative,
complete traversal from the customer's current record:

1. Parse the complete parent record and every reachable `include` or `redirect`
   target. Follow every continuation path that can reach the inserted tail,
   including non-matching returns from nested includes.
2. Count every lookup-causing term on every reachable evaluation path. Resolve
   and bound the additional address work of `a`, `mx` and `ptr`, and count void
   results against the service's two-void policy. A repeated node is not
   deduplicated when evaluation can reach it twice.
3. Reject cycles, recursion or graph-size ceiling breaches, multiple or
   malformed SPF records, DNS errors, timeouts, unknown macro expansion,
   unbounded address fan-out, or any result whose path or lookup cost is not
   fully known.
4. Require every path that can reach the new tail to use at most nine
   lookup-causing terms before insertion and at most ten afterward. Require all
   per-mechanism and void-lookup bounds to remain safe as well.
5. Hash the exact parent and dependency RRsets used by the proof. Re-read them
   immediately before publication; any changed or unavailable input invalidates
   the proof and leaves the desired revision pending or failed rather than
   publishing against stale evidence.

The proof records the worst path, lookup count before and after insertion, void
count, graph-input hash, checked time and a typed rejection reason. An
incomplete traversal is unsafe, never a pass. Scheduled reassessment repeats
the proof because a later customer or dependency edit can invalidate the
budget; the product reports that condition and never claims control over the
customer-managed remainder.

## Target and revision data model

The durable model is tenant-owned and opaque at its DNS boundary:

```ts
type HostedSpfStatus = 'pending' | 'active' | 'failed' | 'stale' | 'rollback';

interface HostedSpfTarget {
  tenantId: string;
  targetId: string;                 // random immutable opaque label
  policyDomain: string;             // tenant-scoped owner, never encoded in targetId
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
  sourceCidrs: readonly string[];   // canonical, sorted, complete
  txtValue: string;                 // deterministic packed RR value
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
```

The target name is derived from `targetId` and `REPORTING_DOMAIN`; it is not
stored or accepted as caller input. Revisions are immutable. A new desired
revision points to the previous known-good active revision and never overwrites
it. `activeRevisionId` changes only after exact authoritative and independent
recursive read-back. The source CIDRs, TXT value, parent proposal and graph
proof are the immutable rollback and audit evidence; general telemetry uses
hashes and does not emit the raw opaque label.

The single-RR generator rejects special-use, malformed, duplicate or excessive
CIDRs, sorts canonical public networks deterministically, and never truncates.
One TXT RR may contain multiple character strings split at the 255-octet DNS
character-string boundary and concatenated without inserted spaces. A desired
set that exceeds the conservative response-size cap is refused; the generator
does not publish multiple SPF records or add another include.

## Publisher capability and serialisation

Hosted SPF reuses the existing non-HTTP reporting-zone publisher seam. The
authenticated `app` Worker calls a separate typed hosted-SPF RPC on the
existing `REPORT_AUTH_DNS` service binding only after in-code authentication,
tenant scoping, validation and explicit confirmation. The RPC receives a
tenant-fixed target and desired revision identifier. It accepts no zone,
record name, record identifier, TXT value, TTL or credential.

Only the zone-publisher Worker holds the existing reporting-zone identifier and
zone-scoped DNS read/edit credential. It derives the exact TXT name and content
from durable tenant state and rejects any target outside
`_spf.<reporting-domain>` or any record type other than TXT. The hosted-SPF RPC
and report-authorisation RPC are distinct closed operations even though they
share the same Worker, binding, reporting-zone credential boundary and
deployment seam. No public, ingest, processor or application Worker receives
the credential.

Reconciliation is asynchronous, durable and serialised per target. A durable
compare-and-set lease permits one revision attempt at a time. Duplicate
delivery for the same revision and hash is idempotent; a newer desired revision
waits behind the current attempt and is re-read before its first write. An
expired lease is recoverable from durable state and cannot make an older
revision overwrite a newer desired revision.

The fixed sequence is:

1. Validate the complete desired revision and graph proof before any DNS write.
2. Re-read the expected provider record and version. An unexpected value,
   duplicate RR or provider-version mismatch freezes automatic writes.
3. Apply exactly one idempotent TXT update beneath the fixed suffix.
4. Read back the exact value and TTL from the authoritative service, then from
   an independent recursive resolver after propagation. An API success alone
   is not activation evidence.
5. In one durable transaction, append the outcome and move
   `activeRevisionId` only when both read-backs match. Release the lease after
   the durable outcome exists.

Transient failures retry from the durable desired revision with bounded
backoff and expose pending age and retry count. A non-retryable validation,
authority or mismatch failure becomes `failed`; it does not change the active
revision. A request reports `pending`, never immediate activation.

## Status and authenticated operator surface

The authenticated domain detail projects the hosted-SPF target and current
revision state. The public Worker and public DNS answer expose no status,
tenant lookup or mutation route.

| Status | Meaning |
| --- | --- |
| `pending` | A desired revision is durable but exact authoritative and recursive read-back has not completed. The last confirmed active revision, if any, remains authoritative. |
| `active` | Desired and active revisions match and the latest required read-backs observed the exact TXT value and TTL. |
| `failed` | The desired revision was refused or reconciliation reached a non-retryable failure. The last confirmed active revision remains unchanged and the typed failure is shown. |
| `stale` | A previously active answer can no longer be represented as current because scheduled exact-value verification is overdue, unavailable or mismatched. The UI shows the last confirmed value and time; stale is never active or pass. |
| `rollback` | Restoration of a previous known-good revision is serialised and awaiting both read-backs. Success makes that revision active; failure keeps the prior active pointer and surfaces a failed rollback. |

The projection includes the opaque target, desired and active revision IDs,
status, pending age, last verified time, authoritative and recursive read-back
outcomes, active value hash, source-set size, packed length, lookup-proof
summary, retry count, failure detail, rollback ancestry and the exact customer
before/after strings. DNS answers are public, but this operational status is
available only through the authenticated `app` boundary with normal tenant
scope and in-code JWT verification.

## Audit and retention

Every request, attempt, refusal, provider write, read-back, activation,
staleness transition, emergency freeze and rollback appends an audit record:

```ts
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
```

The audit log is append-only and retained under `AUDIT_RETENTION_DAYS`, which
defaults to 365 days. Retention of audit events never deletes the target,
desired revision, active revision or previous known-good revision needed for
current operation and rollback. Audit and application logs never contain the
credential and general telemetry must not contain raw opaque target labels.

## TTL, rollback and exit

The initial TTL is 300 seconds. TTL is a cache instruction, not a propagation
or revocation guarantee. During an addition, the old record remains active
until the complete new value is confirmed; during a removal, conforming caches
may retain the old authorisation for the TTL and other caches may retain it
longer. The confirmation surface states that effective window.

Rollback creates a new desired revision whose immutable content and TTL equal
a previous known-good revision. It uses the same lease, provider-version check,
idempotent update, and authoritative plus recursive read-back. A failed
rollback does not set an empty record, publish `v=spf1 -all`, or rewrite the
active pointer.

Exit is staged: render a portable replacement from the active snapshot,
require the customer to publish and verify it, retain the hosted target
unchanged for a 30-day grace period with edits disabled, then permit explicit
cleanup. No automatic target deletion is allowed while a customer include may
still refer to it.

## Availability and abuse posture

| Condition | Required behaviour |
| --- | --- |
| Publisher unavailable | Keep the active RR and retry durable desired state; expose pending age and never claim activation. |
| Authoritative or recursive lookup unavailable | Keep the last confirmed active pointer, mark verification stale when current evidence is unavailable, and alert. |
| Missing, malformed, duplicate or unexpected RR | Freeze automatic writes, alert, preserve the last known-good snapshot and require incident-owner action. |
| Invalid or oversized desired set | Refuse before DNS publication with a typed pruning or aggregation result; never truncate. |
| Parent SPF or dependency graph changed | Invalidate the proof, block activation or mark the current projection stale, and render exact repair guidance; never mutate the customer zone. |
| Abusive request | Authenticate and tenant-scope before product reads; rate-limit changes; reject caller-selected DNS authority or content. |

Before the first mail-path rollout, live evidence must show the reporting
zone's established DNSSEC posture is healthy, exact authoritative and recursive
read-back after a TTL, active freshness and mismatch monitoring, working
emergency disable and exact-value rollback, and an accountable incident owner.
The repository contract proves none of those live conditions by itself.

## `MSS-0264.03` implementation and credential park

`MSS-0264.03` is the only implementation and live-proof task. In order, it must:

1. add tenant-scoped target, immutable revision, per-target lease and append-only
   audit storage with migration and applied-schema tests;
2. implement the conservative tail transformer with malformed, redirect,
   ambiguous-terminal and preservation tests;
3. implement complete graph traversal, lookup/void budgets, input hashing and
   changed-input invalidation with cycle, timeout, malformed dependency,
   unbounded fan-out and over-budget tests;
4. implement deterministic CIDR validation, packing, response-size rejection and
   TXT character-string splitting;
5. extend the existing non-HTTP reporting-zone publisher with the tenant-fixed,
   fixed-suffix hosted-SPF RPC, durable serialisation and idempotent retry;
6. implement authoritative plus independent-recursive read-back, stale-state
   monitoring, emergency freeze and exact-value rollback;
7. add the authenticated status and confirmation surface while keeping the
   public Worker and customer-zone mutation out of scope;
8. prove tenant isolation, caller-input rejection, credential absence outside
   the publisher, audit retention, retries, drift freeze, rollback and staged
   exit in focused and adversarial tests; and
9. only after separate owner authority, provision or reuse the reporting-zone
   credential, run the authority/DNSSEC/monitoring gates on a controlled target,
   and record live proof without committing an identifier or secret.

The live credential is deliberately parked. No credential is created, rotated,
located, printed, stored or exercised by this contract task. The unpark
condition is a separate owner authorisation for `MSS-0264.03` that confirms the
reporting-zone read/edit boundary, the fixed hosted-SPF suffix, the secret
delivery path, the controlled proof target and the accountable incident owner.

## Evidence

- [RFC 7208](https://www.rfc-editor.org/rfc/rfc7208.txt), sections 3.3 and
  4.6.4, defines TXT character-string concatenation and the lookup-causing-term
  limit used by this contract.
- The repository's existing report-authorisation DNS capability is the frozen
  non-HTTP reporting-zone publisher seam reused here.
- The owner decision records the existing reporting-zone authority, inherited
  DNSSEC posture and operational accountability.

These sources establish the design and contract layer. The control-plane code, storage, RPC seam
and authenticated UI are implemented against this contract; live DNS answers, DNSSEC state,
monitoring and rollback still depend on each operator's configured reporting zone and credentials.
