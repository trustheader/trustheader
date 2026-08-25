# Hosted dynamic SPF serving

## Decision

Hosted SPF is a **tail-only include** in a customer's existing SPF record. The
customer retains its domain and policy; it changes the terminal part of its
record from, for example, `-all` to:

```text
include:<opaque-id>._spf.<reporting-domain> -all
```

The opaque target lives in a product-controlled DNS zone. It has exactly one
TXT RR and contains only `ip4`, `ip6`, and a terminal `-all`, for example:

```text
v=spf1 ip4:192.0.2.0/24 ip6:2001:db8::/32 -all
```

This is dynamic in the useful sense: the product changes that authoritative
record when the approved source set changes. It is not per-query program
execution. A Worker cannot become an authoritative DNS server merely by
serving HTTP, so a public Worker route is not a serving option.

The selected, reversible implementation is a DNS-only TXT record in a
product-controlled authoritative zone, updated through the DNS API by an
isolated non-HTTP control capability. The authoritative provider answers the
DNS query; no application Worker is on the receiver's DNS query path. This is
an include reference, not an NS delegation: the customer delegates no zone
authority and need only publish the one tail include.

This product position is deliberate: dynamic serving plus source pruning is
preferred to static flattening. Static flattening hides a sender's dependency
tree at one instant and becomes stale when that sender changes address space.
Hosted SPF instead keeps a bounded, operator-approved address set current and
forces excess or ambiguous sources to be removed or handled explicitly.

## Protocol and lookup-budget contract

RFC 7208 section 4.6.4 requires receivers to limit the total number of
lookup-causing terms (`include`, `a`, `mx`, `ptr`, `exists`, and `redirect`) to
10 across the entire evaluation; exceeding it is `permerror`. It recommends a
two-void-lookup limit. The hosted target itself therefore contains neither
macros nor lookup-causing terms: it has only normalised `ip4`/`ip6` mechanisms
and `-all`. The customer's one tail `include` is the sole hosted contribution
to the term budget.

Activation is allowed only after a conservative, complete traversal of the
customer's current evaluation graph proves every reachable path has room for
one more lookup-causing term and remains within the void-lookup policy. A
timeout, DNS failure, unknown macro behaviour, malformed record, redirect
that prevents an equivalent tail insertion, pre-existing terminal `all`, or
unbounded/unknown path is an unsafe result, not an activation result.

The onboarding transformer may replace the existing final `all` mechanism
with `include:<target>` followed by the same final `all` qualifier. It must
not place the include after `all`, rewrite a `redirect`, weaken an existing
qualifier, or silently drop a mechanism or modifier. The operator sees the
exact before and after strings and confirms the change. A subsequent customer
DNS edit can still make its own record over-budget; the product cannot prevent
that. It continuously rechecks and reports it, but never represents the
customer-controlled remainder as guaranteed.

The generated target must have one syntactically valid SPF TXT RR only. TXT
character strings are split at the DNS 255-octet character-string boundary
and concatenated with no inserted space, as RFC 7208 section 3.3 requires.
The generator rejects a desired source set that cannot fit the service's
conservative single-RR response-size cap; it does not publish several SPF
records, add a nested include, or silently omit an address range. The cap and
packing tests are an implementation decision to establish before launch, not
a reason to publish an overlong record today.

## Serving, tenancy, and control plane

Each tenant receives a random, immutable opaque label below the fixed
`_spf.<reporting-domain>` suffix. The label is generated server-side, maps to
one tenant-owned source-set row, and is never accepted from an HTTP request.
The DNS record carries no tenant name, source name, or other customer data.
DNS answers are necessarily public, so approved CIDR ranges are treated as
published policy data.

`app` may request a state change only after its normal in-code authentication,
tenant scoping, validation, and confirmation flow. It calls a dedicated
non-HTTP `hosted_spf_dns` service capability; this is separate from the
existing report-authorisation capability so credentials and RPC scope do not
silently expand. The service derives the target name, type, and record ID from
durable tenant state. It accepts neither caller-chosen zones, names, TXT
content, record IDs, nor credentials.

The capability has least privilege to the one product zone and may mutate only
the expected TXT RR beneath the fixed suffix. It validates public, canonical
CIDRs; rejects special-use, malformed, duplicate, or excessive input; emits a
deterministically ordered record; and performs one-record idempotent updates.
It must use a durable desired revision, an active revision, record hash, and
the provider's modification metadata so a hand edit or concurrent update is
detected rather than overwritten blindly. DNS API credentials and the zone
identifier remain solely in the non-HTTP capability, never the app or public
Worker.

The mutation sequence is:

1. Validate and pack the complete desired source set, then calculate its
   hosted lookup cost and candidate TXT value before any durable or DNS write.
2. Store the desired revision, immutable audit snapshot, and previous
   known-good active revision in a durable transaction.
3. Reconcile asynchronously, serialised per target: re-read the expected
   record/version, apply the single RR update, and verify the authoritative
   answer and an independent recursive answer.
4. Mark the revision active only after the exact expected value is observed.
   A failed attempt remains pending and retryable; an API success alone is not
   evidence of serving.

The authenticated request reports `pending` rather than claiming an immediate
mail-path change. The service keeps an append-only audit history of actor,
desired and active revision identifiers, hashes, timestamps, outcome, and
rollback ancestry; it does not need to log raw tenant DNS labels in general
telemetry.

## TTL, propagation, update, and rollback

The initial TTL is 300 seconds. TXT records are DNS-only; the authoritative
provider does not proxy them. Five minutes limits normal recursive-cache
staleness while avoiding a per-message application dependency. TTL is a cache
instruction, not a propagation guarantee: resolvers can retain an older
answer until expiry and hostile/nonconforming caches may retain it longer.

For an addition, the old known-good record remains authoritative until the
new complete record has passed validation and is observed. New source traffic
may fail the customer's retained terminal policy during that interval; the
product never solves this by publishing a partial or malformed record. For a
removal, cached old authorisation can persist for up to the TTL in conforming
resolvers, so revocation is explicitly eventual. The UI states the effective
window before confirmation.

Rollback restores the previous exact known-good RR (content and TTL) through
the same serialised path and requires authoritative plus recursive read-back.
There is no assumed provider-side DNS rollback: the application snapshot is
the rollback source. A failed rollback leaves the last confirmed active
revision unchanged and alerts; it does not replace it with an empty or
deny-all record.

Exit is staged: generate a portable replacement record from the active
snapshot, require the customer to publish and verify that replacement, retain
the hosted target unchanged for a 30-day grace period with edits disabled,
then permit explicit cleanup. No automatic deletion or conversion to
`v=spf1 -all` is allowed, because a forgotten include would turn an account
closure into mail rejection.

## Failure and abuse posture

| Condition | Mail-path effect | Required behaviour |
| --- | --- | --- |
| DNS API or control capability unavailable | Existing active RR continues; a newly added or removed source remains pending | Retry from durable state, expose pending age, and alert on failed freshness; do not report the desired revision as active. |
| Authoritative DNS or recursive resolution failure | Receivers can return SPF `temperror`, which can defer or otherwise degrade delivery | Keep the record at the authoritative provider, not in a Worker; never synthesize `-all` or delete a record as a fallback. |
| Stale recursive cache | Additions can remain unauthorised and removals temporarily remain authorised | State the 300-second normal bound and verify after TTL; no stronger revocation promise. |
| Missing, malformed, duplicate, or unexpected RR | The include can produce `permerror` or unsafe authorisation | Alert immediately, freeze automatic writes pending investigation, and retain the last durable good snapshot for explicit restore. |
| Invalid or oversized desired source set | No change to active mail policy | Reject the update before publication with an actionable pruning/aggregation result; never truncate. |
| Customer changes its parent SPF record | The customer can remove coverage or exceed the receiver budget | Detect on the next assessment/recheck, mark hosted status degraded, and present the exact repair; do not mutate the customer zone. |
| Abusive control request | Could otherwise publish arbitrary DNS policy or consume DNS/API capacity | Authenticate and tenant-scope before any lookup or mutation; rate-limit changes; bind the service to exact suffix and type; reject caller-selected DNS targets. |

This is fail-safe in the direction that avoids a product-control outage
creating an active mail-rejection event. It cannot make DNS or SPF evaluation
failure harmless, so the operator is told plainly where SPF can defer or fail.

## Observability and operations

The service records and alerts on the desired-versus-active revision, active
record hash, last successful authoritative and recursive verification, pending
age, retry count, provider modification mismatch, source-set size, packed
length, and budget outcome. Health checks assert that the expected DNS answer
is fresh and exact; a reachable DNS endpoint is not sufficient evidence.

The public DNS surface has no dashboard route, authentication route, service
binding, or customer-configurable response code. The authenticated `app`
Worker remains separate and verifies JWTs in code. The new DNS control service
has no HTTP surface. This preserves the repository's hard public/authenticated
Worker boundary.

## Platform and standards evidence

- [RFC 7208](https://www.rfc-editor.org/rfc/rfc7208.txt), sections 3.3 and
  4.6.4: TXT character-string concatenation and the ten lookup-causing-term
  limit (with the recommended two-void-lookup limit).
- [Authoritative DNS provider documentation](https://developers.cloudflare.com/fundamentals/concepts/how-cloudflare-works/): a full DNS zone is answered authoritatively and its records are managed through the dashboard or API.
- [DNS record API reference](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/): TXT records are created and updated as zone DNS records; the service therefore needs a product-zone API capability rather than a Worker HTTP handler.
- [Proxy status documentation](https://developers.cloudflare.com/dns/proxy-status/): TXT records are DNS-only, which is required for SPF answers.

## External decisions and follow-on work

Implementation is intentionally parked behind these external choices:

1. Approve the product-controlled authoritative SPF zone, its DNSSEC and
   availability posture, and a narrowly scoped API credential/secret-rotation
   authority. No customer zone, DNS mutation, or credential is authorised by
   this design.
2. Freeze the control-plane data model, isolated service binding, update
   serialisation, audit retention, and operator status surface in the domain
   contract.
3. Implement and test conservative tail insertion, graph-wide budget proof,
   CIDR packing, read-back, retries, rollback, and staged portability before
   offering activation.

Those items are tracked as follow-on tasks created from this spike. Until the
first is decided, hosted SPF remains a designed capability rather than a
deployed DNS-serving surface.
