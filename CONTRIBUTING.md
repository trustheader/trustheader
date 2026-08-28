# Contributing to dmarc-reporties

Thank you for helping improve dmarc-reporties. The most useful bounded
contributions are assessment checks, synthetic fixtures for reporter deviations,
and sending-platform seeds. Please discuss a substantial change before starting
it so its interface and evidence requirements are clear.

Security vulnerabilities must follow [`SECURITY.md`](SECURITY.md), not a public
issue. When this repository is public and native private vulnerability reporting
is enabled, use the Security tab's **Report a vulnerability** flow. The policy
does not publish an email address or PGP fingerprint; encrypted reporting is
available on request through that private flow.

## Security, dependency, and reference-data changes

Keep dependency and reference-data changes reviewable. The release gate builds
exact-lockfile licence and advisory evidence, while the dataset policy rejects
unreviewed source, licence, acquisition, or redistribution changes. Read the
[dependency and licence audit](docs/legal/dependency-supply-chain-and-licence-audit.md)
and the [reference-data inventory](docs/data-sources/README.md) before changing
a package, Worker binding, or reference-data source. A dataset that lacks a
documented AGPL-compatible redistribution position must not be bundled.

The native security-reporting setting cannot be enabled while this repository
is private. Its future visibility-coupled boundary is documented in
[`docs/security/private-vulnerability-reporting.md`](docs/security/private-vulnerability-reporting.md);
do not treat that document as authority to change repository visibility or
provider settings.

## Development setup

You need Git and Node.js 24 or newer. From a clean checkout:

```sh
git clone https://github.com/m7kni/dmarc-reporties.git
cd dmarc-reporties
npm ci
npm run build
```

Run the baseline checks before changing code:

```sh
npm run typecheck
npm run lint
npm test
```

The unit tests do not need a Cloudflare account or production credentials.

### Run the application locally

The local harness starts the app, ingest, processor, and public Workers with
local-only bindings. It persists synthetic state under the ignored
`.wrangler/dx-state` directory.

Start the Workers in one terminal:

```sh
node scripts/dev/run-local.mjs
```

After all four are ready, apply the local migrations and load the synthetic
fixture in a second terminal:

```sh
node scripts/dev/seed.mjs
```

Send the reserved-domain email fixture through the local ingest Worker from a
third terminal:

```sh
node scripts/dev/trigger-email.mjs
```

For client development, keep the Workers running and start Vite in another
terminal:

```sh
npx vite dev
```

The local app deliberately rejects requests without a valid Access JWT. That is
the expected fail-closed result, not a setup failure. The local loop requires no
real monitored domain, account identifier, secret, DNS write, or remote binding.
Do not enable remote bindings for development.

## Add an assessment check

The frozen public check contract is `Check` and `Finding` in
[`src/shared/types.ts`](src/shared/types.ts). Do not widen that contract for one
check. Runtime inputs are narrowed through
[`src/assessment/context.ts`](src/assessment/context.ts), and registration uses
`defineCheck` from [`src/assessment/registry.ts`](src/assessment/registry.ts).

1. Add the implementation under `src/assessment/checks/<category>/`. A check is
   a default export from `defineCheck({ ... })`; pass an array of permanent check
   IDs as its second argument only when it has prerequisites.
2. Choose a permanent lower-case kebab-case ID prefixed by its category, such
   as the fictional `hygiene-example-signal`. The allowed categories are `spf`,
   `dkim`, `dmarc`, `mx`, `dnssec`, `tls`, `bimi`, `arc`, and `hygiene`.
3. Supply the user-facing `title`, `rationale`, `remediation`, and severity
   (`critical`, `warn`, or `info`). These fields also generate the check
   catalogue, so the rationale must justify the severity.
4. Narrow the unknown context with `narrowAssessmentContext`. Return a complete
   `Finding` whose `checkId` matches the permanent ID and whose status is one of
   `pass`, `fail`, `warn`, `info`, `skipped`, or `error`.
5. Treat an inconclusive lookup as `error` and a check that cannot run as
   `skipped`; neither is a pass. Do not infer that a DNS record is absent from a
   failed lookup.
6. For HTTP, use an injected context fetcher with `defaultFetch` from
   `src/shared/fetcher.ts` as its fallback. Never detach or store the bare global
   `fetch`; workerd rejects that call in production even though local tests can
   pass.
7. Add the module's static import and module-map entry in
   [`src/assessment/index.ts`](src/assessment/index.ts). That file is a shared
   integration seam, so coordinate its ownership when several checks are being
   developed in parallel.
8. Add focused tests under `test/assessment/checks/<category>/`. Use a fake
   resolver and reserved data such as `mail.example.invalid`, `192.0.2.10`, or
   `2001:db8::10`; tests must not depend on live DNS.

Run the focused test, registry and catalogue coverage, then the type checker:

```sh
npx vitest run test/assessment/checks/<category>/<check>.test.ts test/assessment/registry.test.ts test/assessment/catalogue.test.ts
npm run typecheck
```

Where a standard governs the check, fetch the current primary text before
implementing or citing it. Do not rely on a remembered RFC number.

## Add a reporter-deviation fixture

The tracked deviation corpus currently covers DMARC aggregate-report bodies
only. Its contract is documented in
[`test/fixtures/ingest/deviations/README.md`](test/fixtures/ingest/deviations/README.md),
and [`manifest.json`](test/fixtures/ingest/deviations/manifest.json) is the
machine-readable source of truth.

1. Confirm the deviation from durable primary-source issue history. Never copy
   a report from `report-inbox/` or a customer system into the repository.
2. Create a descriptively named fixture under
   `test/fixtures/ingest/deviations/`. Preserve the relevant legacy or current
   schema shape, including the current
   `urn:ietf:params:xml:ns:dmarc-2.0` namespace where applicable.
3. Use only synthetic values: domains below `example.invalid`, IPv4 addresses
   from `192.0.2.0/24`, `198.51.100.0/24`, or `203.0.113.0/24`, and IPv6
   addresses from `2001:db8::/32`. Do not include a real reporter name, address,
   report ID, tenant, hostname, or monitored domain.
4. Add the deviation ID to `requiredDeviationIds` and add one fixture entry to
   `manifest.json`. Use `observedInWild: true` and the existing generic
   `primary-source-issue-history` provenance shape. Use `duplicateGroup` only
   when a relationship spans fixtures.
5. Update the deviation-specific expectations in
   [`test/ingest/deviation-corpus.test.mjs`](test/ingest/deviation-corpus.test.mjs)
   when the parser must retain a particular warning or value.

Run the corpus test and type checker:

```sh
npx vitest run test/ingest/deviation-corpus.test.mjs
npm run typecheck
```

Ingest input is hostile. Parser changes must preserve the decompressed-size,
nesting-depth, and DOCTYPE/ENTITY limits and include an appropriate adversarial
case under `test/fixtures/ingest/adversarial/`.

## Extend the sending-platform seed list

The current list is `PLATFORM_SEEDS` in
[`src/enrichment/platform-seeds.ts`](src/enrichment/platform-seeds.ts). Its
shape is the `PlatformSeed` interface in
[`src/enrichment/sending-platforms.ts`](src/enrichment/sending-platforms.ts).

Each row is a contributed candidate, not attribution truth:

- use a stable kebab-case `key`, the platform's factual display name, and either
  `originating-platform` or `security-gateway`;
- set `confidence` to `candidate`;
- set `spfInclude` to the platform's authoritative mail SPF hostname, or `null`
  when customer SPF does not identify the platform;
- keep `generalInfrastructureRanges: 'excluded'`;
- leave `publishedRangeSource` as `null` unless the source explicitly publishes
  email-egress ranges and its licence permits redistribution; and
- record factual provenance and licence compatibility in `sourceMetadata`, and
  add the primary reference to the
  [data-source inventory](docs/data-sources/README.md).

For example, a synthetic candidate would use an SPF hostname such as
`spf.mail.example.invalid`; it must never use a range inferred from unrelated
general infrastructure.

Add targeted coverage in
[`test/enrichment/sending-platforms.test.ts`](test/enrichment/sending-platforms.test.ts)
and run:

```sh
npx vitest run test/enrichment/sending-platforms.test.ts
npm run typecheck
```

The current implementation can expand a seed through a supplied resolver and
can preserve the previous snapshot when a refresh is truncated. It does not yet
provide scheduled durable refresh, complete SPF macro evaluation, or a fully
wired runtime consumer. Adding a seed row alone therefore does not make live
source attribution available.

## Style, tests, and review

- Follow `.editorconfig`, Prettier, ESLint, and the TypeScript configuration.
  Format only the files you changed with `npx prettier --write <paths>`; avoid
  unrelated whole-tree rewrites.
- Write a failing test first for a bug fix, parser boundary, state machine,
  arithmetic, retry policy, permission check, or other branching logic with
  real room to be wrong. Documentation, comments, declarative configuration,
  dependency bumps, and non-branching wiring should be validated instead of
  receiving artificial tests.
- Run focused checks while working. Before review, run the proportionate final
  gate for the changed surface. Cross-cutting and release changes should pass
  `just ci`; the complete CI gate runs on every repository push.
- Discover tasks with `just --list`. The standard repository checks are
  `just typecheck`, `just lint`, `just test`, and `just deploy-dry-run`. The dry run validates all four
  Worker bundles but does not deploy or prove external DNS, mail routing,
  Access policy, or live SMTP behaviour.
- Keep changes focused, explain the evidence you ran, and call out anything not
  proven. Never include secrets, personal data, real monitored domains, report
  addresses, source IPs, account or zone identifiers, or content derived from
  `report-inbox/`.
- Do not hand-edit files under `backlog/`. Maintainers update the tracker through
  the Backlog CLI so task metadata and section boundaries remain intact.

For repositories owned by `m7kni`, maintainers run `coderabbit review --agent`
before committing changes to code, scripts, workflows, infrastructure as code,
exporters, or other branching logic. Findings at `critical` and `major` are
always resolved before commit; `minor`, `trivial` and `info` findings are judged
case by case on their impact in context, and any dismissal is recorded. The
review is intentionally skipped, with that skip reported, for documentation-only
changes, comments, changelogs, declarative configuration, CI YAML, dependency
bumps, and pure wiring without branching. Contributors are not expected to
install or authenticate the CLI; the maintainer performs this gate where it
applies.

All contributions are made under the repository's
[AGPL-3.0-only licence](LICENSE).
