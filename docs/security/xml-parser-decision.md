---
kind: design
reader: contributor
design_status: built
---

# XML parser dependency decision

This page records a design. For how it works today, see
[Hostile input handling](../ingest/hostile-input.md).

Decision date: 2026-08-20.

Keep `saxes` 6.0.0 deliberately for now. The package is ISC-licensed, streaming,
strict about XML well-formedness, small, and already exercised by the aggregate,
deviation, and adversarial ingest corpus. Version 6.0.0 was published on
2021-11-07; the 2022-05-17 date sometimes shown for it is registry metadata
modification, not a later release. The upstream repository is archived and its
maintainer has said it is no longer maintained, so this decision does not treat
upstream response as a safety control.

No current vulnerability signal was found on 2026-08-20: the GitHub Advisory
Database and OSV returned no advisory affecting `saxes` 6.0.0, and
`npm audit --omit=dev` reported zero production vulnerabilities. Absence from
those indexes is evidence for the present decision, not a guarantee about future
defects.

## Why the hostile-input controls do not depend on the parser

- `src/ingest/decode/hardening.ts` rejects DOCTYPE and ENTITY declarations.
- `src/ingest/decode/xml.ts` calls that guard before constructing a
  `SaxesParser`.
- `src/ingest/decode/unwrap.ts` enforces the container-depth and expanded-size
  ceilings before further gzip or ZIP expansion. It has no XML-parser
  dependency.
- Both mailed ingest and direct archive processing unwrap the payload before
  report classification or aggregate XML parsing.

The adversarial corpus covers entity expansion and over-deep containers, and
the direct queue-consumer tests cover an entity-bearing payload. XML element
depth is a separate limit that intentionally uses streaming open-tag callbacks;
the pre-parser contract applies to container depth.

One integration coverage gap remains explicit: there is no direct
queue-consumer test for an over-deep nested container. That does not change the
ordering proof above, but it is useful defence against a future caller bypass.

## Mandatory reversal triggers

Replace, pin and patch, or maintain an emergency fork immediately when any of
these becomes true:

1. A reachable security or correctness defect is reported in `saxes` or
   `xmlchars` and no prompt upstream fix is available.
2. A Worker or toolchain incompatibility appears, or the dependency fails the
   aggregate, deviation, or adversarial corpus.
3. A maintained streaming candidate demonstrates strict XML and namespace
   parity, incremental chunk consumption, bounded-memory operation, Workers
   compatibility, and full field-level parity across the existing corpus.

A replacement must remain streaming rather than DOM-based. Licence
compatibility, Workers bundling, hostile-input limits, and field parity are
release gates, not follow-up work.

## Evidence sources

- Package and publication metadata: <https://www.npmjs.com/package/saxes>
- Archived upstream and maintenance statement:
  <https://github.com/lddubeau/saxes/issues/143#issuecomment-2416410271>
- ISC licence: <https://github.com/lddubeau/saxes/blob/master/LICENSE>
- GitHub Advisory Database: <https://github.com/advisories>
- OSV: <https://osv.dev/>
