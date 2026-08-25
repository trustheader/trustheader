# Interactive chat operations design prerequisite

Status: design prerequisite for MSS-0314. This note does not authorize implementation, configuration, bindings, secrets, migrations, deployment, or cloud changes. None of MSS-0314's end-to-end acceptance criteria is proven by this document.

## Scope and frozen placement

The public Worker owns exactly two anonymous callback routes:

- `POST /integrations/slack`
- `POST /integrations/teams`

They do not join the authenticated application Worker. The public Worker authenticates the third-party request, bounds and validates it, resolves a tenant and installation through an explicit mapping, authorizes the acting chat identity, records the attempt, and delegates only a typed operation to an internal capability. It never forwards the original request or an attacker-controlled URL.

The first implementation is limited to:

- querying domain posture;
- acknowledging an existing alert;
- approving or declining an existing pending change through MSS-0316's eventual approval capability.

Creating a second remediation path, accepting free-form record changes, installing apps, managing platform OAuth, or changing role assignments is out of scope. Chat operations default disabled until every required name and onboarding input below is authorized and configured.

## Trust boundary and request pipeline

The common pipeline is ordered and fail closed:

1. Require `POST`, the exact route, HTTPS as observed by the Worker, and a supported content type. Reject before reading the body otherwise.
2. Require the platform authentication headers and reject malformed or duplicate security headers.
3. Reject a declared body length above the application ceiling. Stream the body into a bounded byte buffer and stop once the ceiling is crossed; never call an unbounded `request.text()` or `request.json()`.
4. Complete the platform-specific cryptographic checks described below. No command, action, domain, response URL, user, workspace, tenant, conversation, or card value is trusted before this gate.
5. Parse only the platform's expected envelope with a closed schema, bounded string and collection lengths, and no unknown operation names.
6. Resolve the verified platform installation to exactly one product tenant. Zero or multiple matches are authorization failures, never fallbacks to `default`.
7. Resolve the verified platform user to an explicit tenant role assignment. Missing or ambiguous mappings are denied; the existing authenticated-application bootstrap-open behavior never applies to chat identities.
8. Check the operation against the authorization matrix, reserve its replay identity in the per-thread Durable Object, and record the attempt.
9. Invoke a typed internal capability. A callback cannot select a URL, hostname, binding, table, SQL fragment, workflow name, or arbitrary route.
10. Return the platform acknowledgement within its deadline. Any later response uses only a previously validated destination and is awaited or handed to `ctx.waitUntil()` with an explicit failure record.

The application-owned body ceiling proposed for both routes is **64 KiB**. It is deliberately below the Worker memory limit and can be raised later with evidence. The implementation must also cap individual strings, collection counts, JSON nesting, and total verification/dispatch time. A timeout is a failure, not an authorization bypass.

## Slack verification contract

Slack authentication completes over the raw bytes before URL-form or JSON parsing:

1. Require one `X-Slack-Request-Timestamp` and one `X-Slack-Signature`.
2. Parse the timestamp as a canonical integer and reject when its absolute difference from Worker time exceeds five minutes.
3. Construct the byte-exact base string `v0:{timestamp}:{raw-body}`.
4. Compute HMAC-SHA256 with the installation's signing secret and prefix the lowercase hexadecimal digest with `v0=`.
5. Compare the complete expected and received signatures with a timing-safe byte comparison. Reject unsupported signature versions and malformed hexadecimal before comparison.
6. Only after success, parse the expected URL-encoded envelope and, where present, its single JSON `payload` field.

The route cannot choose a signing secret from an unverified body field. The implementation therefore needs a frozen installation-selection mechanism. The narrow options are a single configured Slack installation per deployment, or an unguessable installation handle in a route segment covered by an amended route contract. Multi-workspace selection from unverified `team_id` is not acceptable.

Slack expects slash-command responses within three seconds. The Worker acknowledges a verified, authorized, durably reserved request promptly and performs no open-ended storage or outbound work before that response. A `response_url` is attacker-controlled until signature verification and schema validation succeed. Even afterwards, outbound use requires the approved-host rule below; it is never stored as a general webhook target.

## Microsoft Teams verification contract

Teams sends bot messages and card interactions as Bot Framework Activity objects to the messaging endpoint. This is Bot Connector authentication, not a generic Teams webhook signature.

Verification is two-stage because the Bot Connector contract binds the signed token to `serviceUrl` in the Activity:

1. Before parsing any body, require one `Authorization: Bearer <JWT>` header. Verify JWT structure, an allowed algorithm from the OpenID metadata, signature against a current key, issuer `https://api.botframework.com`, audience equal to the configured bot application ID, and validity time including `nbf` and `exp`. Permit no more than the documented five-minute clock skew.
2. After that cryptographic gate, minimally decode the already bounded Activity authentication envelope—not action content—to require `channelId: "msteams"`, match the token's `serviceUrl` claim to the Activity's root `serviceUrl`, and enforce any signing-key endorsement required for the channel.
3. Only after the full Bot Connector gate succeeds, parse the Activity type and operation payload.

OpenID metadata comes from the fixed official HTTPS endpoint `https://login.botframework.com/v1/.well-known/openidconfiguration`; its `jwks_uri`, issuer, and supported algorithms are authoritative. Cache metadata and keys for a bounded duration, refresh at least every 24 hours, and retry once after an unknown key ID. Metadata or key refresh failure fails closed unless a still-fresh cached set validates the token. Neither endpoint is runtime-configurable from a callback.

The authenticated Activity supplies the stable external coordinates used for mapping and state: Microsoft Entra tenant ID from `channelData.tenant.id`, user identity from `from.aadObjectId` when present (otherwise the platform-scoped `from.id`), `conversation.id`, Activity `id`, and an applicable thread/reply identifier. Display names are presentation only and never identity keys.

## Replay, body, and time bounds

Cryptographic validity does not make duplicate delivery safe. Each verified request receives a platform replay key:

- Slack: a hash of signature version, request timestamp, signature, and raw-body digest;
- Teams: a hash of the verified tenant, bot installation, conversation, Activity ID, Activity type, and action identifier.

The per-thread Durable Object atomically inserts the replay key before invoking an operation. An existing key returns the previous acknowledgement without repeating the mutation. Slack replay entries live for at least the five-minute signature window. Teams entries and completed interaction results use a proposed 24-hour default because Activity delivery can retry without a timestamp-equivalent signing window. Both values remain owner decisions; retention is bounded and alarm-driven.

The callback path has a deadline shorter than the platform acknowledgement deadline. If durable reservation or authorization cannot complete within it, return a platform-safe failure and do not apply the operation. Work that could exceed the response window must be represented as durable work by the owning capability; a floating promise is forbidden.

## Tenant, installation, identity, and roles

Chat identity is a separate namespace from the existing Access identity key. It must not be inserted into an Access JWT payload or passed to `identityKeyFromAccessPayload`.

An explicit mapping record is required with these logical fields:

- product tenant ID;
- platform (`slack` or `teams`);
- verified installation identity (Slack workspace/app installation, or Microsoft Entra tenant/bot installation);
- verified platform user ID;
- product role (`admin`, `operator`, or `viewer`);
- creator, creation time, update time, and revocation state.

The safe default is no mapping and therefore no access. Email-address matching is not an implicit mapping: a platform profile email may be absent, stale, or belong to a different identity boundary. An admin-managed explicit link is the recommended first design, but the storage owner and lifecycle remain an uncovered contract decision.

Authorization is:

| Operation | Minimum role | Additional gate |
| --- | --- | --- |
| Query posture | `viewer` | Tenant and monitored-domain scope |
| Acknowledge alert | `operator` | Alert belongs to the tenant and is acknowledgeable |
| Approve pending change | Unfrozen | MSS-0316 must define the approval role and transition capability |
| Decline pending change | Unfrozen | MSS-0316 must define the decline role and transition capability |
| Assign or change roles | Never exposed | Authenticated application only |

Admins retain all permitted product mutations and operators retain product mutations other than role assignment, but this note does not pre-empt MSS-0316's final approval policy.

## Audit actor and rejection semantics

Successful and denied authenticated attempts use a stable namespaced actor, never a display name:

```text
chat:slack:{workspace-or-installation-id}:{user-id}
chat:teams:{entra-tenant-id}:{bot-installation-id}:{aad-object-id-or-from-id}
```

The stored value must fit the audit recorder's 512-character ceiling; components that can exceed a frozen length are replaced with a versioned SHA-256 token. The audit route is the fixed callback route and path parameters contain no command text, domain, response URL, card body, or message content. Outcomes distinguish authenticated denial, replay, malformed payload, downstream failure, and success.

Forged or unsigned requests have no trustworthy chat actor or tenant. They must still produce a bounded security-rejection event containing platform, fixed route, reason code, time, and a keyed/rotatable request fingerprint; it must not copy headers, body, IP address, user agent, claimed identity, or signature. The existing tenant-scoped audit store cannot honestly represent this event before tenant resolution. Implementation is blocked until root chooses either a dedicated instance security-event sink or an explicitly authorized tenant-scoped sentinel design. No lane may fabricate a tenant or attacker actor to satisfy acceptance criterion 3.

## Per-thread Durable Object state

Use one SQLite-backed Durable Object per logical conversation thread, called through typed RPC. The deterministic object name is a versioned SHA-256 digest of length-prefixed:

```text
tenant ID | platform | verified installation ID | conversation ID | thread/root activity ID
```

Hashing prevents external identifiers from appearing in object names and length-prefixing prevents boundary ambiguity. The public Worker obtains the stub with `getByName()` only after authentication and tenant resolution.

The object stores only bounded coordination state:

- schema version and expiry time;
- replay-key digest, first-seen time, operation kind, and terminal outcome;
- opaque product alert or pending-change ID;
- the minimal platform message/activity reference required to update the originating thread;
- no command text, message text, domain posture response, display name, access token, signing secret, JWT, raw body, or response body.

SQLite transactions reserve a request and persist state before any response is cached. External I/O never runs inside `blockConcurrencyWhile()`. One alarm removes expired replay and thread state and schedules its next bounded page; the object is not a global singleton and holds no persistent outbound connection.

## Outbound response boundary

Immediate HTTP acknowledgements are preferred. Any delayed or proactive response remains subject to the existing exact-host approved-list discipline.

- Slack `response_url` must be HTTPS, contain no user info, and have an exact hostname in the approved private configuration. Redirects are rejected or revalidated hop by hop; callback-supplied hosts never extend the list.
- Teams outbound calls use the `serviceUrl` that matched the verified JWT claim and Activity, plus a typed Bot Connector client. The host must also match an approved exact-host policy or a separately frozen Microsoft service-host derivation rule. The callback cannot supply a different base URL.
- DNS resolution, redirects, and URL parsing must retain the existing public-host and approved-host protections. Credentials are attached only after the final destination is accepted.

Whether chat responses reuse the existing alert-channel approved-host configuration or receive a separate private setting is an owner decision. The public route never accepts arbitrary webhook/channel targets.

## Dependency on MSS-0316

MSS-0316 owns pending-change creation, approval, decline, expiry, durable execution, managed-record application, verification, and transition audit. MSS-0314 may consume only its eventual typed approval capability. It must not write pending-change tables, start a Workflow by caller-selected name, or call a DNS provider directly.

Posture query and alert acknowledgement can be implemented and tested independently once their identity and audit seams are frozen. Approval and decline remain unavailable, with a truthful platform response, until MSS-0316 exposes a stable tenant-scoped capability and freezes the minimum approving role.

## Proposed names—not authorized or created

Section 3 of the Wave 24 run contract authorizes none of the following. They are candidates for root review only:

| Candidate | Kind | Purpose |
| --- | --- | --- |
| `CHAT_THREAD_STATE` | Durable Object namespace binding | Per-thread replay and interaction state |
| `CHAT_OPS_ENABLED` | non-secret configuration | Explicit default-off feature gate |
| `SLACK_SIGNING_SECRET` | secret binding | Single-installation Slack request verification |
| `SLACK_BOT_TOKEN` | secret binding | Single-installation Slack outbound API calls, if required |
| `TEAMS_APP_ID` | non-secret configuration | Bot Connector JWT audience |
| `TEAMS_APP_SECRET` | secret binding | Bot outbound token exchange, unless a certificate or managed identity is selected |
| `CHAT_APPROVED_RESPONSE_HOSTS` | private configuration | Exact Slack and Teams response hosts, unless the existing approved-host setting is reused |
| `CHAT_INSTALLATION_STORE` | binding/capability | Tenant, installation, and user-role mapping; storage primitive not yet chosen |
| `CHAT_SECURITY_EVENTS` | binding/capability | Pre-tenant forged/unsigned rejection recording; storage primitive not yet chosen |

Multi-installation operation would additionally need OAuth client credentials and encrypted per-installation token storage. Names for those are intentionally not proposed until that onboarding model is chosen.

## External onboarding inputs

Implementation and live proof require inputs that are not present in this lane:

- operating model: one Slack workspace and one Microsoft Entra tenant per deployment, or multi-installation OAuth;
- Slack app creation, signing secret, allowed commands/interactions, callback URL, installation identity, and bot scopes/token if outbound updates are needed;
- Microsoft app/bot registration, supported account type, Teams channel enablement, bot application ID, outbound credential method, messaging endpoint, and tenant/install identity;
- explicit mapping of each verified platform installation to a product tenant;
- explicit admin-managed mapping of test platform users to product roles;
- approved response-host policy for both platforms;
- security-event storage decision for requests rejected before tenant resolution;
- MSS-0316's typed approval/decline contract and required roles;
- retention decisions for replay entries, thread state, and security-event fingerprints;
- disposable Slack and Teams test installations plus authorized human testers for deployed-person evidence.

No secret value, real tenant, workspace, app, conversation, user, callback, or account identifier belongs in the repository, fixtures, Backlog, or this note.

## Failure and evidence matrix

| Condition | Result | Evidence required later |
| --- | --- | --- |
| Missing/malformed auth header | Reject before action parse | Negative route test and bounded security event |
| Stale Slack timestamp or bad HMAC | Reject before parse | Fixed-vector and replay-window tests |
| Bad Teams signature/issuer/audience/time | Reject before body parse | JWT fixture tests with rotated keys |
| Teams `serviceUrl` mismatch or missing endorsement | Reject before action parse | Auth-envelope negative tests |
| Body or field over a ceiling | Reject without partial dispatch | Streaming/adversarial tests |
| Unknown installation or user mapping | Deny | Tenant-isolation and role tests |
| Viewer mutation | Deny and audit verified actor | Authorization test |
| Duplicate verified callback | Return prior acknowledgement; no second mutation | Durable Object concurrency test |
| Unapproved response host or redirect | Do not send; record failure | SSRF/redirect tests |
| MSS-0316 unavailable | Approval/decline unavailable; no mutation | Capability-failure test |
| Valid query/acknowledgement | Typed result and audit event | End-to-end tests for each platform |

Source/unit tests, a successful deployment, or configured callbacks do not prove the acceptance criteria. Final evidence requires forged-before-fail/valid-after-pass tests plus the deployed app exercised as a person from both chat platforms, with independent audit read-back and tenant-isolation checks.

## Questions for the human

1. Should initial onboarding be single-installation per deployment (recommended, narrowest) or multi-workspace/multi-tenant OAuth?
2. Should chat roles be explicit admin-managed mappings (recommended), verified-email links, or a separate identity-provider linkage?
3. Where should pre-tenant forged/unsigned rejection events live: a dedicated instance security-event sink (recommended) or a frozen tenant sentinel?
4. Should delayed chat responses reuse the existing approved-host configuration (recommended if the public Worker can receive it safely) or use `CHAT_APPROVED_RESPONSE_HOSTS`?
5. What retention should apply to Teams replay keys, thread state, and rejection fingerprints? Proposed starting points are 24 hours, 24 hours, and 24 hours respectively.
6. What role may approve and decline MSS-0316 pending changes? The chat lane will consume that decision unchanged.
7. For Microsoft outbound authentication, should self-hosters configure a client secret first, a certificate, or a supported managed identity?
8. May root amend section 3 to authorize the selected names above, or should a later wave own all configuration and storage seams?

## Unpark conditions

The design prerequisite itself is complete when this note is reviewed. Implementation stays blocked until root has:

1. selected the onboarding and identity-mapping models;
2. frozen and authorized every required binding, secret, private-config, storage, and audit name in the domain/run contract;
3. supplied a pre-tenant security-event contract;
4. frozen the approved outbound-host rule;
5. supplied MSS-0316's approval/decline capability and role policy; and
6. provided disposable platform installations and human identities for live proof.

Missing live installations block only deployed-person evidence, not source implementation or negative contract tests. MSS-0314 remains in progress until the implementation and all three acceptance criteria are genuinely proven.

## Primary sources

Retrieved 2026-08-25:

- Slack, [Verifying requests from Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack/)
- Slack, [Implementing slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands)
- Slack, [Handling user interaction](https://docs.slack.dev/interactivity/handling-user-interaction)
- Microsoft Learn, [Authentication with the Bot Connector API](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0)
- Microsoft Learn, [Send and receive messages](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/conversation-messages)
- Cloudflare, [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
- Cloudflare, [Durable Object IDs](https://developers.cloudflare.com/durable-objects/api/id/)
- Cloudflare, [Workers design best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/)
