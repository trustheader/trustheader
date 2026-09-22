# Deployment

How TrustHeader reaches production from a push to `main`, and what an operator running the checked-in
pipeline can and cannot rely on. The full first-time bootstrap — creating resources, provisioning
Access, onboarding Email Routing — is [self-hosting](../operators/self-hosting.md); this page covers the routine,
repeatable release path defined in `.github/workflows/ci.yml`.

## Pipeline shape

Two jobs. `gate` runs on every push. `deploy` runs only on push to `main`, after `gate` succeeds, and
only one staging deploy runs at a time (`concurrency: dmarc-reporties-staging-deploy`,
`cancel-in-progress: false` — a second push waits rather than interrupting one already deploying).

### The gate job

`just check` composes, in order: `fmt-check`, `lint`, `gen-check` (generated
`worker-configuration.d.ts` is current), `typecheck`, the full test suite, `policy-check`, and
`build` (client assets). The gate job then runs `just migrate-check` (a local D1 migration apply)
and `just deploy-dry-run` (a `wrangler deploy --dry-run` preflight of every Worker environment)
against its staging-resolved configuration. It then generates and checks dependency-and-licence
evidence through `just release-evidence` / `just release-evidence-check` (backed by
`scripts/release/dependency-evidence.mjs`) and uploads it as a 30-day build artifact. A gate failure
anywhere in this chain blocks `deploy` from running at all.

### Configuration resolution

The tracked `wrangler.jsonc` deliberately omits the D1 database ID and KV namespace ID. The `deploy`
job's "Resolve deployment configuration" step runs `scripts/ci/resolve-config.mjs`, which reads
`D1_DATABASE_ID` and `KV_NAMESPACE_ID` from the CI secrets, validates each against a UUID or
namespace-ID pattern, and writes a fully resolved `wrangler.jsonc` to an ephemeral path outside the
repository (`$RUNNER_TEMP`). Every later step in the job operates on this resolved file, never on the
tracked one. See [configuration](configuration.md) for exactly what else this step strips or rewrites.

### Preflight before any deploy

Before touching staging, the job dry-runs every one of the seven Worker bundles
(`ingest`, `processor`, `report_auth_dns`, `app`, `mcp`, `public`) against the resolved configuration:

```sh
for worker_env in ingest processor report_auth_dns app mcp public; do
  npx wrangler deploy --dry-run --config "$RUNNER_TEMP/wrangler.resolved.json" --env "$worker_env"
done
```

The recorded reason is explicit in the workflow: cross-Worker deploys are not atomic, so a
configuration or build failure discovered in a later Worker must never follow deploys that already
succeeded for earlier ones. Validating every bundle first turns a would-be partial production deploy
into a preflight failure instead.

### Database migrations

Migrations apply next, against the resolved configuration and the `processor` environment, which owns
the D1 migration directory:

```sh
npx wrangler d1 migrations apply DB --remote --config "$RUNNER_TEMP/wrangler.resolved.json" --env processor
```

This runs before any Worker version is uploaded or deployed, so new code and its schema requirements
land together rather than a new Worker version briefly running against an old schema.

### Reconcile routes, custom domains and cron triggers

Version upload/deploy does not apply routes, custom domains or cron triggers. After all versions are
active, the workflow therefore runs `wrangler triggers deploy` for every environment from the
resolved absolute configuration, then reads the deployed sets back from the platform API and fails
if any differs from tracked configuration. This makes a tracked trigger change part of the routine
deployment rather than leaving it as undeployed intent.

### Upload, then deploy — two phases

The workflow uploads a version for every environment first, extracting and validating each returned
version ID:

```sh
for worker_env in ingest processor report_auth_dns app mcp public; do
  upload_output="$(npx wrangler versions upload --config "$RUNNER_TEMP/wrangler.resolved.json" --env "$worker_env" --tag "$GITHUB_SHA")"
  # ... extract and validate the printed "Worker Version ID", fail the job if it doesn't match
done
```

The route-less SMTP probe is different: Containers require `wrangler deploy` to build and publish
the image and roll out its instance. A version upload does not update a Container image. CI deploys
that Worker first with the current commit as its version tag and an immediate single-instance
rollout. Only after every one of the six ordinary uploads has succeeded and produced a validated
version ID does the second loop deploy each ordinary version at 100 percent:

```sh
for worker_env in ingest processor report_auth_dns app mcp public; do
  npx wrangler versions deploy --config "$RUNNER_TEMP/wrangler.resolved.json" --env "$worker_env" --version-id "$version_id" --percentage 100 --yes
done
```

Splitting upload from deploy means a failure partway through the upload loop — a bad bundle for the
fourth environment, say — never triggers even a partial deploy: nothing has been made live yet. Only
once every environment has a validated, uploaded version does the pipeline start making any of them
live, and each version is tagged with the exact commit SHA that produced it.

### Authenticated post-deploy smoke

`scripts/ci/authenticated-smoke.mjs` makes one authenticated request to `/api/v1/domains` on the
deployed origin, using a Cloudflare Access service token (`CF_ACCESS_CLIENT_ID` /
`CF_ACCESS_CLIENT_SECRET`) against the base URL and allowed origin the workflow supplies. It fails
the job if the deployed `app` Worker cannot serve one real authenticated API call.

### Waiting for the origin to serve the new build

`scripts/ci/await-deployed-assets.mjs` polls the deployed origin for up to three minutes, checking
that every asset path referenced by the just-built `dist/client/index.html` is actually being served.
The recorded reason: a Worker deploy returns before every edge location is serving the new assets, so
a browser suite started immediately afterward can load a stale HTML entry point, request a chunk that
no longer exists, and report a route as broken when nothing is actually wrong. This step makes that
race observable and fails loudly on a timeout instead of letting the suite guess.

### Deployed browser suite

Only after the asset-freshness wait passes does the workflow install a Playwright/Chromium runtime and
run `npm run test:e2e:deployed` against the live deployed origin, authenticated through the same
Access service-token headers as the smoke step.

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
