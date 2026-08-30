# Secure relay control plane

## Decision

The product may expose a **credential-authenticated HTTPS submission API**
for application mail. It is a control plane over the platform's Email Sending
binding, not a general SMTP relay. The first release has no SMTP listener,
does not accept SMTP credentials, and never stores or accepts the platform
account token. The platform token used by REST and SMTP would be an
account-wide sending capability: the platform documents that it can send from
any sending domain onboarded on that account. That is precisely the authority
this design must not hand to an application.

The API accepts a structured message, authenticates one product-issued
credential, applies that credential's sender and recipient policy, reserves
its quota, writes an immutable submission attempt, and then calls the Email
Sending binding. The application receives an accepted, submitted, failed, or
uncertain result; it never receives a platform account credential.

`uncertain` is deliberate. A Worker can lose its response after the platform
has accepted a message, so it cannot prove that a retry will not duplicate
mail. A request whose terminal platform outcome is unknown is retained as
uncertain and is not automatically resent. This is an at-most-once submission
posture, which is safer for transactional mail than pretending exactly-once
delivery is available.

## Current implementation boundary

The current source is a bounded control-plane slice, not the complete topology
described below. The Access-protected app Worker exposes credential list,
issue, rotation, and revocation at `/api/v1/relay`. The submission handler is a
reserved module: no current Worker entrypoint invokes it. The app Worker must
not restore the former bearer shortcut ahead of its Access gate, because that
would put a public application capability back inside the dashboard
deployable.

The root integration still required is the separate relay Worker from this
design. Its root-owned registry and configuration must give it only the
submission route, the relay-control service binding, and the explicit
enablement flag. The relay-control Worker remains the sole owner of the relay
store, quota, idempotency and audit state. The relay Worker alone carries the
narrowly restricted Email Sending binding after relay-control returns a grant.
The public relay Worker must not expose dashboard
actions or inherit the app Worker's routes. This document does not authorise
that integration, a binding change, or a deployment.

The bounded submission module already rejects oversized input, invalid or
revoked credentials, From-domain or envelope-allowlist violations, and rate
exhaustion before adapter hand-off. Migration `0063` adds a nullable provider
message identifier for future successful submissions, and the adapter result
is persisted in the same terminal D1 update. Historical rows remain `NULL`.
This is provider-acceptance correlation only: it is not an idempotency key, a
status lookup, receiver delivery proof, or aggregate-report join.

Still absent are the separate relay Worker integration, caller idempotency,
provider reconciliation, and the send-log/aggregate projection. The existing
`delivered` storage label means only that the adapter returned success and the
terminal D1 update succeeded; it must not be presented as receiver delivery.
MSS-0313's signed-mail and aggregate-join criterion therefore remains open.

## Scope and platform constraints

The binding may use only sending domains that have been onboarded to Email
Sending in the same account. The product treats Cloudflare DNS onboarding for
a sending domain as a hard eligibility requirement; it does not attempt to
manage, verify, or send for a domain outside that boundary. Domain eligibility
is checked before a credential can be activated and rechecked before a sender
policy is widened.

The underlying service limits a message to **5 MiB** and all `to`, `cc`, and
`bcc` addresses together to **50**. The first product API is stricter:

| Area            | First-release rule                                                                                                                                                                                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport       | HTTPS JSON only; no SMTP, raw MIME, or REST proxy endpoint                                                                                                                                                                                                                                            |
| Recipients      | `to` only, 1--10 recipients; each must match the credential allowlist; the configured limit can never exceed the platform maximum of 50                                                                                                                                                               |
| Content         | `subject`, `text`, and optional `html`; no attachments, `cc`, `bcc`, caller-supplied headers, or caller-supplied `Reply-To`                                                                                                                                                                           |
| Request size    | 256 KiB decoded request cap; this is a product abuse and memory bound, not a claim that the 5 MiB platform limit is unavailable                                                                                                                                                                       |
| Sender          | one structured RFC 5322 From address whose domain and local-part rule match the credential; display names are normalised, not copied into policy matching                                                                                                                                             |
| Envelope sender | caller-controlled envelope sender is not supported. The managed sending service owns the return-path/bounce identity, so no caller can select an alternate envelope domain. The credential records the permitted service-owned envelope domain(s) and rejects a configuration that cannot map to one. |

Attachments, custom headers, `cc`/`bcc`, more recipients, and a larger body
are follow-on work. They need separate content retention, header injection,
recipient-fan-out, and abuse review; they must not appear as incidental
expansions of this endpoint.

The Email Sending binding is a second, static guard. Its configuration uses
the platform's documented sender/recipient restrictions wherever the fixed
binding configuration can express them. Product policy remains the
authoritative per-credential check because binding configuration cannot safely
represent a tenant's rotating application credentials at request time.

## Credential model and custody

A relay credential is a capability for exactly one tenant. It contains:

| Field                | Purpose                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Opaque credential ID | Non-secret lookup key, scoped to one tenant and never derived from a domain or account identifier                                              |
| Secret               | 256-bit random value, displayed once at creation and accepted only in the HTTPS `Authorization` header                                         |
| State                | `active`, `rotating`, `revoked`, or `expired`; only `active` and an unexpired rotating replacement can submit                                  |
| Sender policy        | Exact onboarded From domains plus explicit local-part rules; no arbitrary subdomain or display-name matching                                   |
| Envelope policy      | The permitted managed envelope/bounce domain mapping; no caller-selected `MAIL FROM` value in version one                                      |
| Recipient policy     | Exact recipient addresses and/or verified recipient domains, default-deny until configured                                                     |
| Quota policy         | Maximum requests, submitted messages, recipients, and bytes in a rolling interval; each value is at or below the product and platform ceilings |
| Lifecycle metadata   | Creation, expiry, last-use, revocation, rotation predecessor/successor, and a non-secret label                                                 |

The secret is generated with `crypto.getRandomValues`, shown once over the
authenticated dashboard, and is never written to logs, analytics, error
responses, audit exports, or support-facing UI. Durable storage contains an
HMAC of the complete presented secret, a short non-secret credential prefix,
and lifecycle/policy data. The HMAC key lives only in a dedicated Secrets
Store binding available to the internal relay-control Worker. Lookup by the
opaque ID is followed by a constant-time comparison; all unknown, malformed,
expired, and revoked credentials return the same authentication failure.

Rotation creates a new credential rather than changing a secret in place. The
operator may set a bounded overlap while both credentials are visible as
separate audit subjects; expiry or revocation stops the old one immediately.
There is a tenant-wide emergency revoke and a credential-level kill switch.
Tenant removal revokes every relay credential before any related state is
removed. A secret is not recoverable, and dashboard read APIs return policy
and lifecycle metadata only.

## Worker boundaries and enforcement point

The existing `app` Worker remains the human dashboard and Access-JWT-protected
control plane. It creates, rotates, revokes, and displays credentials only by
calling an internal service binding; it has no Email Sending binding and no
relay submission route.

Two new deployables keep the sending capability narrow:

```text
application
  -> relay Worker (HTTPS POST /v1/send; credential authentication and strict input bound)
     -> relay-control Worker (service binding; policy, HMAC verification,
        idempotency record, durable quota reservation, audit state)
     -> Email Sending binding (only after a grant is returned)

dashboard browser
  -> app Worker (Access JWT) -> relay-control Worker (service binding)
```

`relay` has one HTTPS route and no dashboard or anonymous public route. It
disables `workers.dev` and preview URLs, rejects every other method/path, has
an explicit request-size limit before JSON parsing, and authenticates in code
before it resolves tenant state or invokes any binding. It does not trust a
hostname-scoped Access policy: relay credentials are the request enforcement
mechanism. The new Worker carries the Email Sending binding because it is the
only component that can turn a successful policy grant into outbound mail.

`relay-control` has no HTTP API: its `fetch` handler always returns 404 and it
is reached only by service bindings from `app` and `relay`. It alone can read
the credential-HMAC secret, mutate credential state, reserve rate limits, and
write relay audit records. The service derives tenant, credential, and policy
from durable state; neither caller supplies a tenant ID, a platform account
ID, a sending-domain onboarding ID, a binding name, or a secret-store key.

Quota reservation must be atomic. KV is excluded because it has no compare and
swap. A Durable Object keyed by relay credential ID serialises rolling-window
quota decisions and idempotency admission; durable D1 records remain the
audit/system-of-record layer. The reservation happens before sending, and an
uncertain attempt consumes quota until an operator resolves it. Request-local
tenant and credential state stays in parameters, never module scope.

## Submission flow

1. `relay` accepts only `POST /v1/send` over HTTPS, enforces the 256 KiB
   ceiling, parses a closed JSON schema, and rejects duplicate or
   ambiguous address fields. It requires a caller-provided idempotency key.
2. It passes the parsed message shape and credential presentation to
   `relay-control`. That service authenticates the capability, checks tenant
   status, From/local-part and managed-envelope policy, recipient allowlist,
   content/recipient bounds, expiry, and quota.
3. `relay-control` writes one durable submission-attempt record and reserves
   quota under a unique `(credential_id, idempotency_key)` constraint. A
   repeated key returns that existing attempt; it never creates a second
   platform send.
4. Only an accepted grant permits `relay` to build the platform message. The
   product, not the caller, constructs any diagnostic/correlation header and
   invokes the Email Sending binding.
5. On an unambiguous binding result, `relay-control` stores the platform
   message ID, accepted recipients, permanent bounces if returned, and the
   terminal submission state. A binding error becomes `failed` with a safe
   error class. A timeout, isolate interruption, or lost response becomes
   `uncertain`; no automatic resend occurs.

The log stores message metadata needed for operations, not content: tenant,
credential ID, From domain, managed envelope domain, recipient count and
hashed recipient-domain set, byte count, idempotency-key digest, timestamps,
platform message ID where available, outcome, and failure/bounce class. Body,
subject, complete recipient addresses, and credential material do not enter
the log. Retention, export, and deletion rules must be frozen before launch;
they cannot be inherited from inbound-report archival because application mail
has a different privacy profile.

## Abuse controls and failure posture

| Risk or failure                    | Required control                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stolen credential                  | High-entropy one-time secret, HTTPS-header-only presentation, constant-time verification, expiry, bounded sender/recipient policy, rate limits, last-use telemetry, immediate revoke, and tenant-wide kill switch |
| Open-relay use                     | Default-deny recipient policy, exact sender rules, no arbitrary envelope, no raw MIME/headers, static binding restrictions, and no SMTP endpoint                                                                  |
| Quota race or retry amplification  | Per-credential Durable Object admission, idempotency key uniqueness, reserve before send, and `uncertain` rather than automatic resend                                                                            |
| Header injection or impersonation  | Structured builder only; no caller headers, BCC, Reply-To, raw MIME, or attachment filenames in version one; normalise and validate addresses before policy matching                                              |
| Platform-wide authority leak       | No platform API token in product storage or request flow; only the narrowly routed binding can submit after an internal grant                                                                                     |
| Credential enumeration             | Opaque IDs, uniform authentication failures, rate limits before expensive work, and no status lookup without the credential or dashboard authentication                                                           |
| Reputation or cost abuse           | Low conservative defaults, per-tenant aggregate ceiling, recipient and byte quotas, anomalous-use alerts, manual enablement for broader recipient domains, and a control-plane kill switch                        |
| Log loss after platform submission | Persist attempt before binding call; retain `uncertain` evidence and require human resolution rather than claiming delivery or retrying blindly                                                                   |
| Binding/configuration failure      | Fail closed before send. A missing binding, secret-store error, D1 error, rate-limiter error, or policy ambiguity is an explicit unavailable/configuration response, never a permit.                              |

The binding's successful `messageId` response is not evidence of DKIM or ARC
signing, receiver delivery, or DMARC alignment. Before any signing claim, an
ordinary authorised relay submission must be inspected at the receiving hop:
its preserved headers must show the relevant signing result for the exact
onboarded From domain. That delivery evidence is separate from the relay's
authorisation controls. The relay continues to enforce From, managed-envelope,
recipient, rate, and tenant policy before it invokes the binding.

## Send-log and aggregate-report join

DMARC aggregate reports do not contain a platform message ID, a custom
correlation header, or per-message recipient identity. Therefore this product
cannot honestly claim an exact message-to-report or credential-to-report join.
The design explicitly provides a **domain-and-period correlation**, not
delivery proof.

For each relay attempt, the durable send log records `tenant_id`, From domain,
managed envelope domain, submitted timestamp, credential ID, recipient count,
and outcome. A scheduled analytics projection groups submitted attempts by:

```text
tenant_id + From domain + UTC report period
```

It joins that grouping to tenant-scoped `report` and `dmarc_row` data where
the report period overlaps the send period and `dmarc_row.header_from` is the
same normalised From domain. Where available, the projection additionally
records whether an aligned DKIM result uses that sending domain. It presents:

- submitted and uncertain relay attempts and recipient counts;
- aggregate-reported message counts, policy disposition, and authentication
  outcomes for the same domain/period;
- report coverage state: not yet expected, no matching aggregate data,
  matching aggregate data, or late/incomplete coverage.

The UI must state that aggregate reporting is delayed, best-effort, and may
include mail from other applications using the same domain. It must never
attribute a DMARC row to one credential, label a report as delivery proof, or
equate aggregate count with accepted-recipient count. Platform bounce/delivery
responses stay attached to the send attempt; aggregate data supplies
domain-level authentication and policy context only.

## Primary-source evidence

- [Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/): the binding sends structured messages, returns a message ID, and enforces verified/onboarded senders.
- [Email Sending limits](https://developers.cloudflare.com/email-service/platform/limits/): current service limits, including the 5 MiB total-message limit. Recheck before implementation because platform quotas can change.
- [Recipient examples](https://developers.cloudflare.com/email-service/examples/email-sending/recipients/): the combined `to`/`cc`/`bcc` limit is 50 recipients.
- [Send-binding configuration](https://developers.cloudflare.com/email-service/configuration/send-bindings/): bindings can restrict allowed sender and recipient addresses; all senders must use onboarded Email Service domains.
- [SMTP prerequisites](https://developers.cloudflare.com/email-service/examples/email-sending/smtp/): SMTP uses an `Email Sending: Edit` API token and a sending domain on the same account; the token can send from any onboarded domain. This is why it is excluded from the product-facing design.
- [Email authentication](https://developers.cloudflare.com/email-service/concepts/email-authentication/): platform-managed email authentication records and signing context. It does not, by itself, prove that a particular binding submission was signed or delivered; preserve receiving-hop headers from an ordinary authorised submission before claiming that result.

## Follow-up implementation tasks

Implementation must not begin until these bounded tasks are accepted and the
new storage/service seams are frozen in the domain contract:

1. **Freeze relay storage and internal RPC contracts** — tenant-scoped
   credential, policy, send-attempt, and correlation-projection schema;
   Secrets Store names; retention; idempotency state machine; and service
   binding types.
2. **Implement relay-control credential lifecycle and quota admission** —
   one-time secret creation, HMAC verification, rotation/revocation, uniform
   failures, Durable Object rate accounting, and adversarial concurrency tests.
3. **Implement the relay HTTPS sender Worker** — closed request schema,
   input limits, structured binding message construction, idempotency
   outcomes, static binding restrictions, and no-SMTP boundary tests.
4. **Implement send-attempt observability and aggregate correlation** —
   privacy-minimised logs, status UI/API, period/domain projection, late-report
   handling, and wording tests that prevent delivery or per-credential
   attribution claims.
5. **Perform an adversarial launch review** — credential theft, open-relay,
   quota-race, duplicate-send, header-injection, cross-tenant, retention, and
   kill-switch scenarios, plus a live recheck of the platform limits and
   sending-domain eligibility.

No cloud configuration, sending domain, platform credential, or sending
binding is created by this design. Those are explicit implementation-time
authorisations.
