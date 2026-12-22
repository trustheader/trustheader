# TrustHeader documentation

TrustHeader is an email-security reporting and posture platform. It receives DMARC aggregate
reports, DMARC failure reports and SMTP TLS reports, assesses a domain's DNS posture, and hosts
MTA-STS policy files. It runs on Cloudflare Workers.

This site is the engineering and operations reference. It is written from the source, and it
distinguishes what is built from what is designed — a page that cannot establish a behaviour says so
rather than describing an intention.

The product is TrustHeader; the repository keeps the load-bearing name `dmarc-reporties`.

## Start here

| If you want to | Read |
|---|---|
| Understand how the whole thing fits together | [Architecture](architecture/overview.md) |
| Follow a report from arrival to storage | [Data flow](architecture/data-flow.md) |
| Review the security model | [Security boundaries](architecture/security-boundaries.md) |
| Run the platform | [Self-hosting](operators/self-hosting.md) and [Configuration reference](operations/configuration.md) |
| Fix something that is broken now | [Runbooks](runbooks/ingest-not-producing-reports.md) |
| Call the API | [Application API](api/README.md) |

## What this platform is for

An operator publishing a DMARC policy receives reports from participating mailbox providers
describing what they saw. Those reports are XML or JSON, arrive compressed, in volume, from
arbitrary senders, and are individually unreadable. TrustHeader turns them into a history that can be
queried, and pairs that passive evidence with an active assessment of the domain's published DNS
records.

Two commitments shape everything else.

**A skipped check is never a pass.** The assessment engine distinguishes `pass` from `skipped`
deliberately. A check that could not run — no DNSSEC deployed, no known selectors, no MX to resolve —
is excluded from both the numerator and the denominator of the score. Conflating them would inflate
the grade dishonestly, and a domain-security tool that overstates a customer's posture is worse than
no tool at all. See [How assessment works](assessment/how-it-works.md).

**Reports are observations, not proof of absence.** Aggregate reports describe what participating
reporters observed. Silence does not prove a domain is healthy, that mail was delivered, or that a
certificate is trusted everywhere. The product is built to say what it knows and to be explicit about
what it does not.

## Two things worth knowing before you read further

**Every ingested payload is hostile input.** The report ingest address is published in DNS, anyone
can mail it anything, and there is no authentication on that address. The size, depth, entity and
cardinality limits described in [Hostile input handling](ingest/hostile-input.md) are mandatory
rather than defence in depth — a parsing path that bypasses them is a remote denial of service.

**The public and authenticated Workers never converge.** Hosted policy files and the TLS report
endpoint must be reachable by anonymous third-party mail infrastructure. The dashboard must not be
reachable at all. They are separate deployables so that mixing them is impossible rather than merely
discouraged. See [Security boundaries](architecture/security-boundaries.md).

## How to read a status badge

Pages mark behaviour so a reader never has to guess whether something is live:

- <span class="status-implemented">Implemented</span> — the code path exists, is wired, and is reachable.
- <span class="status-planned">Planned</span> — designed or specified, with no implementation, or an implementation
  nothing calls.
- <span class="status-disabled">Disabled by default</span> — implemented, but off until an operator changes a named
  configuration key.

Anything a page could not establish from source is called out as unproven, with what was checked.

## Licence

TrustHeader is licensed under the GNU Affero General Public License, version 3. AGPL-3.0 covers
network use as well as redistribution: anyone hosting a modified version for users must make the
corresponding source and build configuration available to those users. The authenticated application
carries a source-offer surface for that purpose.

Bundled reference data carries its own licensing constraints, recorded per dataset in
[Reference datasets](data-sources/README.md).
