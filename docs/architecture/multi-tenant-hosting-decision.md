---
kind: design
reader: contributor
design_status: approved
---

# Multi-tenant hosting decision

This page records a design. For how it works today, see
[Security boundaries: tenancy](security-boundaries.md#tenancy).

Status: decision record for MSS-0269.
Decision date: 2026-08-26.
Scope: future hosted, multi-customer operation only; this record authorises no implementation.

## Decision

**No-go for multi-customer hosting in this milestone.** Continue with one tenant per deployment,
using the existing `default` tenant as defence in depth. Reopen a hosted offering only when the
entry criteria and proof obligations below are funded as one programme. This is not a claim that
the current tenant columns constitute a customer-isolation product.

The future target is a logically isolated tenant inside an isolation cell. A cell is a separately
configured deployment boundary with its own data bindings and credentials; it can host more than
one tenant only after the logical-isolation proof passes. A customer never selects a tenant from
HTTP input. The authenticated control plane derives the tenant from verified identity membership,
then passes that tenant as a required argument to every operation.

This preserves the current contract: all relational data carries `tenant_id`, composite tenant
foreign keys prevent cross-tenant child references, and R2 retrieval starts from a tenant-scoped D1
row rather than an object key supplied by a client. It does not relax the separate public and
authenticated Worker boundary.

## Required deltas

### Provisioning and lifecycle

Provisioning must be an idempotent, auditable state machine, not a row inserted by an administrator
and treated as complete. It must:

1. create the tenant and an immutable internal identity;
2. create the initial verified administrator membership out of band, before making the tenant usable;
3. allocate the tenant's data, archive, rate-budget, encryption/credential and hosted-record
   ownership inside one declared isolation cell;
4. record a durable provisioning state and retry only idempotent steps;
5. verify every required binding and deny use until verification succeeds; and
6. support suspension, export and deletion/retention outcomes without reassigning an archived object
   or a DNS publication to another tenant.

The current archive key layout is intentionally not a tenant authorization mechanism. Future
provisioning must keep an authoritative tenant-to-object mapping in D1, avoid tenant names in public
object paths, and make every archive read resolve a tenant-owned report row first. A future design
that needs a new binding, table, configuration key or public hostname must amend the domain contract
before code starts; this document does not allocate those identifiers.

### Authentication and roles

Access JWT verification remains in the application Worker and remains necessary even if an outer
Access policy exists. After verification, identity resolution must produce exactly one of:

- no active membership: deny before data access;
- one active tenant membership: select that tenant; or
- multiple memberships: require an explicit, authenticated tenant-switch action bound to a
  server-side membership check, never a free-form request field.

Roles are memberships, not global labels: an identity has a role for a specified tenant. The existing
`admin`, `operator` and `viewer` permissions remain the starting vocabulary, with every mutation
audited with tenant, verified principal, effective role and outcome. Service identities must be
tenant-scoped and must not become an implicit cross-tenant administrator. Bootstrap-open behaviour
is prohibited for a multi-customer cell; provisioning must leave at least one verified tenant
administrator before the tenant is active.

### Isolation and Worker capabilities

Logical isolation requires all of the following, on every code path:

- SQL takes `tenantId`, binds it first, and predicates every read and mutation on it;
- tenant-inclusive unique and foreign keys reject cross-tenant references at schema level;
- queues carry an already-resolved tenant identity but processors revalidate ownership before writes;
- a Durable Object is addressed by tenant only for coordination, while D1 remains the history/query
  store;
- R2 object access is reachable only from an authorized tenant-scoped D1 record;
- caches, analytics dimensions, export streams, audit data, notification delivery and error paths
  cannot join, aggregate or disclose data across tenants; and
- public Workers receive no tenant data binding, app credential or route on a dashboard hostname.

The existing six-connection cap means tenant fan-out must be bounded per request and per scheduled
run. Tenant state is never put in module scope: an isolate is shared across requests.

### Hosted records and public names

Hosted policy and report-authorisation surfaces require an additional ownership proof. Provisioning
must record which tenant owns each opaque target, hostname and certificate lifecycle, verify control
of a customer-facing name before serving it, and enforce the custom-hostname quota as a tenant
allocation. Host routing may resolve only an active, verified binding; an unknown or suspended host
has no tenant fallback and serves no policy.

The current DNS-publisher capability is intentionally fixed to the reporting zone and a tenant at
service-binding configuration time. That is appropriate for platform-owned report-authorisation and
hosted surfaces, but it is not authority to mutate a customer's zone. A future managed customer
record capability needs one separately scoped, revocable authorization per customer zone, an exact
allowlist of record names/types, durable intent, independent read-back and an audit outcome. A
shared broad provider credential is not an acceptable shortcut. If this cannot be achieved with the
required provider, the tenant receives instructions to publish its own record instead.

### Quotas and standing cost model

A hosted tenant must have enforceable limits before it can create an unbounded cost. Metering needs
separate counters for raw archive bytes/objects, D1 detail retention, queue operations, assessments
and DNS subrequests, Durable Object coordination, outbound notifications, exports, and any optional
provider API. Admission happens before the expensive operation; a missing meter or limiter fails
closed rather than admitting unpriced work.

The commercial model must charge or reserve for a tenant's measured usage plus an explicit share of
cell fixed cost. It must never use a cross-tenant averaged allowance to hide one tenant's archive,
assessment or notification overage. Prices are deliberately not recorded here: platform prices and
included allowances change. Before launch, finance must calculate the tariff from then-current
provider pricing and demonstrate that each quota has a measured enforcement point. D1's per-database
capacity is also a cell-capacity limit, not a tenant entitlement.

## Rejected alternatives

| Alternative | Rejected because |
| --- | --- |
| Treat `DEFAULT_TENANT_ID` as a customer selector | It is deployment configuration; accepting tenant input would turn an isolation guard into an existence oracle. |
| Keep one shared administrator list with global roles | It cannot express tenant membership or prevent a service identity from crossing customer boundaries. |
| Authorize R2 reads from object-key prefixes | Keys are structural and potentially guessable; authorization must start with the tenant-scoped D1 record. |
| Rely on code review instead of tenant-inclusive constraints and route tests | A missed predicate is a silent cross-customer disclosure. |
| Use one broad DNS credential to publish into customer zones | It makes one compromised control plane capable of cross-customer DNS mutation. |
| Put public checking or hosted policy routes in the authenticated Worker | It violates the Worker separation boundary and exposes authenticated bindings to anonymous traffic. |
| Promise a fixed hosted price before quota enforcement and capacity evidence | It converts a variable archive/compute workload into uncapped operator liability. |

## Entry criteria and proof obligations

The decision changes from no-go to go only when all of these are true:

1. A written cell topology identifies which bindings, credentials, retention controls and failure
   domains are shared, and which are tenant-exclusive.
2. Applied-schema tests seed at least two tenants and prove every authenticated route, queued write,
   export, archive read, cache path and scheduled job cannot read, write or disclose a foreign row.
   A foreign real identifier and an absent identifier must remain response-equivalent where the
   resource is not authorized.
3. A provisioning test proves retries, suspension, failed verification, deletion/retention and
   bootstrap-admin loss all fail closed and leave a reconcilable audit trail.
4. A capability inventory proves that public Workers lack tenant-data and dashboard credentials, and
   that the application Worker has no anonymous route across its custom, preview and workers.dev
   surfaces.
5. Load tests enforce per-tenant quotas while concurrent tenants share an isolation cell, including
   the six-connection budget and queue retry/idempotency behaviour.
6. Hosted-name tests prove verification, unknown-host denial, suspension, certificate lifecycle,
   quota exhaustion and DNS read-back cannot serve or mutate another tenant's surface.
7. A privacy review documents retention, export, deletion and operator-access boundaries for each
   tenant-data class; raw report and failure-report rules remain at least as strict as today.
8. A cost exercise measures every metered dimension for a representative tenant shape and proves a
   quota stops work before the cost boundary, not after it.
9. An independent security review signs off on tenant switching, membership administration,
   cross-tenant error equivalence, archive retrieval and service-identity scope.

## Sources and current constraints

- The repository's [email security domain contract](https://github.com/trustheader/trustheader/blob/main/.github/tracker/history/doc-0004%20-%20Email-security-domain-contract.md)
  freezes tenant-inclusive storage, archive retrieval, Worker separation and authentication ordering.
- [Security boundaries](security-boundaries.md) describes the current deployment-scoped default
  tenant and the applied route-isolation proof; it is evidence of the starting point, not hosted
  multi-customer authorization.
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and the
  repository's platform findings were checked on 2026-08-26 for the connection and storage-capacity
  constraints. Platform limits and prices must be rechecked at implementation time.
