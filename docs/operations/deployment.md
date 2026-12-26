---
kind: guide
reader: operator
---

# Deployment

How a commit on `main` becomes a release, and how an operator's deployment workflow takes that
release to production. The full first-time bootstrap — creating resources, provisioning
Access, onboarding Email Routing — is [self-hosting](../operators/self-hosting.md); this page covers the routine,
repeatable path. CI and the release are defined here, in `.github/workflows/ci.yml` and
`.github/workflows/release.yml`. The deployment is not: this public repository holds no deployment
credential, environment or production value. The project's own production is deployed from a private
operations repository, whose `production-deploy` job runs the scripts in `scripts/ci/` and
`scripts/release/` from a checkout of the release. Other operators can follow the same steps by hand
or from their own private repository.

## Pipeline shape

`.github/workflows/ci.yml` runs on every pull request and push to `main` and gates on
`ci-success`. `.github/workflows/release.yml` runs after `CI` completes successfully on `main`:
`immutable-release` creates or verifies an immutable release tag on a merged release-please pull
request, and `release-please` maintains the release pull request. Neither deploys anything.

An operator then starts `production-deploy` with a release tag. It checks that the tag, the release
target and a successful `ci-success` agree on one commit, and deploys that commit. One deployment runs
at a time: a second waits rather than interrupting the first.

### The CI gate

`just check` composes, in order: `fmt-check`, `lint`, `gen-check` (generated
`worker-configuration.d.ts` is current), `typecheck`, `policy-check`, `spec-check`, the full test suite, and
`build` (client assets). The tests apply every D1 migration from zero to a local
database. The heavy CI job then runs `scripts/ci/selector-history-headroom.mjs` and `scripts/ci/measure-d1-rows-read.mjs` /
`scripts/ci/d1-rows-read-budget.mjs` (against a scaled ephemeral local Miniflare D1), and
`just deploy-dry-run` (a `wrangler deploy --dry-run` preflight of all nine Worker environments) using
synthetic placeholder identifiers and no cloud credentials. It then generates and checks
dependency-and-licence evidence through `just release-evidence` / `just release-evidence-check`
(backed by `scripts/release/dependency-evidence.mjs`) and uploads it as a 30-day build artefact. A
gate failure anywhere in this chain blocks `ci-success` and prevents release creation.

### Verify release evidence

The release job copies the original evidence from the CI run for the tagged commit to the
GitHub release. Download `release-dependency-evidence.json` and `release-dependency-evidence.json.sha256`
from that release. In a clean checkout of the tag, put both files beside `package-lock.json` and run:

```sh
sha256sum -c release-dependency-evidence.json.sha256
jq -r '.lockfile.sha256' release-dependency-evidence.json
sha256sum package-lock.json
```

The first command must report `OK`. The next two must show the same hash. If either check fails,
do not rely on the record. Check that both downloads and the checkout belong to the same release.
The checksum detects corruption, not who published the files. The audit describes dependencies at
`generatedAt`, not their current security status.

### Configuration resolution

Tracked `wrangler.jsonc` carries canonical `prd-trustheader*` resource names with synthetic
placeholder identifiers and `.example.invalid` hostnames. During local preflight,
`scripts/ci/resolve-config.mjs --preflight` resolves relative paths to absolute paths and injects
synthetic placeholder IDs into an ephemeral file outside the repository (`$RUNNER_TEMP`). During a
production deployment, `resolve-config.mjs --deployment-environment production` reads
`DEPLOYMENT_PROTECTED_CONFIG` from the operations repository's `release` environment, injects live D1, KV, Secrets
Store, rate-limit and hostname values, and `scripts/ci/prepare-production-config.mjs` validates the
result and emits `wrangler.production.json` and `wrangler.bootstrap.json` under `$RUNNER_TEMP`. Every
later step in the job operates on those resolved files, never on tracked `wrangler.jsonc`. Outside
preflight, resolution refuses an all-zero identifier or `.invalid` hostname that is still in place.
`OTLP_EXPORT_ENDPOINT` is one of those: set it in your own copy of `wrangler.jsonc` before resolving. See
[configuration](configuration.md) for what else this step validates or strips.

### Migrate notification email destinations before the next release

Add `sendEmailAllowedDestinationAddresses` at the top level of the existing
`DEPLOYMENT_PROTECTED_CONFIG` JSON. Keep the other fields intact. Use a non-empty array
of verified recipient addresses shared by `app` and `processor`, or an object with both
`app` and `processor` keys, each holding its own non-empty array. This setting leaves
`relay` unchanged.

Update the `release` environment secret and its same-named rollback variable from the
same private JSON. Use the updated JSON for manual production resolution too. Keep
recipients out of the repository and logs. If either Worker lacks a list, production
resolution stops before writing the file. The tracked `.invalid` address is for
credential-free preflight only.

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
Durable Object class migration is applied next under the
class-migration guard of the operations repository. The
workflow records pre-release active Worker versions with `scripts/release/canary-deploy.mjs snapshot`,
uploads the ordinary Workers (`relay_control`, `ingest`, `processor`, `report_auth_dns`, `relay`,
plus `app` and `mcp` with ephemeral mode-`0600` secret files cleaned up by an `EXIT` trap), validates
every returned version ID, and ramps them through `scripts/release/canary-deploy.mjs ramp` at 10
percent with automated rollback before promoting to 100 percent in dependency order. Each version is
tagged with the exact released commit SHA.

#### Version affinity for the asset-bearing `app` Worker

Because `app` serves both HTML and hashed `/assets/*` bundles, splitting live browser traffic across
two versions without edge version affinity causes asset skew. Before enabling a live 10 percent
split on `app`, `verifyWorkerVersionAffinity` in `scripts/release/canary-deploy.mjs` reads the
`http_request_late_transform` entrypoint ruleset on each `app` custom-domain zone and requires:

- an enabled `rewrite` rule whose filter covers the whole hostname (`http.host eq "<app-host>"` or
  `true`), not a path-restricted predicate, with no later enabled rule on that hostname clobbering or
  removing the header;
- `action_parameters.headers["Cloudflare-Workers-Version-Key"]` with `operation: "set"` and a
  dynamic `expression` built strictly from browser-stable cookie or client-IP fields (`http.cookie`,
  `http.request.cookies["<name>"][0]`, or `ip.src`) wrapped in pure deterministic functions such as
  `coalesce`, `concat`, `to_string`, `regex_replace`, `substring`, `lower`, `upper`, `len`, `cidr`,
  `sha256`, `encode_base64`, or `url_decode` (for example,
  `coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src))`);
- `Zone Rulesets: Read` permission on the release `CLOUDFLARE_API_TOKEN` for the `app` zone.

Request-specific expressions (such as `http.request.uri.path`, `http.request.headers[...]`, or
`cf.ray_id`, standalone or mixed with a cookie or IP), static values, missing rules, and `403`
ruleset reads all fall back conservatively to a 0 percent override-targeted canary on `app` while
still splitting the non-asset Workers at 10 percent.

A new deployment takes a few seconds to reach every edge location, and until it does, a
[version override](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)
is ignored. Before it samples the pinned version, the ramp therefore repeats the pinned asset probe
every five seconds, for about a minute, while the page lacks the built assets. Any other failure is
not retried. `smoke.assetProbeSummary.attempts` in the ramp report shows how many tries it took.

### Authenticated smoke, public readiness, asset freshness and browser smoke

After deploying all Workers and triggers, `production-deploy` runs:

1. `scripts/ci/authenticated-smoke.mjs` — one authenticated `GET /api/v1/domains` against the
   resolved production app origin using the `release` environment's Cloudflare Access service token
   (`CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`);
2. `scripts/ci/verify-public-production-readiness.mjs` — control-plane, authoritative/recursive DNS,
   and anonymous HTTPS `/v1/tls` contract checks on the public Worker's custom domain;
3. `scripts/ci/await-deployed-assets.mjs` - polls the deployed app origin for up to three minutes
   until every asset path referenced by `dist/client/index.html` is served live;
4. `scripts/ci/run-release-browser-smoke.mjs` - checks that the authenticated app mounts and serves
   the source offer. The browser blocks writes and intercepts the overview API request instead of
   sending it upstream. The live API read is the separate authenticated smoke above.

Only after these gates pass does the workflow publish `final-production-deployment-status`.
Public readiness checks the TLS endpoint's method contract, not submission or processing. A
successful release status is not evidence of a new report reaching the queue or processor.

## What CI deliberately does not do

Zone, route, Access-application, and custom-domain provisioning are attended bootstrap steps performed
once by an operator, documented in [self-hosting](../operators/self-hosting.md) — not something the pipeline
reconciles on every push. Runtime secrets (see [configuration](configuration.md) for the full list) are
set out of band with `wrangler secret put` against each Worker directly; none of them pass through
GitHub Actions. The practical consequence: a first deploy of a fresh Worker through this pipeline comes
up with its secrets unset, and the application fails closed (for example, the `app` Worker refuses
every request) until an operator sets them.

## Production release recovery

Fix forward through a pull request and the normal release. If that is not possible, use a reviewed
revert pull request through the same release path, and only if it is compatible with the state
already deployed. Do not redeploy stored Worker versions directly. An old version ID identifies
what ran then; it cannot restore D1, Durable Object classes, bindings, routes or container images.
Keep applied migrations intact. Repair schema with an additive forward migration.

For an incident, select a named, known-good immutable release, not necessarily the previous tag.
Verify its exact commit, Release run and attempt, and successful final production deployment status
against GitHub. Use deployment history to verify the single version serving 100% for every Worker
at that successful gate and match each version's release tag to that commit SHA. An uploaded
version, an intermediate app class-migration deploy or a guessed ID is not evidence. Include the
SMTP probe Worker; separately check the image and rollout before even considering a revert. If an
older release cannot be verified, do not build a plan from it.

Keep that evidence in a private file outside the repository. The recovery planner checks its shape
and consistency with local Git history, but does not authenticate the file or query production.
Use `schemaVersion: 1`, `tag`, `sourceSha`, `runId` (a decimal string), `runAttempt` (an integer),
`productionDeploymentId` (a decimal string), `productionStatus: "success"` and a `workers` array.
Each Worker entry has `environment` (the Wrangler environment key), `versionId`, `sourceSha` (its
verified SHA annotation) and `trafficPercentage: 100`. No hostnames, resource bindings or
credentials belong in the file. Do not put the evidence or plan output in a PR or hosted artefact.

From a complete local checkout with both verified release tags:

```sh
just release-recovery-plan v0.0.1 v0.0.2 "$PRIVATE_RELEASE_EVIDENCE" < /dev/null
```

The command prints a dry plan only. It reads local evidence and Git, never a live service. It
refuses missing or inconsistent evidence rather than falling back to a nearby version or a
partial roster. The named failed release is a source baseline, not a claim about currently live
versions after a partial deploy. Before a revert, read back the current state and check applied
D1 and Durable Object migrations, effective bindings and triggers, queued work and the deployed
SMTP probe image. A change flagged by the planner calls for fix-forward; no flag does not prove
compatibility. Unknown compatibility also calls for fix-forward.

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
4. Preflight each Worker you deploy against the resolved configuration (omit `smtp_probe` if your
   deployment does not run the Cloudflare Container SMTP prober, and omit `mcp`, `relay_control`
   and `relay` if unused):

   ```sh
   for worker_env in smtp_probe ingest processor report_auth_dns app mcp public relay_control relay; do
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
6. Preflight all nine environments (or the subset enabled in your self-hosted configuration).
   Build and deploy `smtp_probe` with `wrangler deploy` when enabled, then deploy the remaining
   Workers in Durable Object and service-binding dependency order: `public`, `processor`,
   `ingest`, `report_auth_dns`, `app`, `mcp`, `relay_control`, then `relay`. Use the upload/deploy
   sequence described above when the installation is already bootstrapped. Then apply and verify
   routes, custom domains and cron triggers for every environment before smoke testing.
7. Run the authenticated smoke check, wait for the deployed assets, and exercise the relevant
   operator workflow. Re-check anonymous policy and TLS-report endpoints whenever the public Worker
   changed. Record the deployed Worker version IDs, migration output and verification results with
   the release tag.

The migration order is the numeric filename order. Migration numbers are immutable and migrations
are forward-only. A migration failure must stop the upgrade; repair it with a new additive migration
or restore the verified backup, never by editing an applied migration or applying files out of order.

### Rollback boundary

For this repository's production deployment, follow [Production release recovery](#production-release-recovery).
For an independent self-hosted installation, version IDs are only a code reference. Keep applied
migrations and repair forward unless you can restore a verified backup and deploy compatible code.
Do not roll back code across a migration solely because the release tag is older.

## Cross-references

- Every secret and variable this pipeline resolves or requires: [operations/configuration.md](configuration.md).
- Telemetry emitted by the deployed Workers: [operations/observability.md](observability.md).
- First-time bootstrap this pipeline assumes has already happened: [operators/self-hosting.md](../operators/self-hosting.md).
