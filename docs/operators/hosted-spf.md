---
kind: explanation
reader: user
---

# Hosted SPF

Hosted SPF keeps the list of your approved sending addresses in a record that TrustHeader publishes,
so you do not edit your own SPF record each time those addresses change. This page says what it
changes, what it never touches and how to leave.

## What changes in your DNS

Your domain keeps its own SPF record and its final `all` term. TrustHeader proposes one extra
`include` immediately before `all`:

```text
v=spf1 <existing terms> <final-all>
v=spf1 <existing terms> include:<opaque-id>._spf.<reporting-domain> <final-all>
```

You review the proposal and publish it in your DNS zone yourself. TrustHeader never changes your
zone. The hosted target is a TXT record in the reporting zone that holds only `ip4` and `ip6` terms
followed by `-all`. The label is random, but the address ranges in the record are public.

A proposal is refused when the result would not be safe: more than one SPF record, a `redirect`, no
single final `all`, or an evaluation that could exceed the SPF lookup limits or cannot be followed
completely.

## Publishing and refresh

Open **Hosted SPF** for the domain. In automatic mode TrustHeader resolves provider address ranges
and refreshes the hosted record once a day. Select **Preview automatic hosted target** to review the
hosted TXT value, the current and proposed domain SPF records, and the available lookup and size
information. The preview does not publish DNS. Select **Confirm and publish hosted target** to
publish the hosted TXT record, then publish the proposed domain SPF record in your own zone. If
publication reports that the preview is out of date, refresh the preview before publishing.
A manual target keeps the ranges you set.

A change stays pending until the exact value is read back from the authoritative service and from an
independent resolver. If that fails, the last known-good record stays active. The record has a TTL of
300 seconds, but a cache can keep a removed address for longer.

## Leaving

Exit is staged. TrustHeader gives you a standalone record to publish in place of the `include`, stops
further edits and keeps the hosted target for at least 30 days. Publish the replacement and check it
before the hosted target is removed. For an active target, select **Stage hosted SPF exit** and
confirm. The page shows the portable record and the earliest cleanup date; automatic refreshes are
also frozen during the staged exit.

## What an operator must configure

The feature needs the `report_auth_dns` Worker with `REPORT_AUTH_DNS_TOKEN` and
`REPORT_AUTH_ZONE_ID`. See [Self-hosting](self-hosting.md#6-set-worker-secrets). Without it the page
reports that publication is unavailable.
