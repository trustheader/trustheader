# Interactive chat operations contract and implementation

Status: implemented as bounded callback handlers and an isolated SQLite Durable Object in Wave 26.
Root still owns public-Worker composition, the audit-store adapter, and product-capability wiring.
Production callback secrets remain unset, so deployed callbacks fail closed. This note records
focused source and Workers evidence only; it does not claim a live workspace installation.

## Scope and placement

The public Worker owns exactly two anonymous routes:

- `POST /integrations/slack`
- `POST /integrations/teams`

They never join the authenticated application Worker. Each handler authenticates the platform,
bounds and validates the envelope, resolves an explicit identity mapping, authorizes the inherited
Access role, reserves replay state, records the attempt, and invokes one typed product capability.
The callback cannot select a URL, hostname, binding, table, SQL fragment, workflow, or route.

The closed operation set is posture query, alert acknowledgement, and pending-change approval or
decline. Role assignment, free-form record changes, application installation, OAuth management,
outbound delayed responses, and a second remediation path are out of scope.

## Request pipeline

The common fail-closed ordering is:

1. Require `POST`, the exact route, HTTPS, no query, and the platform content type.
2. Require one bounded set of platform authentication headers.
3. Reject a declared body over 64 KiB, then stream into a buffer that enforces the same actual limit.
4. Complete platform cryptographic verification before interpreting any action or product field.
5. Parse the expected envelope with bounded UTF-8 strings, collections, and JSON depth.
6. Resolve the single verified installation and user to one tenant, Access email, and inherited role.
7. Authorize the closed operation, derive the hashed thread name, and reserve replay state atomically.
8. Append the authorized-attempt audit row before invoking any mutation.
9. Invoke one typed capability and append the bounded result audit row.
10. Return an immediate generic acknowledgement containing no product data.

Missing configuration, mapping, recorder, namespace, or product capability fails closed. A callback
never falls back to the authenticated application's bootstrap-open role behavior.

## Slack verification

Slack verification uses the raw bytes:

1. Require canonical `X-Slack-Request-Timestamp` and `X-Slack-Signature` values.
2. Reject a timestamp more than five minutes from Worker time.
3. Compute HMAC-SHA256 over the byte-exact `v0:{timestamp}:{raw-body}` base string.
4. Require a lowercase 32-byte `v0=` signature and compare equal-width bytes with the Workers
   timing-safe primitive, with a constant-work hash fallback for the Node test runtime.
5. Only after a match, parse the URL-encoded envelope or its single JSON `payload` value.

Wave 26 freezes one Slack installation per deployment. The signing secret is never selected from
the unverified body. The verified `team_id` is used only by the explicit identity mapping.

## Teams verification

Teams uses Bot Connector JWT authentication:

1. Require one bounded `Authorization: Bearer` token.
2. Fetch OpenID metadata only from
   `https://login.botframework.com/v1/.well-known/openidconfiguration`, require its fixed issuer,
   HTTPS key host, and `RS256`, and cache its public keys for at most 24 hours.
3. Retry one metadata/key refresh for an unknown key ID, then fail closed.
4. Verify `RS256`, signature, issuer `https://api.botframework.com`, exact configured audience,
   `nbf`, `exp`, and the `serviceurl` claim with at most five minutes of clock tolerance.
5. Require the selected key's `msteams` endorsement.
6. Minimally read the bounded Activity authentication envelope, require `channelId: "msteams"`, and
   match the token and Activity `serviceUrl` exactly before interpreting the action.

The verified Entra tenant, configured bot ID, stable user ID, conversation ID, Activity ID, and
thread/reply ID provide identity, replay, and thread coordinates. Display names are never identity.

## Identity and roles

The injected mapping capability receives only verified platform, installation, and user IDs. It
returns the product tenant, established Access email, and inherited role. No mapping means denial;
the callback does not infer an email from a platform profile.

| Operation | Minimum role | Additional gate |
| --- | --- | --- |
| Query posture | `viewer` | Tenant and monitored-domain capability |
| Acknowledge alert | `operator` | Tenant-owned acknowledgeable alert capability |
| Approve pending change | `operator` | Exact MSS-0316 transition capability |
| Decline pending change | `operator` | Exact MSS-0316 transition capability |
| Assign or change roles | Never exposed | Authenticated application only |

MSS-0316 remains the sole owner of approval, decline, expiry, Workflow execution, managed-record
application, verification, and transition audit. `pendingChangeDecisionCapability` adapts only its
stable tenant-scoped `approve` and `decline` methods.

## Replay and thread state

Replay identities are versioned length-prefixed SHA-256 digests:

- Slack covers signature version, request timestamp, signature, and raw-body digest.
- Teams covers verified tenant, bot installation, conversation, Activity ID, Activity type, and
  closed operation.

The Durable Object name is `chat-thread-v1:` plus a SHA-256 digest of length-prefixed tenant,
platform, verified installation, conversation, and thread/root identifiers. Root calls `getByName`
only after verification and identity resolution.

SQLite stores only the replay digest, closed operation, opaque product ID, bounded message reference,
first-seen time, exact 30-day expiry, and terminal outcome. It stores no command, domain response,
display name, access token, signing secret, JWT, raw body, or response body. `INSERT OR IGNORE ...
RETURNING` makes one concurrent reservation the winner. A duplicate returns the prior generic
acknowledgement without a second product operation. The alarm removes at most 128 expired rows and
reschedules at the next expiry, immediately when an expired page remains.

## Audit and retention

Verified actors use `chat:{platform}:{installation}:{user}`. Components longer than 128 characters
become `sha256-v1:` digests, keeping the actor under the existing 512-character ceiling. Events use
the exact callback route and only closed reason, operation, and result codes.

Forged or unsigned requests use the fixed actor `chat-security:unauthenticated`. Their event contains
only the platform-fixed route, closed reason code, HTTP outcome, and time. It never copies headers,
body, IP address, user agent, claimed identity, signature, domain, command, or callback URL.

Root must adapt this exact route shape into the existing audit history and apply the frozen 30-day
retention to chat rejection rows. The current audit validator accepts only `/api/v1/**`, so it cannot
consume the callback events unchanged; other audit history keeps its existing retention.

## Outbound boundary

Wave 26 returns immediate HTTP acknowledgements only. It does not retain or fetch Slack
`response_url`, send to a Teams `serviceUrl`, follow redirects, or attach outbound credentials.
Therefore no callback-selected URL reaches `fetch`. Any future delayed response is a separate change
and must reuse the existing exact-host discipline.

## Authorized runtime names

| Name | Kind | Purpose |
| --- | --- | --- |
| `CHAT_THREAD_STATE` | Durable Object | Per-thread replay and coordination state |
| `SLACK_SIGNING_SECRET` | Optional secret | Slack verification; unset fails closed |
| `TEAMS_APP_ID` | Optional variable | Single bot installation; unset fails closed |
| `TEAMS_JWT_AUDIENCE` | Optional variable | Exact JWT audience; unset fails closed |

No bot token, app secret, OAuth credential, response-host variable, installation-store binding, or
security-event binding is introduced. All three callback configuration values remain unset in
production this wave.

## Root integration boundary

1. Replace the inert public-Worker `ChatThreadState` export with the implementation in
   `src/coordination/chat-thread-state.ts`.
2. Dispatch the two exact callback routes to the matching handlers and pass only the authorized
   optional configuration names.
3. Supply the single-installation identity mapping, posture-query, alert-acknowledgement,
   pending-change adapter, thread namespace, and audit recorder capabilities.
4. Widen the audit route validator to the two exact callback routes and make callback rejection rows
   expire after 30 days without changing other audit retention.
5. Keep callback configuration unset in production.

## Evidence and remaining unproven facts

Focused Vitest proves both platforms' four typed operations, negative authentication and
authorization, audit calls, replay behavior, and body, field, and nesting bounds. Separate JWT tests
prove wrong issuer, audience, expiry, signature, and endorsement rejection. An isolated Workers
harness proves real SQLite reservation concurrency, bounded fields, exact 30-day retention, and alarm
cleanup.

Public-Worker composition, generated environment types, the real audit adapter and read-back,
integrated dry-run deployment, and exact-head CI remain root-owned and unproven by this lane. Wave
26's owner decision permits synthetic signed platform payloads and excludes live workspace
installation, so no live Slack or Teams installation is claimed.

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
