# Provider API inbound-evidence decision

Status: decision record for MSS-0307 (evaluate opt-in provider API inbound-evidence routes).
Decision date: 2026-08-26.
Scope: fallback evidence routes for a tenant that has authorized access. SMTP-copy ingest remains the
preferred non-OAuth route and is not ranked here.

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
| 3 | Microsoft Graph per-mailbox message delta | A tenant that has deliberately authorized mailbox-level correspondence extraction and accepts a one-time initial sync plus ongoing delta state. | Per-mailbox privacy exposure, application consent for `Mail.ReadBasic.All` or higher, throttling and durable delta-token lifecycle. Never store bodies, subjects, raw headers or address local parts. | **No-go pending empirical question 1.** Do not pursue unless the least-privilege scope returns the required headers in a real tenant. |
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
   alone does not prove delta behavior or approve a connector.
2. **Gmail metadata-scope header behavior.** In a disposable, authorized Workspace tenant, does
   `users.messages.get` with `format=METADATA`, a named `metadataHeaders` allowlist and
   `gmail.metadata` return the required authentication-related headers without a message body? Record
   only the redacted response shape, granted scope and status. If the answer requires a broader
   scope, returns bodies, or cannot meet the compliance boundary, this route remains no-go.

These are empirical because published documentation establishes selection and scope categories but
does not answer the exact least-privilege behavior needed by this product. No tenant is available in
this decision task, so neither question is answered here.

## Bounded Graph header gate — implementation candidate, 2026-10-12

MSS-0452 (read-only Microsoft Graph header capability gate) supplies
`scripts/verify/graph-header-gate.mjs`, invoked with `node scripts/verify/graph-header-gate.mjs`
and no arguments. **No live experiment has been run by the implementation lane. Route 3 remains
no-go pending the separately granted operations probe; no permission or policy change is allowed.**
The existing app, consent and mailbox access policy are immutable. There is no connector here.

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
failure. They neither read live credentials nor call Graph. Root security review and the separately
authorized operations probe remain required after landing the reviewed script.

### Result-dependent decision and OWNER review placeholder

**Live result: not observed.** AC1–2 await root's exact landed-SHA probe evidence. Do not infer
least-privilege header availability from documentation or these mocks. If absent/denied/body-bearing,
record the sanitized result here, retain route 3 no-go, and ask the owner how to proceed **without
requesting broader scope**. AC3 remains unchecked and AC4 (production connector coverage) is outside
this bounded implementation.

If the live gate passes, return a connector design for OWNER review before any implementation,
covering all of the following unresolved decisions (not approvals or a grant to build):

1. Consent model: explicit tenant opt-in/revocation using the existing basic-read app grant, no
   higher scope; reconfirm the authorized mailbox boundary and revocation behavior.
2. Per-mailbox scoping: enforce the existing provider access policy and a tenant-owned mailbox
   allowlist; never enumerate tenant mailboxes or silently expand the approved set.
3. Delta state: validate header-only delta separately, bound initial sync and pages; bind sensitive
   cursors/watermarks and deduplication to tenant/mailbox/folder, with explicit expiry/reset handling.
   A successful list gate is not proof that folder delta supports identical scope/selection.
4. Throttling: scheduled bounded polls, per-tenant/per-mailbox request and record budgets, provider
   backoff and Retry-After, no held connection; unavailable/revoked/throttled is skipped, not pass.
5. Channel identity: join the frozen inbound evidence seam with authenticated `provider-api`
   provenance and explicit coverage gaps, not SMTP receipt claims. Require a reviewed identity and
   dedupe mapping; no new queue/storage contract is introduced by this gate.
6. Retention: pre-write discard of bodies, subjects, raw headers and address local parts, existing
   normalized/HMAC identities only, tenant-bound retention/deletion including sensitive delta state;
   raw mailbox responses must never enter archive/log/triage/error paths.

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
