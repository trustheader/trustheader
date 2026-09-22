# DMARC deviation corpus

This directory contains public-safe aggregate-report bodies for parser work. Each body is named in
[`manifest.json`](manifest.json), which is the machine-readable index and the source of truth for
coverage.

The examples preserve deviations documented in durable primary-source issue history. The manifest
records that provenance as the generic `primary-source-issue-history` category so the corpus remains
useful without naming a reporter, product, or vendor. `observedInWild` is deliberately explicit for
each entry.

All values are synthetic. Domains use `example.invalid`; IPv4 values use documentation ranges and
IPv6 values use `2001:db8::/32`. Do not add a real address, domain, report destination, account or
tenant identifier, or personal data.

The current schema uses the frozen `urn:ietf:params:xml:ns:dmarc-2.0` root namespace. Legacy
fixtures are intentionally unnamespaced. Keep both generations represented when a deviation can
occur in either form.

## Adding a deviation

1. Add a fixture body below this directory using a descriptive, stable filename.
2. Add one manifest entry with the deviation name, schema generation, expected shape, and generic
   provenance. Use a second entry and `duplicateGroup` when a cross-file relationship matters.
3. Keep the body free of credentials, personal data, real domains, and non-reserved addresses.
4. Run `npm test -- test/ingest/deviation-corpus.test.mjs` and `npm run typecheck`.

The corpus test runs every fixture through the production aggregate parser. It pins schema-generation
preservation and deviation-specific warning retention without claiming queue-consumer orchestration.
