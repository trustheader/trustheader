---
kind: design
reader: contributor
design_status: proposed
---

# Relay provider reconciliation boundary

This page records a design. For how it works today, see
[Secure relay](../operators/secure-relay.md).

## Status and scope

This is a design-only boundary for the historical relay submission whose
provider result is uncertain. It authorises no provider query, resend, relay
activation, credential change, or configuration change.

The historical D1 attempt proves that product admission happened before the
binding call. It does not retain a provider message ID or a provider-accepted
idempotency key. The current relay boundary deliberately preserves that
uncertainty: an ambiguous binding error leaves the attempt `accepted` in D1
and returns `delivery-uncertain`; it does not rewrite it to a terminal
failure. That is the correct at-most-once posture.

Migration `0063` preserves the documented provider `messageId` for future
successful binding calls. It is nullable by design, so every pre-migration row
and every attempt without a successful terminal completion remains `NULL`.
This closes only a future evidence-loss gap. A provider message identifier is
not a caller-supplied idempotency key, and adding the column creates neither a
lookup operation nor historical evidence.

## What the current provider interface proves

The documented Email Sending Workers binding resolves `send()` with a
`messageId` when it succeeds. Its documented interface has no
caller-supplied idempotency-key parameter and no documented lookup that maps a
submission to an authoritative accepted/not-accepted state. A failed or lost
binding response therefore does not prove that the provider failed to accept
the message.

The product's credential idempotency and D1 reservation do not close that
gap: they prevent another product admission, not another provider acceptance
after a response is lost. A provider delivery result is also not a substitute
for provider acceptance. The relevant question before any retry is whether
the provider created an accepted or queued submission at all.

## Exact provider capability required

The required capability is an **account- and binding-scoped submission
reconciliation contract**. It must provide both of these operations, with the
stated guarantees:

1. `submit(submissionKey, immutablePayloadDigest, message)` accepts an opaque
   product-generated `submissionKey` before the provider may accept the
   message. The provider durably binds the key to the account, sending binding,
   and immutable payload digest. Repeating the exact key and digest returns the
   original result and never creates another provider submission. Reusing the
   key with a different digest is rejected without sending.
2. `lookup(submissionKey)` returns one authoritative, durable reconciliation state:
   `not-accepted`, `accepted`, or `unknown`.
   - `not-accepted` is a provider guarantee that this keyed submission created
     no accepted, queued, or deliverable message and cannot later become one.
   - `accepted` includes the provider submission/message identifier and means
     no resend is permitted.
   - `unknown` is non-terminal and has exactly the same product consequence as
     `delivery-uncertain`: retain the reservation and do not resend.

The key must be opaque, high-entropy, tenant-bound in product storage, and
unreadable across accounts or bindings. The lookup must be available to the
narrow Email Sending binding (or an equivalently narrow provider capability),
not by introducing an account-wide sending token into product storage. The
provider must document its retention period and consistency semantics; it must
retain terminal state for the whole supported manual-resolution window.

For the **historical** send, a future `submissionKey` facility alone is not
sufficient: no such key was supplied or stored before that call. Retrying it
is safe only if the provider can issue an authenticated, authoritative
`not-accepted` attestation for that exact historical invocation, using a
provider correlation identifier that can be unambiguously joined to the
existing attempt. A timestamp window, From domain, recipient shape, content
shape, or the absence of a visible delivery is not an unambiguous join and is
not acceptable evidence. If the provider cannot make that exact join, this
attempt remains permanently `delivery-uncertain` and is never retried.

## Testable unpark boundary

MSS-0313 may leave its parked state only when both a provider contract and a
non-production conformance exercise demonstrate all of the following:

1. A submitted key whose product-side response is deliberately discarded is
   reconciled as `accepted`; a second submit with that key returns the original
   provider identity and produces no second provider submission.
2. A provider-rejected key reconciles as `not-accepted`; only that terminal
   state permits a new send decision, and the product records the attestation
   before it makes that decision.
3. A lookup timeout, unavailable result, malformed response, or `unknown`
   leaves the product attempt uncertain and consumes its reservation; none may
   fall through to resend.
4. A different payload with the same key is refused before sending, and a
   tenant or binding cannot query another tenant's key or learn whether it
   exists.
5. For the old uncertain attempt specifically, the provider supplies the
   exact-invocation `not-accepted` attestation above. Without it, the new
   future-send contract proves only future behaviour and does not authorise a
   retry of the historical submission.

Evidence layer for this document: design plus current primary documentation
retrieval. It is not live provider reconciliation evidence, and it does not
close the sent-mail acceptance criterion. In particular, the documented
successful `messageId` result does not establish DKIM or ARC signing, receiver
delivery, or the domain-and-period aggregate-report join. Those require a
separately authorised ordinary submission and preserved receiving-hop and
stored-projection evidence.

## Historical-attempt decision procedure

The old attempt has no provider message identifier, provider correlation
identifier, idempotency-key digest, or immutable-payload digest. That absence
is decisive. Root must not search by time window, sender, recipient shape,
destination hash, mailbox visibility, bounce visibility, or aggregate-report
rows and then treat a non-match as non-acceptance.

Use this closed decision table if a provider later offers reconciliation:

| Provider evidence | Product decision |
| --- | --- |
| Authenticated exact-invocation `accepted` | Persist the attestation; no resend |
| Authenticated exact-invocation `not-accepted`, joined by a correlation identifier already stored for that invocation | Persist the attestation; a separately authorised new-send decision may be considered, but no automatic retry |
| `unknown`, unavailable, timeout, malformed, or not durably persisted | Keep `delivery-uncertain`; no resend |
| Time-window, address, destination-hash, delivery, bounce, mailbox, or aggregate-report inference | Insufficient evidence; no resend |

For the historical attempt, the required stored correlation identifier does
not exist. Unless the provider can authenticate and join the exact old
invocation without an invented product-side key, the only valid result is
permanent `delivery-uncertain`. No current root query or send can change that.

Future reconciliation work needs a separately reviewed provider contract and
a reserved migration identifier before it adds a submission key, immutable
payload digest, attestation, or lookup state. Do not overload
`provider_message_id` with any of those meanings.

## Sources consulted

- Cloudflare, [Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
  — documented `SendEmail.send()` shape and successful `messageId` result.
- Cloudflare, [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)
  — documented send result categories; no reconciliation lookup was found in
  the current API material consulted for this boundary.
- `docs/design/secure-relay.md` — the project rule that uncertain sends are
  retained and never automatically resent.
