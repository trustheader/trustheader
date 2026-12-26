---
kind: design
reader: contributor
design_status: approved
---

# Provider API inbound-evidence decision

This page records a design. For how it works today, see
[Inbound mail analysis](../operators/inbound-analysis.md).

Status: decision record for MSS-0307 (evaluate opt-in provider API inbound-evidence routes).
Decision date: 2026-08-26.
Scope: fallback evidence routes for a tenant that has authorized access. SMTP-copy ingest remains the
preferred non-OAuth route and is not ranked here.

## Disabled Graph Inbox connector

Pilot decision, 2026-12-26: prepare for one approved mailbox's Inbox. The processor's existing
delta reader remains disabled by default. This decision does not authorise live access, a new grant
or a deployment. Keep the flag unset and the bindings absent until the owner separately approves
the pilot and verifies both the provider's mailbox restriction and the in-scope delta request.

Local checks use synthetic responses to verify that the reader does not follow a continuation into
another mailbox or save a page containing a message body. Those checks do not prove the provider
restriction. The owner must verify that the same app can read the approved Inbox and that the
provider denies the same request for a separately authorised, out-of-scope synthetic mailbox.

The five-minute poll requires `GRAPH_INBOUND_ENABLED` set to `true` and two private
Secrets Store bindings. `GRAPH_INBOUND_TOKEN_STORE` supplies a current app-only
Graph token with only `Mail.ReadBasic.All`. An external issuer must refresh it.
`GRAPH_INBOUND_CONFIG_STORE` supplies a JSON object with these fields.

- `tenant` matches the processor default tenant. `channel` identifies an enabled
  Microsoft 365 receiving channel owned by that tenant.
- `directory`, `application` and `mailbox` are the approved object IDs.
  `verifiedMailbox` must match `mailbox` and `negativeFenceVerified` must be true.
  These fields record the operator's checks. They cannot enforce provider policy.
- `generation` is a positive integer for the consent scope. `key` is a private
  random 32-byte key encoded as base64. Changing it makes prior cursors unreadable
  and changes item identities. Disable polling before changing scope or keys.

Each poll reads at most one page of ten Inbox items within a 30-day window.
Continuation links must stay in the approved mailbox. When Graph returns a folder ID,
the poller checks it against that mailbox’s Inbox before saving the link. A rejected page
leaves the checkpoint unchanged. Receipt history uses the direct-copy format and
unverified verdicts. The inbound quality view counts these receipts as excluded observations,
not authentication passes or failures. Repeated items count once per scope while retained. Moves and
deletions do not erase historical receipts. Normal inbound evidence retention applies.
Other folders and overlap with SMTP copies limit coverage.

If you see `reset-required`, Graph has invalidated the checkpoint. Polling pauses for
that scope. Disable polling and verify the mailbox approval before starting a new
30-day window. Increase `generation` and re-enable polling only after approval.
A reset cannot recover mail outside that window.

## Decision

Provider API evidence is **opt-in, tenant-scoped and minimal**. It is not a way to retrieve message
content, create a cross-tenant address book or make a provider's delivery state look like an
independent authentication verdict. Each route has a separate go/no-go below; none may be enabled by
default or share a grant, project, service identity or retained raw response between tenants.

The rank is by fit for a concrete tenant shape: a managed organization that wants inbound
correspondent/backfill evidence while retaining ownership of its own provider account and data
export. It is not a comparison of products.

| Rank | Route | Tenant shape and evidence | Standing cost/privacy boundary | Decision |
| ---: | --- | --- | --- | --- |
| 1 | Google Workspace Gmail-log export to BigQuery | A tenant on a supported Workspace edition with a customer-owned export and BigQuery project. The published Gmail-log schema includes SPF, DKIM and DMARC pass fields. | Supported edition, BigQuery storage/query cost, administrator setup and a read-only cross-project/service identity. Scheduled pull only; retain normalized fields, not raw log rows, subjects or addresses. | **Conditional go.** Build only for an eligible tenant after export ownership, least privilege, retention and query-cost cap are proven. |
| 2 | Microsoft Graph Exchange message trace | A tenant that needs a bounded, tenant-wide correspondent inventory or delivery backfill and accepts application administrator consent. Trace queries permit at most 10 days per request and only 90 days of history. | `ExchangeMessageTrace.Read.All` administrator consent, polling/throttling handling, and traces containing sender, recipient and subject data. Extract only the allowed normalized evidence, then discard the raw response and subject/local parts. | **Conditional go, inventory only.** The published trace resource exposes delivery/status fields, not SPF, DKIM or DMARC results; it must never populate authentication findings. |
| 3 | Microsoft Graph per-mailbox message delta | A tenant that deliberately authorizes selected-mailbox evidence and bounded initial sync plus delta state. | Application `Mail.ReadBasic.All` only, explicit mailbox fence, throttling and sensitive delta-state lifecycle. Never store bodies, subjects, raw headers or address local parts. | **One-mailbox Inbox pilot prepared; reader remains disabled.** The names-only list result below does not prove delta, header-value authenticity, negative mailbox scoping or coverage. Live verification and enablement require separate owner approval; no broader scope. |
| 4 | Gmail per-mailbox metadata | A tenant that explicitly accepts a restricted Gmail grant and the associated verification/security-review obligations. `gmail.metadata` is documented as header/label access without body access. | Restricted-scope OAuth verification and a possible security assessment when restricted data is transmitted or stored on servers; per-mailbox privacy exposure and ongoing consent/revocation operations. | **No-go while another route is available; conditional only after empirical question 2 and a current compliance/cost review.** |
| — | EWS | No new route. | The task's retirement constraint makes new dependence a migration risk with no compensating evidence advantage. | **No-go.** |

## Route requirements

All pursued routes must satisfy these common conditions before any provider call:

1. The tenant administrator explicitly enables the route and can revoke it. The grant, project,
   service identity, refresh material, watermark and retry state are scoped to that tenant.
2. The pull is scheduled and bounded. It has a tenant request budget, pagination cap, retry/backoff
   policy and a durable watermark; it does not hold a connection open or perform unbounded fan-out.
3. The parser allowlists only fields needed for the stated evidence. It discards bodies, attachments,
   subjects, raw provider responses and address local parts before any write. Authentication-related
   values are stored with provider provenance and never silently converted into the product's own
   observed mail evidence.
4. Every write is tenant-scoped, deduplicated and auditable. A revoked, unavailable or throttled
   route yields `unavailable`/`skipped`, never pass or zero activity.
5. Quotas cover provider calls, pages, normalized records and retained evidence per tenant. A missing
   credential, missing consent, unknown edition or exceeded cost budget fails closed.
6. The product documents the provider as the evaluator and the selected route's retention and
   deletion behavior. An export or account removal must revoke access and enter a bounded deletion
   workflow.

### Google Workspace log export to BigQuery

This is the only route currently eligible to contribute provider-reported SPF/DKIM/DMARC outcomes,
because the published Gmail-log BigQuery schema exposes those fields. The tenant, not this product,
creates and owns the export configuration and BigQuery project. The integration reads a tenant-owned
view or narrowly scoped dataset on a scheduled cadence, filters partitioned data to bound query
cost, and normalizes only the required evidence. It must tolerate schema additions and absence of a
field as `unavailable`.

The route is not available merely because a tenant uses Workspace: Google documents a finite list of
supported editions. The onboarding check must record the eligible/not-eligible result without
recording a project identifier. No provider credential or raw log event belongs in source control,
fixtures or tracker material.

### Microsoft Graph message trace

Message trace is suitable for correspondent inventory and delivery-state backfill, not authentication
assessment. Its documented resource fields include addresses, subject, time and delivery status, so
the raw response is sensitive even when the normalized output is small. The adapter performs
in-memory field reduction before persistence and never presents `delivered` as SPF, DKIM or DMARC
success. Ten-day request windows, a 90-day history boundary and paging make scheduled, bounded pulls
mandatory.

### Per-mailbox Graph delta and Gmail metadata

Both mailbox routes are fallback candidates only. The handler must use provider-side field selection,
then apply the stricter local allowlist before a record enters tenant storage. Delta state and OAuth
material are sensitive tenant configuration, not shared reference data. No webhook is required to
decide the route: scheduled polling is cheaper, restartable and auditable.

## Open empirical questions — do not infer either answer

1. **Microsoft Graph basic-read headers.** Does the explicitly authorized mailbox return the
   required authentication header names using app-only `Mail.ReadBasic.All` and
   `$select=internetMessageHeaders`? The bounded capability experiment below tests list-messages,
   not delta synchronization. Capture only the sanitized request shape, header-name counts,
   body/bodyPreview presence, stage and HTTP status; never provider request identifiers, message
   identifiers or raw responses. No other mailbox is authorized by this experiment.
   If headers are absent, denied or body-bearing, this route remains no-go. A list-messages success
   alone does not prove delta behavior or approve a connector. **List-header experiment answered
   positively on 2026-10-12**; delta selection, value interpretation and the negative mailbox fence
   remain untested. See the bounded result and proposed OWNER design below.
2. **Gmail metadata-scope header behavior.** In a disposable, authorized Workspace tenant, does
   `users.messages.get` with `format=METADATA`, a named `metadataHeaders` allowlist and
   `gmail.metadata` return the required authentication-related headers without a message body? Record
   only the redacted response shape, granted scope and status. If the answer requires a broader
   scope, returns bodies, or cannot meet the compliance boundary, this route remains no-go.

These are empirical because published documentation establishes selection and scope categories but
does not answer the exact least-privilege behavior needed by this product. Question 1 now has a
bounded list-message result from one separately authorized operation; question 2 remains unanswered.
There is no inferred delta or connector result.

## Bounded Graph header gate — observed result, 2026-10-12

MSS-0452 (read-only Microsoft Graph header capability gate) supplies
`scripts/verify/graph-header-gate.mjs`, invoked with `node scripts/verify/graph-header-gate.mjs`
and no arguments. The implementation lane used mocks only; a separate operations lane subsequently
ran **one granted invocation** on landed main source
`f577ef2929102931ffa90554b333993ba95fb026`. It returned headers present, HTTP 200 and no body fields.
**This passes the bounded list-header capability gate and permits an OWNER design decision only;
it neither approves nor implements a connector.** The existing app, consent and mailbox access
policy were unchanged. No permission expansion, credential creation or further live probe is granted
by this document.

### Private configuration and authentication

- `GRAPH_GATE_CREDS` is an absolute path to `creds.json` beneath a directory named `credentials`.
  `certPath` and `keyPath` are relative to that credentials-tree root (not the JSON file's directory).
  Files and symlink targets must remain within that tree. The JSON supplies `appId`, `tenantId`,
  `certThumbprint`, `certPath`, `keyPath`; unrelated existing fields are not used or printed.
- `GRAPH_GATE_MAILBOX` is the single authorized mailbox UPN or GUID. No default, discovery, other
  mailbox, delegated grant, fallback secret or permission expansion exists.
- `certThumbprint` is a 40-character SHA-1 or 64-character SHA-256 hexadecimal certificate digest,
  case-insensitive, without separators. PEM certificate and unencrypted PEM RSA private key must
  match; certificate validity and a minimum 2048-bit RSA key are checked. The assertion uses
  PS256/PSS with SHA-256 certificate DER thumbprint (`x5t#S256`), a random UUID `jti`, token-endpoint
  audience, app ID issuer/subject and a five-minute lifetime.
- The token is obtained directly from the fixed TLS endpoint. Decoded token roles are a diagnostic
  preflight, not identity/JWT verification: the script refuses to make a mailbox request unless the
  only application role is `Mail.ReadBasic.All` and no delegated `scp` exists. An opaque token is
  inconclusive/denied, never assumed least-privileged. Graph performs token validation.

### Exact sanitized request shape and bounds

```http
POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token
Content-Type: application/x-www-form-urlencoded

client_id={app}&scope=https%3A%2F%2Fgraph.microsoft.com%2F.default&grant_type=client_credentials&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion={signed-assertion}

GET https://graph.microsoft.com/v1.0/users/{mailbox}/messages?$top=10&$orderby=receivedDateTime%20desc&$select=internetMessageHeaders
Accept: application/json
Authorization: Bearer {token}
```

The GET has no body, `$expand`, other selected property, or subsequent message/detail call. Sorting
uses `receivedDateTime` without selecting/printing timestamps. There is exactly one token POST and
at most one GET: ten recent messages, one page, no retries, no following `@odata.nextLink`, no
redirects (including identity redirects), and a 15-second timeout per request covering body reads.
The token response is limited to 64 KiB, the Graph response to 1 MiB while streaming; credential
JSON is capped at 16 KiB and each certificate/key at 64 KiB. More than ten messages or 1,000 header
entries per message fails closed. Responses are reduced in memory, never written as raw evidence.

### Safe output and interpretation

One JSON line on stdout, no stderr, including failures. Output is closed-shape: the sanitized request
above, classification, safe stage, numeric HTTP status (or null), `body`/`bodyPreview` booleans
(or null when no successful response could be inspected), sample counts and fixed header-name
counts. Header values, addresses, subjects, message IDs, tokens, certificate fingerprints, tenant/app
identifiers, paths, response errors/stacks and redirect locations are never printed. Unexpected
fields are discarded. Only fixed standard header names are reported; arbitrary/custom names can
encode identifiers and are reduced to `otherHeaderCount`. No provider request identifier is retained.

- `present` (exit 0): at least one sampled message has plain `Authentication-Results` and no body
  field appeared. The counts disclose sample size and how many messages had that header. Related
  SPF/DKIM/ARC header names are counted separately. This proves names only, not trusted header
  values, complete mailbox coverage, or delta compatibility.
- `absent` (exit 1): a valid bounded sample lacks plain `Authentication-Results`, including an empty
  mailbox/sample. ARC alone is not a substitute for the required plain header.
- `body-bearing` (exit 1): `body` or `bodyPreview` appears anywhere in the parsed success response,
  including null/empty fields or nested unexpected shapes. Only presence flags leave memory.
- `denied` (exit 1): configuration/authentication failure, a non-200 response, redirect, malformed
  response, over-budget response or network/filesystem failure. This is fail-closed/inconclusive,
  not necessarily a provider permissions verdict. Non-200 response bodies are not parsed or echoed;
  body flags stay null. Stage/status distinguishes token failures from mailbox failures safely.

Process-edge tests use synthetic credential/filesystem/token/HTTP fixtures and verify the actual
CLI's certificate signature, exact query, budget, classifications and privacy on both success and
failure. They neither read live credentials nor call Graph. The script received guarded review before
landing; the separately granted operations result below is distinct from that local/mock proof.

### One-operation empirical result and limits

On 2026-10-12, the authorized operations lane invoked the unchanged script once on source
`f577ef2929102931ffa90554b333993ba95fb026`: exit 0, `classification=present`, `stage=complete`,
HTTP 200, ten messages, all ten with plain `Authentication-Results`, `body=false`,
`bodyPreview=false`. The exact sanitized POST/GET templates above were used: one page, no retries,
no redirects, no other selected message property. No identifier or header value is evidence here.
The certificate/key credentials-tree preflight was reported verified as booleans only; no private
path, mailbox, tenant, app, key or certificate identifier is recorded.

| Safe header name | Observed count |
| --- | ---: |
| Authentication-Results | 10 |
| ARC-Authentication-Results | 8 |
| ARC-Seal | 8 |
| ARC-Message-Signature | 8 |
| Received-SPF | 8 |
| DKIM-Signature | 9 |
| Received | 51 |
| Return-Path | 10 |
| From | 10 |
| To | 10 |
| Subject | 10 |
| Date | 10 |
| Message-ID | 10 |
| MIME-Version | 10 |
| Content-Type | 10 |
| Content-Transfer-Encoding | 7 |
| Other header names, count only | 368 |

**Interpretation:** the selected application basic-read list request exposes the required names
without body/bodyPreview in this sample. Subject/Message-ID are names, not retained subjects or IDs.
ARC counts are not verified seals. No values were inspected or retained to prove a receiver's
verdict, parsing correctness or independent authentication. The negative provider mailbox-access
fence was **not tested**. Ten recent messages are neither a mailbox census nor evidence of enforcing
sender coverage, delta behavior, deletion/move behavior, or production connector counts. There was
no retry and no second probe. Root owns the tracker/evidence disposition: the positive gate branch
supersedes the conditional failed-gate no-go question, but **AC3 OWNER approval remains unchecked;
AC4 production coverage is outside this envelope**.

## Proposed bounded Graph connector design — OWNER decision required

This section records the design proposed after the list-header gate. The
[pilot decision](#disabled-graph-inbox-connector) above sets the current scope and does not record a
live result.

**Recommendation at the time:** approve a least-privilege, selected-mailbox, scheduled evidence
design for a separately scoped implementation only after the decisions and verification gates in
this section are accepted. Do not enable ingestion now. The list gate is passed/design-ready, not a
grant to request broader permissions, implement a connector, or claim that a delta route is supported.
All numeric limits below are proposed ceilings, not measured throughput, platform guarantees or
new approved configuration keys. An implementation must return any unmet boundary as no-go; it
must not silently use bodies, enumerate mailboxes, broaden consent or widen history to compensate.

### 1. Consent, certificate custody and revocation

Use application `Mail.ReadBasic.All` only, explicitly opted in by each tenant administrator for a
named selected-mailbox/folder set and declared retention purpose. Each tenant owns a separate app
identity, certificate credential, provider access fence and consent lifecycle; do not share one
application grant or credential across product tenants. The current proof used the existing
immutable app and policy; this proposal changes none of them and authorizes no new credential.
Future customer enrollment/certificate rotation requires its own approved operational task.

Private keys remain in operator-controlled protected custody, not D1, source, tracker, queue,
telemetry, a public Worker or an export. A runtime custody/signing solution for the processor must
be reviewed before implementation; do not assume the CLI's PEM file mechanism is a Worker binding.
Require matching valid >=2048-bit RSA certificate/key, five-minute PS256 assertion, fixed TLS token
endpoint and short-lived in-memory bearer tokens. Never persist or log tokens/assertions. A failed,
expired, revoked, opaque or broader/delegated token stops the mailbox fetch. Decoded token roles
are only a diagnostic; provider token validation and explicit tenant configuration establish the
account boundary, not unverified claims used as routing input.

Consent record version, actor, activation/revocation time and private tenant association must be
auditable without returning identifiers/material. Admin revocation disables scheduling first and
invalidates the consent generation; every in-flight normalization/commit must recheck that generation
and fail closed if it changed. Removal then purges cursor/state and derived evidence as specified
below. A provider 401/403 marks unavailable and requires administrator action, not automatic
reconsent or a wider scope. No terminal may describe disabled/unavailable as pass or zero traffic.

### 2. Explicit selected mailboxes and provider-side negative fence

Enrollment requires a privately verified exact mailbox locator belonging to the consenting provider
tenant, an explicit product-tenant mapping and a small folder allowlist, initially one mailbox's
Inbox only. Never discover `/users`, auto-enroll shared/delegated mailboxes or search the tenant.
Provider-native mailbox restriction and local exact allowlisting are both mandatory; `.default`
consent alone is not mailbox isolation. Local configuration cannot be selected by incoming headers,
API user input or token contents. A mailbox/folder/config change creates a new approved generation
and checkpoint scope, not a cursor rebound to a different mailbox.

Before ingestion, a separately authorized **negative fence** test must show the same identity cannot
read an explicitly authorized out-of-scope synthetic mailbox, alongside an in-scope control using
the same header-only shape. Never guess another mailbox locator or probe a real unapproved target.
The current operation proves only its approved positive target; it supplies no negative Application
Access Policy proof. A provider-policy readback and a negative test must be repeated after an
approved policy/configuration change, not assumed from old success. A foreign target that succeeds,
unknown ownership, missing target authorization or inability to run the negative test is a stop:
no ingestion and no permission/policy change to get green.

### 3. List versus delta: a separate empirical implementation prerequisite

The proven request is `/users/{mailbox}/messages` with **only** headers selected, not folder delta.
Prefer scheduled folder delta to repeated newest-message windows only if a separate authorized
experiment proves that basic-read returns headers and the minimal change metadata for the declared
folders without body fields. Proposal for that future experiment: select only provider message
identity, folder/received-time metadata strictly needed for synchronization, and
`internetMessageHeaders`; prove documented support for immutable provider item identity and any
required request preference rather than assuming ordinary IDs survive moves. Such metadata/selection
is **not tested by this gate** and requires a new exact sanitized request/privacy review. No `$expand`,
body, bodyPreview, attachment fetch, MIME download or message-value capture is allowed.

Initial sync is limited to a proposed 30-day history horizon and fixed approved folders, never an
unbounded lifetime crawl. First verify the provider supports a bounded initial delta strategy and
subsequent continuation for this horizon; do not assume list `$orderby`/`$top` semantics apply to
delta or that a timestamp filter is supported. If no documented and empirically verified strategy
can fit the budgets below, the delta design is no-go pending OWNER decision. Do not fall back to an
unbounded list scan or claim repeated top-ten polling is complete. A later OWNER-approved list-only
fallback would disclose overlap, gaps and its own watermark behavior as a different design.

Delta acceptance must exercise an initial page, next page, settled delta checkpoint, fresh message,
unchanged replay, update, move, removal, expiry/reset and absent-header/body-bearing responses.
A denied/absent/body-bearing delta result stops that route without broader scope. If successful,
coverage remains **only the approved folder/window set**, with explicit last settled checkpoint and
lag; Inbox-only does not observe messages routed to other folders. No matching body bytes or
provider response is stored merely to test equivalence.

### 4. Scoped checkpoints, replay, reset, item identity and changes

Store opaque next/delta continuation state encrypted at rest with authenticated tenant/mailbox/
folder/consent-generation/query-version binding. Key custody must be independently approved.
Never place cursor URLs, raw item IDs, mailbox identifiers, bearer tokens or raw header values in
logs, queue/DLQ payloads, metrics, UI, tracker or exports. A cursor is sensitive configuration, not
a credential-free public link. Preserve provider cursor semantics without decoding or reconstructing
skip tokens; validate the fixed HTTPS Graph origin, tenant-owned mailbox/folder boundary and request
contract before following it. Redirects and foreign/cross-scope continuations fail closed. Cursors
whose format cannot be safely confined to the proven request scope cannot be used.

Recommend the existing tenant Durable Object coordination model as the sole serialized job owner,
with a durable generation and D1 compare-and-swap checkpoint **as a fence, not a mutex**. Exact RPC
and scheduling integration require OWNER approval; do not invent a lease kind, table, queue field
or binding here. Recommend processor-local normalization and one atomic D1 batch for sanitized
observations, correspondent/count updates, item-state/idempotency changes, purge checks and page
checkpoint. No provider response or raw header is queued. If the existing processor repositories
cannot support this transaction without a frozen-seam amendment, stop for that amendment rather
than silently enqueue and advance. Never advance a cursor on only an enqueued promise, or before
privacy reduction/durable recording. D1 failure leaves the preceding checkpoint replayable; a
successful page replay cannot increment correspondent counts, duplicate observations or rollups
again. Any existing normalized outbox/Analytics Engine delivery retains its reviewed best-effort
boundary; do not promise cross-store exactly-once from a D1 transaction.

Derive a tenant/purpose-keyed non-reversible HMAC over the **verified stable provider item identity**
and its approved mailbox scope, not the mail header Message-ID. Bind a version/generation needed
for reset semantics; reset must retain the prior item ledger long enough to recognize the bounded
rescan rather than creating all-new duplicate evidence. Validate schema and identity lengths before
HMAC. Provider item IDs and raw change metadata are transient only; a bounded ledger stores HMACs,
revision/change fingerprints over allowed normalized dimensions, purge state and safe timestamps.
Repeated delta pages are idempotent; older/out-of-order observations cannot overwrite newer quality
or checkpoint state. If the provider offers no tested ordering token, use local generation/CAS and
reconciliation of the bounded scope; do not order opaque versions lexically or trust timestamps to
prove delivery equivalence.

Recommend one current normalized observation per stable scoped provider item. A message update
re-normalizes that item and replaces its allowed current dimensions only when they change; it does
not increment observed-message counts. Moving its correspondent association requires atomic decrement/
increment and first/last recomputation, not a second arrival. Keep a safe revision counter/reason,
not a raw or prior-value history. One unchanged update is a no-op. This unit-of-count/update policy
requires OWNER approval and must be explicitly labelled provider-item observations, not unique
original messages across routes. Keep retrieval/checkpoint time distinct from provider receipt time;
missing/invalid receipt time is unavailable, not invented. Old received messages outside the approved
horizon are excluded explicitly, never relabeled as recent to admit them.

Removal events erase that item's retained normalized evidence and item association with atomic
correspondent/count reconciliation, while a minimal HMAC purge tombstone prevents replay resurrection.
A folder removal can also mean a move. Treat its source-folder observation as removed/unavailable;
do not infer hard deletion or restore it from a different folder. A verified immutable identity and
an explicitly approved multi-folder mapping would be needed to reconcile a move once instead of
counting twice. Inbox-only loss is a coverage gap, not silently a tenant mailbox deletion claim.
Missing IDs, ambiguous moves or unstable identity stop the affected checkpoint for reviewed bounded
resynchronization; they are never coerced into sender/time or header Message-ID identity.

Expired/invalid delta state pauses the scope, marks coverage stale/incomplete and records a safe reset
reason. OWNER-approved reset starts a bounded 30-day rescan with a new checkpoint generation and
retains prior idempotency/purge keys within the retention horizon. No restart from the beginning of
the mailbox or erasure of purge tombstones to bypass conflicts. If a reset cannot complete within
budgets or the prior ledger is gone, report an explicit unknown interval and require a decision before
further ingestion; do not assert continuity or fabricate historical counts.

**Cross-copy deduplication is not supplied.** MSS-0450 (prevent duplicate journal-copy observations
and correct inflated counts) has an unsafe Message-ID-only candidate parked, not a shipped dependency.
Repeated Message-ID, sender/time proximity or similar headers do not prove original-message/evidence
equivalence. Independent provider items and SMTP copies can therefore remain separate observations
until OWNER regrades a future keyed identity **and** evidence-equivalence design against hostile ID
reuse, changed verdicts, tenant/channel separation, missing IDs, moves and replay. No retrospective
marking/count correction is proposed from metadata that was never retained. Do not sum route
observations as unique original mail; disclose potential overlap. The new connector must not reuse
that parked candidate, hide duplicates by approximation or backfill historical channel/quality state.

### 5. Scheduling, throttling and bounded hostile-input handling

Proposed starting limits for OWNER acceptance: one selected mailbox/Inbox for the canary; five-minute
scheduled polling, one in-flight request per tenant, one bounded job per tenant of at most 60 seconds.
At most two Graph pages per mailbox/job, ten items/page, ten total provider HTTP attempts per tenant/
job including token and retries, 100 accepted item observations per tenant/job, 1 MiB streamed bytes
per page, 64 KiB token response, 1,000 header entries/item, and 15-second timeout per request. These
intersect: the tightest budget wins, unused retry capacity is not permission for extra pages, and
per-day ceilings are 2,880 attempts and 28,800 item observations before operator-approved adjustment.
Persist bounded continuation/retry intent and yield at a ceiling; do not hold a connection or spawn
unbounded mailbox/folder fan-out. A fresh poll may continue a partial sync but cannot call it settled.

HTTP 429 obeys a validated `Retry-After` (integer seconds or HTTP date) as a **not-before** timestamp.
If the delay is too long for the job or normal scheduling window, persist the delay and yield; never
clamp down a provider delay and retry early. A missing/invalid header uses jittered exponential
backoff proposed from 30 seconds to one hour, at most two retry attempts for transient 429/5xx/network
failures per checkpoint generation/job within the total budget; after five consecutive failed jobs,
park that scope for administrator acknowledgement rather than an endless scheduled hot loop. Success
resets this failure streak, not the daily request budget. Honor a longer valid provider delay.
Refresh an expired token at most once within the request budget; persistent 401/403, policy drift or
broader scope is terminal/unavailable, not a transient path to permission expansion. Retries carry
only sanitized state/checkpoint identity, not failed response text.

Use streaming ceilings and strict structural/UTF-8 validation before parsing or retaining hostile
provider JSON. Check body/bodyPreview/attachments anywhere in successful response shapes, including
empty/nested fields; any prohibited content immediately fails the page closed and prevents its
checkpoint/evidence write. Discard bytes without logging/dumping them; there is no MIME/body parser
fallback. Selected metadata remains hostile even over authenticated TLS: header grammar, enum strings,
addresses and verdict syntax need bounded existing normalization/hardening. Duplicate header fields,
Unicode/malformed names and unexpected values must not be reduced to an invented verdict. A JSON
adapter cannot bypass mandatory hardening by fabricating an RFC message or routing bodies through
existing SMTP decode; any needed frozen-parser entrypoint is a future reviewed contract amendment.

### 6. Channel identity, provider provenance and honest assessability

Assign each approved provider mailbox scope a durable tenant-owned **provider API channel mapping**
from verified enrollment state, never from email header text, asserted tenant claims or a tokened
SMTP recipient. This is a future OWNER-approved model, not an existing setup API/providerPath enum
or queue variant granted by the names-only probe. The processor owns normalization and persistence;
no public Worker is added and authenticated/public Worker boundaries do not converge.

The frozen contract reserves `provider-api` provenance for authenticated provider retrieval; use it
only to describe that transport origin. A valid certificate/bearer token proves API access authority,
not that an arbitrary Authentication-Results header was evaluated by the authoritative receiver.
Provider mail can retain attacker-supplied/forwarded headers and ARC sets. Required next proof is a
privately reviewed, bounded value-level receiver attribution/selection rule and parser fixture
contract, including injected/repeated plain headers and forwarded/ARC cases; retain only synthetic
or explicitly sanitized fixtures, never real captured values. Until such proof exists, extraction
may record structural availability but verdicts stay unknown/unassessable and cannot improve scores.
Never label an unverified header as provider-evaluated solely because Graph returned it; never fake
an SMTP sealed receipt, ARC trust, envelope address, admission event or independently observed verdict.

API headers do not prove SMTP envelope-sender/recipient identity. Existing correspondent/HMAC,
quality and queue fields may require an explicit unavailable representation or new reviewed seam;
do not synthesize an envelope from Return-Path/From to satisfy a required field. The current
`InboundCopyMessage`, `receiving_channel_id`, setup/receiving-route and per-channel assessability
contracts are frozen. OWNER must approve exact additive schema, API/queue identity, source-time and
nullable/unavailable mapping before implementation. No names in this proposal are approved new wire
fields, check IDs, lease kinds, environment keys, migrations or tables.

Quality is observation-time evidence bound to the verified tenant/channel generation. Expose last
settled sync, lag, approved folder/window limitations, excluded/malformed/unknown counts, moved/
deleted item gaps, and potential SMTP/API overlap separately from protocol pass/fail. An empty page
is zero returned changes only when a settled scope is actually healthy; revoked/stale/partial/budget-
limited/resetting channels remain unavailable or partial, never pass or zero inbound mail. Respect
existing per-channel exclusion and skipped-not-pass scoring; do not populate old NULL channels or
regrade old evidence from the present mailbox. Cross-route totals are observations, not an end-to-end
loss denominator or proof that `p=reject` senders are now seen in production.

### 7. Privacy, retention, purge and audit

Fetch no body, bodyPreview, attachment, subject property, MIME or address-book endpoint. Headers may
contain subject, local parts, Message-ID and personal routing metadata despite header-only selection:
reduce in memory before *any* durable/outbox/log/triage/DLQ write. Only allowed normalized domain/
protocol/quality dimensions and existing tenant-purpose HMAC address identities may survive, where
those semantics are actually available and approved. Drop raw names outside a fixed ASCII header
allowlist, all raw values, display names, local parts, subjects, raw IDs and response/error text.
No R2 archive or retained raw response/capture; disable request/response tracing, exception body dumps
and provider client debug logging. Logs/metrics expose closed safe reasons, status classes and bounded
aggregate counts only; no mailbox/channel locator or cursor as a metric label. A minimized failed
page records counters/reason, not a sensitive replay payload.

Propose reusing the existing configured inbound-evidence retention (default 30 days) for normalized
observations, not extending it. Expiry removes evidence and updates correspondent counts/first-last
state atomically using reviewed bounded existing maintenance. Item idempotency and purge tombstones
must cover the entire approved rescan/retry/outbox horizon before expiration; retry/outbox items must
never remain deliverable after their privacy/purge generation expires. Cursor state exists only for
an enabled consenting scope, with a proposed 30-day maximum idle lifetime; expiry triggers explicit
reset/gap handling, not unbounded history retrieval. These lifetimes and bounded cleanup need a
reviewed additive implementation; no existing retention/config or queue horizon changes now.

Consent/mailbox removal: disable and fence in-flight work first, then destroy cursor/retry/token
state and purge normalized evidence, HMAC associations, outbox and associated derived state in
bounded batches (proposed <=128 evidence rows per maintenance pass). Persist only a minimal local
purge generation/tombstone needed to reject older in-flight writes, then expire it after all related
retry/backup restore horizons are fenced. OWNER must approve backup/key lifecycle and a restore-
reconciliation mechanism: encrypted snapshots are still retained data, and restore cannot resurrect
revoked scope evidence. Audit stores actor/time/operation/consent generation and count-only purge
progress for the existing audit retention, never the private mailbox locator or key. A purge failure
is visible and retryable; report actual remaining/deleted counts, not configured batch capacity as
an achieved rate or a privacy-complete assertion. No deletion of unrelated SMTP evidence or old
correspondents via guessed identity.

### 8. Rollout, proof and stopping conditions

1. OWNER reviews this complete proposal and explicitly decides the scope, custody, budgets, counts,
   retention/reset/deletion behavior and frozen-seam amendments. AC3 stays unchecked until that
   review/approval is recorded; this document is a proposal, not a terminal decision.
2. A separately scoped implementation preflight revalidates provider docs and least privilege,
   verifies selected-mailbox/folder ownership and the negative fence, and proves delta/minimal
   metadata/body exclusion, immutable item/move semantics and bounded initial sync. No new live
   operation is authorized here. A failed prerequisite returns evidence/no-go to OWNER, no broader
   permission, anonymous SMTP workaround or tenant-wide polling.
3. Before shipping, real public-path/local process-edge tests and applied-schema tests must make
   the intended defect fail first and then cover tenant/channel isolation, revocation during commit,
   duplicate/update/reordered/replayed pages, invalid/foreign cursors, expired checkpoints, moves/
   deletes/reset, hostile IDs/headers, body-bearing responses, 429 delays, limits, crash before/after
   durable checkpoint/outbox/rollup and purge/restore resurrection. Keep fixture IDs fictional;
   provider negative proof and value-level attribution are separate from mock parser proof.
4. Begin disabled, then OWNER-authorized count-only canary for one mailbox/Inbox and bounded window;
   never persist raw responses as a shadow dataset. Verify durable normalized readback, replay/count
   invariants, actual cleanup, request/resource ceilings and honest exclusions before broader
   explicitly consented enrollment. Record exact source/consent/config generations for proof without
   private identifiers. Migrations/release/Worker boundaries and full Gate/guarded reviews remain
   separate implementation obligations, not waived by this documentation validation.
5. Production coverage would require a separately authorized fixed-window comparison to provider
   trace over the same selected scope, including enforcing senders, and meaningful identity/count
   equivalence. AC4 is excluded now; this names-only sample is not that proof. Disable scheduling
   immediately on fence breach, prohibited fields, secret/PII logging, permission drift or evidence
   trust ambiguity; on expiry/throttling/resource limit preserve safe state and mark gaps. Stopping
   never erases evidence of failure or turns skipped/unknown into pass.

The proposal did not approve live access on the strength of the list-header result. The existing
reader remains disabled pending the separate pilot checks above. Neither the proposal nor the pilot
claims to replace the SMTP route or repair historical counts.

### Official sources revalidated 2026-10-12

Fetched read-only with bounded `curl` requests to official documentation, not identity or Graph
service endpoints. Current certificate documentation specifies **PS256** and `x5t#S256`; an older
RS256 example on the client-credentials flow page is not used as the assertion algorithm authority.

- [Certificate credentials / assertion format](https://learn.microsoft.com/en-us/entra/identity-platform/certificate-credentials)
- [Client credentials grant, certificate token request](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
- [List messages: application Mail.ReadBasic.All, query parameters and page size](https://learn.microsoft.com/en-us/graph/api/user-list-messages?view=graph-rest-1.0)
- [Message resource: internetMessageHeaders requires explicit selection](https://learn.microsoft.com/en-us/graph/api/resources/message?view=graph-rest-1.0)

## Rejected alternatives

| Alternative | Rejected because |
| --- | --- |
| Make a provider grant a default onboarding step | It widens access and creates privacy/compliance obligations for tenants that already have SMTP-copy evidence. |
| Store raw message traces, headers or BigQuery rows for later reinterpretation | They contain personal mail metadata and exceed the evidence purpose. Normalize in memory and retain only the declared fields. |
| Treat delivery trace status as authentication evidence | Delivery outcome and SPF/DKIM/DMARC evaluation are different claims. |
| Use a tenant-wide Graph trace to infer mailbox headers | The documented trace fields do not carry those headers or authentication verdicts. |
| Escalate to broad mailbox-read scope to avoid the experiments | It defeats least privilege and bypasses the explicit no-go gate. |
| Introduce EWS as a transitional route | Its planned retirement makes it unsuitable for a new integration. |

## Proof obligations before implementation

For each route that changes to go, implementation must provide:

1. current provider-documentation revalidation, recorded with date and edition/permission preflight;
2. a redacted fixture or disposable-tenant proof for every transformed field and every absent-field
   behavior;
3. applied-schema tests for tenant isolation, revocation, duplicate pages, out-of-order pages,
   token expiry, throttling and deletion;
4. a privacy review proving the pre-write discard of prohibited fields and a retention/deletion test;
5. a cost test proving pagination, query partitioning and tenant call budgets stop before the stated
   cap; and
6. an audit/read-back proof showing the route, provider provenance, consent state and last successful
   watermark without exposing credentials or raw provider identifiers.

## Primary sources checked 2026-08-26

- Google Workspace: [set up service log exports to BigQuery](https://knowledge.workspace.google.com/admin/reports/set-up-service-log-exports-to-bigquery),
  including supported editions, customer project setup, historical windows and partition-cost guidance.
- Google Workspace: [Gmail logs schema in BigQuery](https://knowledge.workspace.google.com/admin/reports/schema-for-gmail-logs-in-bigquery),
  including the published SPF, DKIM and DMARC pass fields.
- Gmail API: [OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) and
  [`users.messages.get`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get),
  including restricted scopes, `METADATA` and `metadataHeaders` behavior.
- Microsoft Graph: [list Exchange message traces](https://learn.microsoft.com/en-us/graph/api/messagetracingroot-list-messagetraces?view=graph-rest-1.0),
  [trace resource](https://learn.microsoft.com/en-us/graph/api/resources/exchangemessagetrace?view=graph-rest-1.0),
  [message delta](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0) and
  [message resource](https://learn.microsoft.com/en-us/graph/api/resources/message?view=graph-rest-1.0).
