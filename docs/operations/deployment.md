# Deployment

How TrustHeader reaches production from a push to `main`, and what an operator running the checked-in
pipeline can and cannot rely on. The full first-time bootstrap — creating resources, provisioning
Access, onboarding Email Routing — is [self-hosting](../operators/self-hosting.md); this page covers the routine,
repeatable release path defined in `.github/workflows/ci.yml`.

## Pipeline shape

Two jobs. `gate` runs on every push. `deploy` runs only on push to `main`, after `gate` succeeds, and
only one deploy runs at a time (`concurrency: dmarc-reporties-production-deploy`,
`cancel-in-progress: false` — a second push waits rather than interrupting one already deploying).

### The gate job

`npm run gate` composes, in order: `types:check` (generated `worker-configuration.d.ts` is current),
`typecheck`, `lint`, the full test suite, `policy:check`, `db:migrate:check` (local D1 migration
apply), `build` (client assets), and `deploy:dry-run` (a `wrangler deploy --dry-run` preflight of
every Worker environment against the tracked, unresolved `wrangler.jsonc`). The gate job then
generates and checks dependency-and-licence evidence (`npm run release:evidence` /
`release:evidence:check`, backed by `scripts/release/dependency-evidence.mjs`) and uploads it as a
30-day build artifact. A gate failure anywhere in this chain blocks `deploy` from running at all.

### Configuration resolution

The tracked `wrangler.jsonc` deliberately omits the D1 database ID and KV namespace ID. The `deploy`
job's "Resolve deployment configuration" step runs `scripts/ci/resolve-config.mjs`, which reads
`D1_DATABASE_ID` and `KV_NAMESPACE_ID` from the CI secrets, validates each against a UUID or
namespace-ID pattern, and writes a fully resolved `wrangler.jsonc` to an ephemeral path outside the
repository (`$RUNNER_TEMP`). Every later step in the job operates on this resolved file, never on the
tracked one. See [configuration](configuration.md) for exactly what else this step strips or rewrites.

### Preflight before any deploy

Before touching production, the job dry-runs every one of the five Worker bundles
(`ingest`, `processor`, `report_auth_dns`, `app`, `public`) against the resolved configuration:

```sh
for worker_env in ingest processor report_auth_dns app public; do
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

### Routes and custom domains are not reconciled here

The workflow's own comment on the upload step states the constraint plainly: routes and custom
domains are already provisioned, and this routine release path uploads versions without reconciling
those zone-owned triggers. Provisioning or changing a route or custom domain is a bootstrap action —
see [self-hosting](../operators/self-hosting.md) — not something a code push does.

### Upload, then deploy — two phases

The workflow uploads a version for every environment first, extracting and validating each returned
version ID:

```sh
for worker_env in ingest processor report_auth_dns app public; do
  upload_output="$(npx wrangler versions upload --config "$RUNNER_TEMP/wrangler.resolved.json" --env "$worker_env" --tag "$GITHUB_SHA")"
  # ... extract and validate the printed "Worker Version ID", fail the job if it doesn't match
done
```

Only after every one of the five uploads has succeeded and produced a validated version ID does the
second loop deploy each version at 100 percent:

```sh
for worker_env in ingest processor report_auth_dns app public; do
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

## Cross-references

- Every secret and variable this pipeline resolves or requires: [operations/configuration.md](configuration.md).
- Telemetry emitted by the deployed Workers: [operations/observability.md](observability.md).
- First-time bootstrap this pipeline assumes has already happened: [operators/self-hosting.md](../operators/self-hosting.md).
