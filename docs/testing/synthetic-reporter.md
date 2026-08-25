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

Four registrable domains, all on the same account and registrar, all DNSSEC-signed.

| Domain                  | Role                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reporter-a.example.invalid` | **Primary reporter.** Sends reports that should authenticate and align. Onboard for authenticated submission so it is signed automatically.                     |
| `reporter-b.example.invalid` | **Second reporter.** The negative case: an identity that is neither a subject nor the expected reporter, for producing reports that deliberately fail to align. |
| `lab.example.invalid`          | **Controlled subjects.** A clean slate, so every record on it is one we chose. Apex plus three subdomains.                                                      |
| `monitored.example.invalid`     | **Legacy subject.** A real domain with real accumulated configuration.                                                                                          |

### The controlled subjects on `lab.example.invalid`

| Name                   | Role                         |
| ---------------------- | ---------------------------- |
| `lab.example.invalid`         | Central ingest mode          |
| `perzone.lab.example.invalid` | Per-zone ingest mode, own MX |
| `broken.lab.example.invalid`  | Permanently misconfigured    |
| `clean.lab.example.invalid`   | Positive control             |

Give each subdomain its own explicit DMARC record. A subdomain without one inherits the apex's and
applies its subdomain policy, so a deliberate breakage is silently masked by a healthy parent and the
investigation blames the product for a fault in the fixture. Leave inheritance unconfigured only when
testing inheritance is the point.

### Why two reporters

Relaxed DMARC alignment matches on the organisational domain. One reporter can only ever produce
aligned reports about itself; distinguishing an aligned report from an unaligned one needs a second
identity that is unrelated to both the subject and the expected reporter. That distinction is the
entire substance of report-channel authenticity, and without it there is nothing to verify against.

Neither reporter may publish a reporting address pointing at this system. A report about a report is
a loop, and the failure-reporting RFC recommends rate limits for exactly that reason.

### Why the legacy subject is worth more than a fifth synthetic one

`monitored.example.invalid` was not built for this. It carries an SPF record with a soft-fail default, a
provider MX, a leftover site-verification record, and **no DMARC record at all**.

That is precisely what a new operator onboards: a domain with accumulated configuration nobody
remembers making, partially correct, with the one record this product exists to manage entirely
absent. A purpose-built domain cannot reproduce it, because anything designed as a test case reflects
what its designer already thought to test.

**Leave it as found.** Its value is that nobody chose its current state. Record what it publishes
before changing anything, and change it only to test a specific transition, never to tidy it.

It also sits directly under a country-code top-level domain that has a registrable second level in
common use. In the current DMARC contract, organisational-domain derivation follows RFC 9989's
bounded DNS tree walk. The public suffix list is retained only as comparison evidence; it does not
decide policy discovery. Nothing else in this set exercises a suffix of that shape.

## Registrable domains versus subdomains

**The reporters must be separately registrable.** Relaxed alignment matches on the organisational
domain, so a reporter that is a subdomain of a subject is aligned with it whatever is published,
leaving no way to produce a genuinely unaligned report.

**The controlled subjects are subdomains, and that adds coverage rather than saving money at its
expense.** DMARC discovery walks up to the organisational domain, so subdomain inheritance and the
subdomain policy become testable — that is what most real estates look like and nothing else here
covers it. SPF does not inherit, MTA-STS and TLS-RPT resolve per label, and per-zone mode only needs
its own MX, so nothing is compromised by the choice. The external authorisation requirement still
triggers correctly, because the contract compares labels and a subject subdomain is still neither
equal to nor a subdomain of the reporting domain.

One accepted consequence: `clean` and `broken` share an organisational domain. Every current check is
a per-label lookup so it does not bite today, but a future check reasoning at organisational-domain
level would make them interact. Registering a second subjects domain is the fix if that ever happens.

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
