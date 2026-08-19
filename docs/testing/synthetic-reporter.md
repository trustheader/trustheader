# Synthetic reporter harness — domain plan

Purpose-built test domains, held only for this harness. They are named openly in this repository
because they exist to be reproduced by anyone self-hosting, carry nothing sensitive, and are not part
of any real mail estate.

**Never reuse one of these for anything real.** They are permanently public and are deliberately
misconfigured in places.

## Why dedicated domains

A real domain's DMARC policy is whatever its operator needs it to be, and the reports it receives are
whatever receivers happen to send. Neither can be varied to test a case. A domain held only for
testing can publish any policy, any failure-reporting option and any reporting address, change them
in seconds, and be deliberately broken without consequence.

## Roles

Five domains. Four is workable; the fifth is the positive control and is the cheapest useful one to
add, because a suite with only a broken case cannot tell a regression from correct pessimism.

| Role                | Purpose                                                | Notes                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **reporter**        | The synthetic reporter's identity. Sends every report. | Must be separate from every subject, or aligned and deliberately unaligned senders cannot be distinguished and report authenticity stays untestable. Onboard for authenticated submission so reports are signed automatically. |
| **subject-central** | Monitored in central ingest mode.                      | Exercises the external authorisation record, since the reporting domain is neither equal to nor a subdomain of it.                                                                                                             |
| **subject-perzone** | Monitored in per-zone ingest mode.                     | Needs its own inbound mail. This is the only environment in which per-zone addressing can be developed at all.                                                                                                                 |
| **subject-broken**  | Permanently misconfigured.                             | A stable negative case for the assessment engine that nobody will accidentally fix. Vary what is broken over time; keep at least one thing broken always.                                                                      |
| **subject-clean**   | Permanently well-configured.                           | The positive control. A stable case that should score at the top, so a scoring regression shows up as this domain dropping rather than as nobody noticing.                                                                     |

## What each needs published

**reporter** — SPF, DKIM and DMARC so its own mail authenticates, because report streams should be
DMARC-aligned. **It must not publish a reporting address pointing at this system.** A report about a
report is a loop, and the failure-reporting RFC recommends rate limits for exactly that reason.

**subject-central** — a DMARC record whose reporting addresses name this system, and the external
authorisation record in the reporting domain's zone. Vary the policy and the failure-reporting
options freely; that variation is the point.

**subject-perzone** — as above, plus its own MX, since per-zone mode places the report address at the
monitored domain rather than at the reporting domain.

**subject-broken** — pick from: no SPF, an SPF record exceeding the lookup limit, a DMARC record with
a syntax error, two DMARC records published at once (which the current RFC requires receivers to
discard entirely), a revoked DKIM selector, an MTA-STS policy that disagrees with the published MX.

**subject-clean** — everything correct and kept that way.

## Registrable domains versus subdomains

**Two registrations cover all five roles**, and using subdomains for the subjects adds coverage
rather than saving money at the cost of it.

| Domain | Role |
|---|---|
| `<reporter>` — registrable | reporter |
| `<subjects>` apex — registrable | subject-central |
| `perzone.<subjects>` | subject-perzone |
| `broken.<subjects>` | subject-broken |
| `clean.<subjects>` | subject-clean |

**The reporter must be separately registrable.** Relaxed DMARC alignment matches on the
organisational domain, so a reporter that is a subdomain of a subject is organisationally aligned
with it no matter what is published. There would then be no way to produce a genuinely unaligned
report, which is the whole substance of report-authenticity testing.

**The subjects being subdomains exercises paths a registrable domain never reaches.** DMARC discovery
walks up to the organisational domain, so a subdomain with no record of its own inherits the parent's
and applies its subdomain policy — that inheritance is what most real estates look like and nothing
here tests it today. It also puts the public-suffix organisational-domain derivation under real use
rather than leaving it exercised only by apex domains. SPF does not inherit, MTA-STS and TLS-RPT
resolve per label, and per-zone mode only needs its own MX, so nothing else is compromised by the
choice. The external authorisation requirement still triggers correctly, because the contract
compares labels and a subject subdomain is still neither equal to nor a subdomain of the reporting
domain.

**Give every subject subdomain its own explicit DMARC record.** A subdomain without one inherits the
apex's, so a deliberately broken subject is silently masked by a healthy parent, and the resulting
investigation blames the product for a fault in the fixture. Leave inheritance unconfigured only when
testing inheritance is the point, at which stage it becomes an extra scenario rather than a trap.

## Registration

Any registrar; DNS on the same platform as the rest, so records can be published through the API the
product already uses rather than by hand. Cheap top-level domains are fine — nothing here depends on
which one, and these domains send no mail anyone else receives.

**Set both registrations to auto-renew.** An expired test domain stops resolving, and every check
against it then reports a missing record. That failure is indistinguishable from a genuine product
defect at first glance, and it arrives without any signal identifying the registration as the
cause.

## Send routes

Three, selectable per run, because they test different things:

- **Authenticated submission** — the convenient default. Signs automatically, so reports arrive
  aligned. Implicit TLS on the submission port only; the sending domain must be onboarded first.
- **Third-party relay** — sends from somewhere that is not the receiving platform, which is the
  honest fidelity case for what a real reporter looks like arriving.
- **Direct delivery** — no third party in the path. This is the route for adversarial payloads: a
  commercial relay decompresses and scans attachments itself, so a compression bomb can choke its
  scanners, and being flagged for that is an operational problem rather than a moral one.
