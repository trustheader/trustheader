# Per-zone Email Routing as an alternative ingest mode

## Decision

`central` remains the default ingest mode. It is the portable choice: a monitored domain can publish a reporting address on the deployment's reporting domain even when the monitored domain uses DNS elsewhere.

`per-zone` is an alternative for a monitored domain that is on Cloudflare DNS in an account controlled by the operator. It receives aggregate-report mail at that monitored domain and uses the same processing path as central delivery. It is not an automatic fallback, and the application must never imply that selecting it configures mail delivery by itself.

All examples below use reserved names only:

- monitored policy domain: `policy.example`
- deployment reporting domain: `reports.example`
- central report address: `<48-hex-token>@reports.example`
- per-zone report address: `reports@policy.example`

## Prerequisites

Per-zone mode is available only when all of these are true before the operator relies on the published `rua` value:

1. `policy.example` is a Cloudflare DNS zone in an account the operator controls.
2. Email Routing is enabled for that zone, including the provider-managed MX records required to receive mail.
3. An Email Routing rule for `reports@policy.example` delivers to this deployment's ingest Worker. Any rule or catch-all must be narrowly scoped enough that unrelated mail is not collected as report input.
4. The application has an active `per-zone-domain` address-directory entry whose key is exactly `policy.example`.
5. The operator updates the existing DMARC record's `rua` value to `mailto:reports@policy.example`, preserving every unrelated tag and the published policy.

The prerequisite is ownership and control of the DNS zone, not merely the ability to edit a DMARC TXT record. A customer-controlled resolver or a third-party DNS host is insufficient because the receiving MX and Email Routing rule are zone operations.

Central routing needs the deployment's reporting-domain Email Routing setup instead. It uses a unique 192-bit token in the local part and can therefore distinguish domains before a receiver's report enters the durable directory. When the central reporting destination is outside the policy domain's organizational domain, the deployment also needs the DMARC external-destination authorization TXT record in the reporting zone. Per-zone delivery is addressed at the policy domain itself, so that external-destination authorization is not needed for the per-zone address.

## Shared downstream identity and pipeline

The entry address changes; attribution and processing do not.

```text
central
  <token>@reports.example
    -> { kind: 'central-token', reportToken: <token>, recipientDomain: 'reports.example' }

per-zone
  reports@policy.example
    -> { kind: 'per-zone-domain', reportToken: null, recipientDomain: 'policy.example' }

both
  -> immutable raw archive
  -> queue pointer plus recipient identity
  -> durable ingest-address directory
  -> { tenantId, policyDomain, ingestMode }
  -> decode, hardening, parser, evidence, detail storage and analytics
```

The email handler only parses the SMTP envelope recipient; it does not claim a tenant. The Queue consumer performs the durable lookup. This keeps an unavailable directory retryable and keeps unknown, inactive, removed, and ambiguous routing outcomes explicit rather than guessing an owner.

The address directory enforces the corresponding pairs:

| Ingest mode | Address kind      | Directory key                      |
| ----------- | ----------------- | ---------------------------------- |
| `central`   | `central-token`   | the normalized 48-hex report token |
| `per-zone`  | `per-zone-domain` | the normalized policy domain       |

Active entries are globally unique for their address kind. A collision is an explicit ambiguity, never a first-row-wins attribution decision.

## Operator flow and UI wording

The domain form starts with **Central routing** selected. Its explanation should say:

> Uses a unique address at the deployment reporting domain. Choose this when the monitored domain is not a Cloudflare DNS zone you control, or when you do not want to operate inbound mail there.

The alternate card is **Per-domain routing**. Its explanation should say:

> Uses `reports@your-domain.example`. Available only when this domain is a Cloudflare DNS zone in an account you control and Email Routing sends that address to this deployment. Selecting it does not create the Email Routing rule or MX records.

The comparison disclosure should make the trade-off observable, not promotional:

| Question                           | Central routing                                                         | Per-domain routing                                                   |
| ---------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Where does report mail land?       | The deployment reporting domain                                         | The monitored domain                                                 |
| What must the operator control?    | The deployment reporting zone                                           | The monitored domain's Cloudflare DNS zone and inbound Email Routing |
| External-destination authorization | Required when the central destination is externally authorized by DMARC | Not required for the local per-zone address                          |
| Downstream processing              | Shared                                                                  | Shared                                                               |

The create form must not claim that a per-zone domain is ready until the required Email Routing configuration has been verified. The current preview-before-apply interaction remains required for every mode change: show current and resulting report addresses, the exact DMARC record diff, and an acknowledgement that the published destination changes before enabling Apply.

## Lifecycle seams

### Create

1. Validate the policy domain and requested mode. If the client does not send a mode, use `central`.
2. Generate and persist the report token even for per-zone mode; it is durable continuity data and is reused if the domain returns to central routing.
3. In one durable operation, create the monitored-domain row and its active address-directory row.
4. For central mode, publish or present the central `rua` and, when necessary, the reporting-zone external-authorization record.
5. For per-zone mode, present the local `rua` plus the Email Routing/MX prerequisite checklist. The platform must not say those account-side resources were created unless it has actually verified them.
6. Capture DNS status and show guidance only after the durable row exists.

### Change mode

Changing modes changes the report address. The preview must compare the old and new `rua` destination, retain the report token, and require an explicit acknowledgement. The lifecycle must preserve the old routing identity as inactive or removed according to its intended retirement state, create or reactivate the new identity atomically, and avoid silently attributing mail addressed to a retired destination.

The operator should update and verify the DNS/Email Routing prerequisites before treating the new address as live. Reports can continue to arrive at the old published address during DNS propagation; the product must surface that outcome as unresolvable or inactive rather than attribute it to the new mode.

### Deactivate, reactivate, remove

Deactivation marks the active directory identity inactive. Reactivation restores the identity for the selected mode. Removal tombstones every identity for that tenant and policy domain before deleting the monitored-domain row. Neither action deletes already-ingested reports, assessment history, or archive retention records.

## Current implementation evidence and gaps

Implemented, verified by source and focused tests:

- `monitored_domain.ingest_mode` and `ingest_address` model both modes; the migration constrains the valid mode/kind/key pairs and active-address uniqueness.
- The recipient parser produces the two frozen `IngestRecipientIdentity` shapes, and the directory resolves both to the same `{ tenantId, policyDomain, ingestMode }` result.
- The processor-facing resolver treats directory unavailability as retryable and preserves inactive, removed, unknown, and ambiguous outcomes.
- The existing client defaults its radio selection to `central`, renders both choices, and provides an accessible comparison disclosure.
- The API previews mode changes and requires acknowledgement before applying an address change.

Not implemented or not proven:

1. The email Worker currently rejects every recipient outside `REPORTING_DOMAIN` before archive or queue work. That makes the documented `reports@policy.example` entry address unreachable, even though the later identity and directory layers support it.
2. The domain-create API currently requires `ingestMode` in the request body; it does not supply a server-side `central` default for callers that omit it.
3. No application contract verifies that a requested per-zone domain is a controlled Cloudflare DNS zone with Email Routing/MX and a route to the ingest Worker. The UI says the operator must operate inbound mail, but it does not establish the prerequisite.
4. No end-to-end test proves a per-zone Email Routing recipient reaches archive, Queue, durable directory resolution, and the reports surface. Existing tests prove only the identity and directory portions.
5. No runtime should mutate Email Routing rules, DNS, or account settings as a side effect of a mode selection until an explicit, separately authorized integration owns that operation.

## Required integration work

1. **Ingest Worker owner:** replace the single reporting-namespace gate with a fail-closed admission design that accepts either the central reporting namespace or a per-zone recipient only after a safe, local classification. It must still archive, enqueue, and carry the exact recipient identity in the same order; it must not query D1 in `email()`.
2. **Domain/API owner:** default omitted create-mode input to `central`, while preserving explicit `per-zone`; expose a typed prerequisite/verification state rather than inferring zone control from the domain spelling.
3. **Cloud integration owner:** define the explicit authorization and verification path for Cloudflare DNS, Email Routing, MX, and the rule delivering `reports@policy.example` to the ingest Worker. This task authorizes no cloud mutation.
4. **Test owner:** add an applied-schema plus controlled routing proof covering create, mode change, inactive/removal tombstones, and receipt through both address shapes. Use only synthetic reserved domains and payloads.

## Verification record

The following read-only checks are the evidence for this design:

- `test/ingest/edge-addressing.test.ts` resolves central token and per-zone recipient forms to the same downstream identity result.
- `test/ingest/address-directory.test.ts` covers central and per-zone directory resolution, collision ambiguity, tombstones, and unavailable storage.
- `test/client/domain-management.test.js` asserts central is selected by default and both operator-facing choices/disclosure paths render.
- `test/workers/ingest-edge.test.ts` proves the current Worker rejects an address outside `REPORTING_DOMAIN` before archival or queueing; this is the precise entry-boundary gap above.
