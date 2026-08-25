# Hosted SPF product-zone authority — owner decision brief

## Status

**Decision required.** This is a public-safe decision brief, not an authority
grant and not an implementation authorisation. Until an owner records the
selected option, hosted SPF remains designed only. No zone, credential, DNSSEC
or DNS-record change is authorised by this document.

## Decision needed

Choose who owns the product-controlled authoritative DNS zone for hosted SPF,
its availability and DNSSEC posture, and the narrowly scoped control-plane
authority. The chosen arrangement must serve records below the fixed
`_spf.<product-zone>` suffix; it must not rely on an HTTP Worker to answer DNS.

The owner must also name the operational role accountable for:

- registrar and DNSSEC-chain changes;
- zone availability and authoritative plus independent-recursive monitoring;
- creation, rotation, revocation and emergency disablement of the DNS API
  credential; and
- approval of the first mail-path rollout.

## Options

### 1. Dedicated product authoritative zone, single-provider operation

Create or designate one product-only authoritative zone. It contains only the
fixed hosted-SPF suffix and operational records strictly needed to run that
zone; it does not host dashboard, inbound-mail, customer, or other product
records. Use the authoritative provider's zone-scoped DNS-edit credential only
inside the non-HTTP hosted-SPF DNS control capability. That capability derives
the exact TXT name and type from durable state and rejects every other target.

Enable DNSSEC for the zone, publish its DS record through the registrar, and
verify the complete chain before a hosted include is offered. The named
product-infrastructure owner is on call for authoritative and independent
recursive freshness checks, the desired-versus-active revision alarm, and the
emergency response. Rotation uses a replacement credential with the same
single-zone scope, a read and controlled reconciliation proof, then revocation
of the predecessor. Emergency disablement revokes the credential and freezes
new reconciliations while retaining the last known-good TXT RR.

**Blast radius:** the credential can alter DNS records in the dedicated zone,
not in the reporting, dashboard, ingest, or customer zones. Because provider
token scope is a zone rather than a record-prefix boundary, the fixed suffix
and TXT-only restriction remain mandatory application controls.

**Recommendation:** choose this option. It makes the provider permission's
smallest usable boundary match a zone that has no unrelated records, preserves
the existing non-HTTP control-plane design, and keeps a DNS-control incident
out of the product's other mail paths.

### 2. Reuse an existing product zone

Use a zone that already serves another product surface, with a zone-scoped
DNS-edit credential and the same in-service suffix/type checks.

**Blast radius:** a credential or reconciliation defect can affect every DNS
record in that existing zone, including unrelated mail, web, and operational
records. It also couples hosted-SPF availability and DNSSEC/registrar work to
an existing service's incident and change windows.

**Recommendation:** do not select this unless the owner explicitly accepts
that wider blast radius and records why a dedicated zone is infeasible. It
does not meet the intended least-privilege posture merely because the
application refuses non-SPF names.

### 3. Dedicated product zone with multi-provider authoritative DNS

Use the dedicated-zone boundary from option 1, but operate an explicit
primary/secondary or multi-provider authoritative DNS arrangement. Assign a
single operational owner for synchronization, DNSSEC signer/DS coordination,
and recovery exercises.

**Blast radius:** DNS-record mutations stay within the dedicated zone, while
availability and correctness risk expands to transfer lag, provider divergence,
and multi-signer DNSSEC coordination. This has a larger operational and
procurement commitment than option 1.

**Recommendation:** select only when the owner has a stated availability
requirement that a single-provider zone cannot satisfy and accepts the added
operational ownership. Do not infer that requirement from an SPF feature
request.

### 4. Decline hosted SPF for now

Do not establish a product authoritative zone or DNS control capability.

**Blast radius:** no new DNS-control or mail-path blast radius. The product
cannot offer hosted SPF; the existing assessment and remediation guidance stay
unchanged.

**Recommendation:** use this option if no accountable operational owner can
accept option 1's DNSSEC, monitoring, rotation, and incident duties.

## Platform evidence

- Cloudflare API-token policies can select a single zone as their resource
  boundary; DNS permissions are zone permissions. This proves zone isolation,
  not a record-name or suffix restriction. See [Create tokens via
  API](https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/)
  and [API token
  permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/).
- Cloudflare DNSSEC activation signs the zone and produces DS data that must be
  added at the registrar. A rollback removes the DS first and keeps signing
  enabled until the parent DS TTL expires. See [DNSSEC
  documentation](https://developers.cloudflare.com/dns/dnssec/).
- Cloudflare documents primary and secondary zone-transfer arrangements for
  multi-provider availability, with the associated synchronization burden. See
  [DNS zone transfers](https://developers.cloudflare.com/dns/zone-setups/zone-transfers/).
- The hosted-SPF serving design is already frozen as a DNS-only TXT RR in a
  product-controlled authoritative zone, reconciled by an isolated non-HTTP
  capability. See [hosted SPF design](../design/hosted-spf.md).

## No-answer behaviour and unpark boundary

If there is no recorded owner decision, do not create a zone, register or
change DNSSEC, create or rotate a DNS credential, change DNS records, amend the
domain contract, or begin `MSS-0264.02` or `MSS-0264.03`. `MSS-0264.02` remains
parked as a dependency boundary despite any tracker label or parent status.

The precise unpark boundary is a public-safe owner record that selects one
option, names the accountable operational role, confirms the product-zone
boundary and DNSSEC posture, and grants only the implementation authority
needed to define the corresponding non-HTTP control capability. The follow-on
contract task may then freeze data shapes and safety rules; it still does not
authorise a live DNS mutation.

## Copy-paste decision response

```text
Hosted SPF zone authority: Option <1|2|3|4>. Accountable operational role: <role>. Product-zone boundary: <dedicated zone|existing zone|none>. DNSSEC posture: <enabled and DS managed|not applicable>. I authorise: <decision record only|contract freeze only>; no live DNS mutation is authorised by this response.
```
