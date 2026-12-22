set shell := ["bash", "-euo", "pipefail", "-c"]

import 'semconv.just'

# show the task surface
default:
    @just --list

# install npm dependencies (idempotent, safe on a clean or existing checkout)
setup:
    npm ci

# Prepare locked npm dependencies and the browser used by headless tests.
cloud-bootstrap:
    npm_config_audit=false npm_config_fund=false npm_config_userconfig=/dev/null npm_config_registry=https://registry.npmjs.org just setup
    ./node_modules/.bin/playwright install --only-shell chromium

# format source in place
[group('check')]
fmt:
    npm run format

# verify formatting and just's own file formatting; never mutates
[group('check')]
[no-exit-message]
fmt-check:
    just --fmt --check
    npm run format:check

# static analysis (biome lint)
[group('check')]
[no-exit-message]
lint:
    npx biome lint .

# type-check the app, the Worker bindings surface, and the e2e suite
[group('check')]
[no-exit-message]
typecheck:
    npm run typecheck
    npm run test:e2e:type

# regenerate the committed Worker bindings types from wrangler.jsonc
[group('gen')]
gen:
    npm run types

# fail if generated Worker bindings types have drifted from wrangler.jsonc
[group('gen')]
[no-exit-message]
gen-check:
    npm run types:check

# reference-data, dead-code, and dataset policy compliance (licence, redistribution rules)
[group('check')]
[no-exit-message]
policy-check:
    npx knip --no-progress
    node scripts/policy/check.mjs

# typecheck and simulate the Quint durable-inbox formal specification with a deterministic seed
[group('check')]
[no-exit-message]
spec-check:
    #!/usr/bin/env bash
    set -euo pipefail
    expected="$(node -p 'JSON.parse(require("node:fs").readFileSync("spec/package.json","utf8")).devDependencies["@informalsystems/quint"]')"
    actual="$(node -e 'try{console.log(JSON.parse(require("node:fs").readFileSync("spec/node_modules/@informalsystems/quint/package.json","utf8")).version)}catch{}')"
    if [ "$actual" != "$expected" ] || [ ! -x spec/node_modules/.bin/quint ]; then
      npm install --prefix spec --no-package-lock --no-audit --no-fund --ignore-scripts
    fi
    ./spec/node_modules/.bin/quint typecheck spec/durable_inbox.qnt
    ./spec/node_modules/.bin/quint test spec/durable_inbox.qnt \
      --backend=typescript \
      --seed=0x816cafe \
      --verbosity=1
    ./spec/node_modules/.bin/quint run spec/durable_inbox.qnt \
      --backend=typescript \
      --invariants no_lost_message no_duplicate_commit no_stuck_phase \
      --seed=0x816cafe \
      --max-samples=400 \
      --max-steps=40 \
      --verbosity=1
    ./spec/node_modules/.bin/quint run spec/durable_inbox.qnt \
      --backend=typescript \
      --no-invariant \
      --observation=all_claims_recovered \
      --seed=0x816cafe \
      --max-samples=500 \
      --max-steps=40 \
      --verbosity=1

# regenerate the reviewed identifier baseline after source is committed
[group('gen')]
identifiers-baseline:
    node scripts/policy/public-identifiers.mjs --write-baseline scripts/policy/public-identifiers-baseline.json

# run unit, vendor, and Workers-pool test suites (optional vitest -t filter)
[group('check')]
[no-exit-message]
test filter="":
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n {{ quote(filter) }} ]; then
      npx vitest run --exclude 'codex/**' --exclude 'test/coordination/**' --exclude 'test/container/**' --exclude 'e2e/**' --exclude 'vendor/**' -t {{ quote(filter) }}
    else
      npm run test
    fi

# run focused unit test files without collecting unrelated suites
[group('check')]
[positional-arguments]
test-files +files:
    npx vitest run "$@"

# run incremental diff-scoped Stryker mutation testing on src/assessment/
[group('check')]
mutate-diff *args:
    node scripts/ci/mutate-diff.mjs {{ args }}

# evaluate the operational alert queries against synthetic logs in an isolated Loki container
[group('check')]
test-operational-alert-queries:
    node test/observability/liveness-queries.mjs

# run selected deployed browser workflows using the configured Access environment
[group('release')]
[positional-arguments]
smoke-files +files:
    npx playwright test --config e2e/playwright.config.mjs --workers=1 "$@"

# the full local PR gate: everything that needs only the language toolchain
[group('check')]
check: fmt-check lint gen-check typecheck policy-check spec-check test build

# build client assets (vite)
[group('build')]
build:
    npm run build

# validate every Worker bundle builds and binds cleanly, without deploying
[group('infra')]
[no-exit-message]
deploy-dry-run:
    npm run deploy:dry-run

# validate all D1 migrations apply cleanly against an ephemeral local database
[group('infra')]
[no-exit-message]
migrate-check:
    npm run db:migrate:check

# generate dated dependency/licence release evidence for the exact lockfile
[group('release')]
release-evidence output="release-dependency-evidence.json":
    npm run release:evidence -- --output {{ quote(output) }}

# verify a previously generated release-evidence file
[group('release')]
[no-exit-message]
release-evidence-check evidence="release-dependency-evidence.json":
    npm run release:evidence:check -- --evidence {{ quote(evidence) }}

# print a private, offline recovery comparison; never deploys
[group('release')]
[positional-arguments]
release-recovery-plan known_good failed evidence:
    node scripts/ci/release-recovery-plan.mjs --dry-run "$1" "$2" "$3"

# run the deployed-environment browser suite (needs E2E_BASE_URL and Access headers)
[group('release')]
smoke:
    npm run test:e2e:deployed

# exercise one explicitly configured disposable hosted-SPF proof phase
[group('infra')]
hosted-spf-proof phase:
    node scripts/dev/prove-hosted-spf-lifecycle.mjs --phase {{ quote(phase) }}

# verify one hosted MTA-STS hostname reaches the public Worker for the supported client matrix
[group('infra')]
mta-sts-reachability hostname:
    node scripts/mta-sts-reachability.mjs {{ quote(hostname) }}

# one-command bootstrap of a new self-hosted instance's wrangler config
[group('dev')]
[positional-arguments]
bootstrap *args:
    node scripts/bootstrap/bootstrap.mjs "$@"

# build and start the experimental Docker Compose flavour (needs deploy/compose/.env)
[group('dev')]
compose-up:
    docker compose -f deploy/compose/compose.yaml up --detach --build --wait

# prove the Compose flavour end to end with a synthetic report; removes its own containers and volume
[group('check')]
compose-acceptance work="":
    node deploy/compose/test/acceptance.mjs {{ work }}

# start the local app/ingest/processor/public Workers with local-only bindings
[group('dev')]
run:
    node scripts/dev/run-local.mjs

# apply local migrations and load the synthetic fixture corpus against the running local harness
[group('dev')]
seed:
    node scripts/dev/seed.mjs

# send the reserved-domain email fixture through the running local ingest Worker
[group('dev')]
trigger-email:
    node scripts/dev/trigger-email.mjs

# seed the shared demo environment
[group('dev')]
demo-seed:
    node scripts/demo/manage.mjs seed

# tear down the shared demo environment
[confirm('tear down the demo environment - continue?')]
[group('dev')]
demo-teardown:
    node scripts/demo/manage.mjs teardown

# disaster-recovery restore into fresh isolated target resources (dry-run by default)
[confirm('this can mutate live D1/R2/KV target resources when --apply is passed - continue?')]
[group('infra')]
[positional-arguments]
restore *args:
    ./scripts/ops/restore.sh "$@"

# remove local build/type-generation output that setup + build can reproduce
[group('build')]
clean:
    rm -rf dist .wrangler/dx-state

# measure selector history headroom against an ephemeral local Miniflare D1
[group('check')]
selector-history-headroom output:
    node scripts/ci/selector-history-headroom.mjs --output {{ quote(output) }}

# apply and read back the operational alerts and dashboard in the TrustHeader Grafana folder
[confirm('apply and enable the TrustHeader Grafana rules using the configured contact point?')]
[group('release')]
grafana-provision:
    node scripts/ops/provision-grafana.mjs

# verify post-release RDAP observations from an independently verified private manifest;
# needs RDAP_VERIFY_GRAFANA_ORIGIN (https origin) and RDAP_VERIFY_TOKEN_FILE (absolute path)
[group('release')]
[positional-arguments]
verify-rdap-registration *args:
    node scripts/verify/rdap-registration.mjs "$@"

# GitHub issues and the m7kni Project; maintainers only (needs the tracker tools and credentials)
[group('tracker')]
[positional-arguments]
tracker *args:
    #!/usr/bin/env bash
    set -euo pipefail
    export TRACKER_REPO=m7kni/dmarc-reporties TRACKER_PROJECT_OWNER=m7kni TRACKER_PROJECT=2
    export TRACKER_ISSUE_IDENTITY=app TRACKER_PROJECT_IDENTITY=user
    exec tracker-with-token "$@"

# print the issue a legacy board id (MSS-0001) became
[group('tracker')]
issue id:
    TRACKER_REPO=m7kni/dmarc-reporties tracker legacy {{ quote(id) }}
