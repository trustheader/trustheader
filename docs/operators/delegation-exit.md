---
kind: guide
reader: user
---

# Leaving delegated mail-security hosting

The exit bundle lets an operator restore direct control of the DMARC, MTA-STS,
and TLS-RPT records without a support request or a provider-specific migration
tool. It is an export and procedure, not a DNS or hosting action: downloading
it changes nothing.

Use the **Exit and portability** item for the selected domain. Its pure
navigation projection is `/domains/<domain>/exit`; the application integration
must expose that item wherever domain management is available.

## What to export

Download and retain one exit bundle before starting. It contains:

- the exact direct TXT records for the domain;
- the complete MTA-STS replacement configuration: policy ID, mode, maximum
  age, MX patterns, published timestamp, HTTPS policy URL, canonical policy
  body, matching policy-ID TXT record, certificate hostname, and the explicit
  requirement for a trusted certificate;
- the append-only DMARC, MTA-STS policy, and TLS-RPT change history; and
- the ordered procedure below.

Store the export with the successor service or operational records. It is
sufficient to complete the exit even if this service is unavailable afterwards.
It deliberately contains no provider credentials or DNS write capability.

For a fictional `customer.example.invalid` domain, the direct records have
these shapes:

| Purpose | Name                                  | Type  | Value source                                          |
| ------- | ------------------------------------- | ----- | ----------------------------------------------------- |
| DMARC   | `_dmarc.customer.example.invalid`     | `TXT` | The exported `v=DMARC1; ...` record, unchanged.       |
| MTA-STS | `_mta-sts.customer.example.invalid`   | `TXT` | `v=STSv1; id=<exported-policy-id>`                    |
| TLS-RPT | `_smtp._tls.customer.example.invalid` | `TXT` | The exported `v=TLSRPTv1; rua=...` record, unchanged. |

The MTA-STS policy ID is restricted to the protocol's 1–32 alphanumeric form.
The direct policy endpoint is always
`https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt`. For the
fictional enforced policy above, the export carries this exact policy body:

```text
version: STSv1
mode: enforce
mx: mx1.customer.example.invalid
max_age: 86400
```

The serialized export uses CRLF line endings and includes the final CRLF. Serve
the exported bytes rather than recreating the policy from the structured
fields. The exported `_mta-sts` TXT record must retain the same ID as the
exported policy configuration. The HTTPS endpoint must present a publicly
trusted, unexpired certificate valid for the exported literal
`mta-sts.customer.example.invalid` hostname; a self-signed certificate is not
an exit-ready replacement.

## No-cooperation exit procedure

Perform these in order. The operator controls the DNS zone and the replacement
policy host; no later step needs this service to act.

1. Download and save the exit bundle outside this service.
2. Configure the replacement host to serve the exported MTA-STS policy at the
   literal `mta-sts.<customer-domain>` HTTPS endpoint. Serve the exported body
   without a redirect and present a publicly trusted, unexpired certificate
   valid for that literal hostname.
3. In the customer-controlled DNS zone, publish the three exported TXT records
   exactly as supplied. Preserve the DMARC and TLS-RPT values rather than
   recreating them from memory.
4. Read the TXT records back from DNS and fetch the direct MTA-STS policy URL.
   Confirm that the policy body, policy ID, and TLS certificate are the
   exported/current values.
5. Only after those checks succeed, remove the prior delegation or hosted
   routing from the customer-owned zone and replacement infrastructure.
6. Retain the export and its change history as the record of the transition.

If direct policy serving or certificate issuance is not ready, stop before
step 3. Replacing delegation before the direct endpoint works can make MTA-STS
policy retrieval fail for senders.

## Verification checklist

- `_dmarc.<domain>` has the exported TXT value.
- `_mta-sts.<domain>` has `v=STSv1; id=<exported-policy-id>`.
- `_smtp._tls.<domain>` has the exported TLS-RPT TXT value.
- `https://mta-sts.<domain>/.well-known/mta-sts.txt` serves the retained policy
  body byte-for-byte without a redirect.
- The policy ID in that retained configuration exactly matches the ID in the
  `_mta-sts` TXT value.
- The HTTPS endpoint presents a publicly trusted, unexpired certificate valid
  for `mta-sts.<domain>`.
- The replacement's operational history includes the exported change records.

No automatic DNS lookup, certificate issuance, hostname change, policy update,
or deletion occurs while generating this bundle. Verification is an operator
action against the successor DNS and policy service.

## Standards references

- [RFC 9989: DMARC core](https://www.rfc-editor.org/rfc/rfc9989.html)
- [RFC 8461: MTA-STS](https://www.rfc-editor.org/rfc/rfc8461.html)
- [RFC 8460: SMTP TLS Reporting](https://www.rfc-editor.org/rfc/rfc8460.html)
