# Deployment

How TrustHeader reaches production from a release on `main`, and what an operator running the checked-in
pipeline can and cannot rely on. The full first-time bootstrap — creating resources, provisioning
Access, onboarding Email Routing — is [self-hosting](../operators/self-hosting.md); this page covers the routine,
repeatable CI and release path defined in `.github/workflows/ci.yml` and `.github/workflows/release.yml`.

## Pipeline shape

Two workflows. `.github/workflows/ci.yml` runs on every pull request and push to `main` and gates on
`ci-success`. `.github/workflows/release.yml` runs after `CI` completes successfully on `main`:
`immutable-release` creates or verifies an immutable release tag on a merged release-please pull
request, `release-please` maintains the release pull request, and `production-deploy` promotes that
exact released commit to production under `concurrency: dmarc-reporties-production-deploy`
(`queue: max` — a second release waits rather than interrupting one already deploying).

### The CI gate

`just check` composes, in order: `fmt-check`, `lint`, `gen-check` (generated
`worker-configuration.d.ts` is current), `typecheck`, `policy-check`, the full test suite, and
`build` (client assets). The heavy CI job then runs `just migrate-check` (a local D1 migration apply
from zero), `scripts/ci/selector-history-headroom.mjs` and `scripts/ci/measure-d1-rows-read.mjs` /
`scripts/ci/d1-rows-read-budget.mjs` (against a scaled ephemeral local Miniflare D1), and
`just deploy-dry-run` (a `wrangler deploy --dry-run` preflight of all nine Worker environments) using
synthetic placeholder identifiers and no cloud credentials. It then generates and checks
dependency-and-licence evidence through `just release-evidence` / `just release-evidence-check`
(backed by `scripts/release/dependency-evidence.mjs`) and uploads it as a 30-day build artifact. A
gate failure anywhere in this chain blocks `ci-success` and prevents `release.yml` from running.

### Configuration resolution

Tracked `wrangler.jsonc` carries canonical `prd-trustheader*` resource names with synthetic
placeholder identifiers and `.example.invalid` hostnames. During local preflight,
`scripts/ci/resolve-config.mjs --preflight` resolves relative paths to absolute paths and injects
synthetic placeholder IDs into an ephemeral file outside the repository (`$RUNNER_TEMP`). During a
production release, `resolve-config.mjs --deployment-environment production` reads
`DEPLOYMENT_PROTECTED_CONFIG` from the `release` GitHub environment, injects live D1, KV, Secrets
Store, rate-limit and hostname values, and `scripts/ci/prepare-production-config.mjs` validates the
result and emits `wrangler.production.json` and `wrangler.bootstrap.json` under `$RUNNER_TEMP`. Every
later step in the job operates on those resolved files, never on tracked `wrangler.jsonc`. See
[configuration](configuration.md) for what else this step validates or strips.

### Preflight before any deploy

Before touching Cloudflare, `production-deploy` dry-runs all nine Worker bundles (`smtp_probe`,
`ingest`, `processor`, `report_auth_dns`, `app`, `mcp`, `public`, `relay_control`, `relay`) against
`$RUNNER_TEMP/wrangler.production.json`:

```sh
for worker_env in smtp_probe ingest processor report_auth_dns app mcp public relay_control relay; do
  npx wrangler deploy --dry-run --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env "$worker_env"
done
```

The recorded reason is explicit in the workflow: cross-Worker deploys are not atomic, so a
configuration or build failure discovered in a later Worker must never follow deploys that already
succeeded for earlier ones. Validating every bundle first turns a would-be partial production deploy
into a preflight failure instead.

### Database migrations

Before applying migrations to live production D1, `production-deploy` exports the database to
`$RUNNER_TEMP/production-before.sql`, proves it restores cleanly into
`$RUNNER_TEMP/restore-proof.sqlite` (`PRAGMA integrity_check` and `PRAGMA foreign_key_check`), and
runs `scripts/ci/rehearse-migrations.mjs` to apply every pending migration against a disposable copy
of that snapshot. Only after that rehearsal passes do migrations apply remotely through the
`processor` environment:

```sh
npx wrangler d1 migrations apply DB --remote --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.production.json" --env processor
```

This runs before any Worker version is uploaded or deployed, so new code and its schema requirements
land together rather than a new Worker version briefly running against an old schema.

### Reconcile routes, custom domains and cron triggers

Version upload/deploy does not attach custom domains or apply routes and cron triggers. After all
versions are active, the workflow attaches declared custom domains through
`scripts/ci/attach-custom-domains.mjs`, runs `wrangler triggers deploy` for every environment from
`$RUNNER_TEMP/wrangler.production.json`, then reads the deployed sets back from the platform API
through `scripts/ci/verify-deployed-triggers.mjs` and fails if any differs from configuration.

### Upload, then deploy — two phases

The route-less SMTP probe is deployed first with `wrangler deploy --strict --containers-rollout
immediate` because Containers require `wrangler deploy` to build and roll out their image. Any new
Durable Object class migration is applied next under `scripts/ci/verify-class-migrations.mjs`. The
workflow then uploads all eight ordinary Workers (`relay_control`, `ingest`, `processor`,
`report_auth_dns`, `public`, `relay`, plus `app` and `mcp` with ephemeral mode-`0600` secret files
cleaned up by an `EXIT` trap), validates every returned version ID, and only then deploys all eight
uploaded versions at 100 percent in dependency order. Each version is tagged with the exact released
commit SHA.

### Authenticated smoke, public readiness and asset freshness

After deploying all Workers and triggers, `production-deploy` runs:

1. `scripts/ci/authenticated-smoke.mjs` — one authenticated `GET /api/v1/domains` against the
   resolved production app origin using the `release` environment's Cloudflare Access service token
   (`CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`);
2. `scripts/ci/verify-public-production-readiness.mjs` — control-plane, authoritative/recursive DNS,
   and anonymous HTTPS `/v1/tls` contract checks on the public Worker's custom domain;
3. `scripts/ci/await-deployed-assets.mjs` — polls the deployed app origin for up to three minutes
   until every asset path referenced by `dist/client/index.html` is served live.

Only after all three pass does the workflow publish `final-production-deployment-status`.

## What CI deliberately does not do

Zone, route, Access-application, and custom-domain provisioning are attended bootstrap steps performed
once by an operator, documented in [self-hosting](../operators/self-hosting.md) — not something the pipeline
reconciles on every push. Runtime secrets (see [configuration](configuration.md) for the full list) are
set out of band with `wrangler secret put` against each Worker directly; none of them pass through
GitHub Actions. The practical consequence: a first deploy of a fresh Worker through this pipeline comes
up with its secrets unset, and the application fails closed (for example, the `app` Worker refuses
every request) until an operator sets them.

## Rollback

The pipeline gives you versioned uploads: every Worker version is tagged with the triggering commit's
SHA (`--tag "$GITHUB_SHA"`), and `wrangler versions deploy` can in principle redeploy any earlier
uploaded version by its version ID. Beyond that, the repository does not provide a rollback script or
a documented rollback procedure — there is no `scripts/ci/rollback.mjs` or equivalent. Recovering a
previous Worker version means locating its version ID (for example with `wrangler versions list` for
the affected environment) and redeploying it by hand for each Worker that needs it.

D1 migrations are strictly forward: `migrations/README.md` states that migration numbers are immutable
and that the only sanctioned repair path is a new, additive forward migration, or restoring a verified
backup for a populated database. There is no automated down-migration. Treat a bad release as
something you roll forward from, not back through, unless you have already taken and verified a D1
backup.

## Versioned releases and self-host upgrades

Versioned releases are created from Conventional Commits by
[`release-please`](https://github.com/googleapis/release-please). The release workflow maintains a
release pull request on `main`; merging it creates a `vX.Y.Z` tag, updates `package.json` and the
generated `CHANGELOG.md`, and creates a GitHub Release. The first release is `v0.1.0`.

The GitHub Release body has an additional **Database migrations included** section. The workflow
fills it with the immutable `migrations/*.sql` files changed since the previous release; for the
first release it lists every migration present at the tag. That list is the release's migration
inventory, not a claim that every installation has already applied it. An installation applies the
listed files, and any other pending files, through Wrangler against its own D1 database.

### Supported upgrade path

Upgrade a self-hosted installation from a release tag, never from an arbitrary moving branch:

1. Select the target `vX.Y.Z` tag and read its GitHub Release notes, including the migration
   inventory. Keep a record of the current Worker version IDs and the current release tag.
2. Back up D1 and confirm that the R2 archive is intact. Do not start an upgrade without a verified
   recovery point.
3. Check out the target tag in a clean working tree, install its locked dependencies with `just setup`,
   and run `just check`. Resolve the operator's private D1 and KV identifiers to a temporary
   Wrangler configuration with `scripts/ci/resolve-config.mjs`; do not put those identifiers in the
   repository.
4. Preflight each Worker against the resolved configuration:

   ```sh
   for worker_env in ingest processor report_auth_dns app mcp public; do
     npx wrangler deploy --dry-run \
       --config "$SELF_HOST_CONFIG" \
       --env "$worker_env"
   done
   ```

5. Apply D1 migrations through the `processor` environment before uploading new Worker versions:

   ```sh
   npx wrangler d1 migrations apply DB \
     --remote \
     --config "$SELF_HOST_CONFIG" \
     --env processor
   npx wrangler d1 migrations list DB \
     --remote \
     --config "$SELF_HOST_CONFIG" \
     --env processor
   ```

   The second command must report no unapplied migration files. Do not enable a feature or deploy a
   Worker that expects a schema until this check is clean.
6. Preflight all seven environments. Build and deploy `smtp_probe` with `wrangler deploy`, then
   upload the other six and deploy them in dependency order: `processor`, `report_auth_dns`,
   `ingest`, `public`, `app`, then `mcp`. Use the upload/deploy sequence described above when the
   installation is already bootstrapped. Then
   apply and verify routes, custom domains and cron triggers for every environment before smoke
   testing.
7. Run the authenticated smoke check, wait for the deployed assets, and exercise the relevant
   operator workflow. Re-check anonymous policy and TLS-report endpoints whenever the public Worker
   changed. Record the deployed Worker version IDs, migration output and verification results with
   the release tag.

The migration order is the numeric filename order. Migration numbers are immutable and migrations
are forward-only. A migration failure must stop the upgrade; repair it with a new additive migration
or restore the verified backup, never by editing an applied migration or applying files out of order.

### Rollback boundary

If code is bad but the schema is compatible, redeploy the previously recorded Worker version IDs.
There is no automated down-migration. If the target release applied a schema change, keep that
migration applied and repair forward, or restore the verified backup and then deploy a compatible
version. Do not roll back code across a migration solely because the release tag is older.

## Cross-references

- Every secret and variable this pipeline resolves or requires: [operations/configuration.md](configuration.md).
- Telemetry emitted by the deployed Workers: [operations/observability.md](observability.md).
- First-time bootstrap this pipeline assumes has already happened: [operators/self-hosting.md](../operators/self-hosting.md).
