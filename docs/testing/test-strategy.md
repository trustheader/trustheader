# Test strategy

What each test tier actually proves, and — just as important — what it does not. A green run at one
tier is not evidence for a claim that only a different tier can support. This page exists so nobody
mistakes a passing suite for evidence it did not produce.

## The tiers

### Unit

`npm run test:unit` (`vitest run`, excluding `test/coordination/**`, `e2e/**`, `vendor/**`). Runs in
Node, against plain functions and modules — parsers, assessment checks, repository query builders,
the tenant SQL guard, route-matching logic. Proves the logic is correct in isolation. Does not prove a
Worker binding wires correctly, that a D1 query is valid SQL against the real schema, or that two
modules compose correctly at runtime.

### Vendored dependency

`npm run test:vendor` (`node --test vendor/postal-mime/test/*.test.mjs`). Runs the vendored MIME
parser's own upstream test suite under Node's native test runner. Proves the vendored dependency
itself still behaves as vendored — a regression here is a vendoring or patch problem, not a
first-party one.

### Workers-runtime pool

`npm run test:workers` (`vitest run --config vitest.workers.config.mjs` and
`--config vitest.authenticated-api-rate-limit.config.mjs`), built on `@cloudflare/vitest-pool-workers`.
Runs inside the actual Workers runtime (`workerd`), with real bindings — D1 (via `useSQLite`), Durable
Objects, queues — rather than a Node approximation of them. This is where the tenant-isolation route
matrix, the rate-limiter Durable Object, and anything that depends on Workers-specific runtime
behaviour (the request-body-stream quirk documented in `src/api/http.ts`'s `hasRequestBody`, for
example) is proven. Proves the code behaves correctly on the runtime it will actually deploy to. Does
not prove a real deployed Worker is reachable, correctly configured, or correctly bound to its real
resources — it runs against synthetic bindings inside a local `workerd`, not a deployed edge.

### Deployed browser

`npm run test:e2e:deployed` (Playwright, `e2e/playwright.config.mjs`, running
`accessibility-responsive.spec.mjs`, `chart-chunks.spec.mjs`, `root-ready.spec.mjs`,
`source-offer.spec.mjs`, `usability-workflows.spec.mjs`). Drives a real Chromium browser against a
real deployed origin, named by the `E2E_BASE_URL` environment variable, authenticating with a real
Cloudflare Access service token (`CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` — see
`e2e/harness-environment.mjs`, which refuses to run without all three and refuses a non-HTTPS
`E2E_BASE_URL` unless it is loopback). This is deployment evidence: a real origin, real Access
enforcement, real routing, real rendering of whatever data that deployment actually holds. It does not
assert against fixed values, because it does not control what the deployment's data is — it asserts on
structure, reachability and behaviour instead (a named screen mounts, a heading appears, focus stays
visible, no horizontal overflow at a narrow viewport).

### Seeded browser

`npm run test:e2e:seeded` (the `seeded-*.spec.mjs` files that the script names, same Playwright config and harness). Drives
the same kind of browser session against the same kind of origin, but asserts exact values from a
documented, known seed - for example a domain count of `5` and a 30-day message count of `298`. This
proves the application renders a specific known dataset correctly. **It is not deployment evidence**:
a deployment that has never been reached, is misrouted, or is serving stale assets could still pass
this suite if a fixture happened to produce the same numbers by coincidence, and a suite run against a
seeded local or preview environment says nothing about whether the real deployed origin is reachable
at all. Treat a seeded-suite pass as "the rendering logic is correct for this dataset", never as
"the deployment works".

## The gates

`just check` runs, in order: `fmt-check`, `lint`, `gen-check` (wrangler type generation matches
source), `typecheck` (`tsc --noEmit`), `policy-check`, `test` (unit, then vendor, then
Workers-runtime pool, in that order), and `build`. The tests apply every D1 migration from zero to a
local database. The CI gate then runs selector-history headroom and measured D1 rows-read budgets against a
scaled ephemeral local Miniflare D1, and `just deploy-dry-run` (a `wrangler deploy --dry-run` for
every Worker environment) using synthetic placeholder identifiers and no cloud credentials. Neither
browser suite is part of these gates — both need a running deployment or local harness to point at,
which the gate does not stand up.

## Rules stricter than the norm

These are project rules, not general testing advice, and are binding on any change that touches the
areas they name.

- **Parser work is tested against real-world malformed input, not only spec-conformant fixtures.**
  Real reporters emit empty elements, mixed-case enums, duplicate report IDs, trailing bytes after a
  valid gzip stream, and enum values that have never existed in any RFC. A parser that only handles
  valid input has not been tested.
- **Anything touching the ingest path needs an adversarial case** — a compression bomb, a deeply
  nested container, an entity-expansion attempt. The ingest path receives hostile, unauthenticated
  input by construction; a test suite that only exercises well-formed payloads has not tested the
  boundary that matters.
- **Evidence, not assertion.** Never claim a suite is green without having seen its output. A claim of
  passing tests that were not actually run, or were run against the wrong config, is worse than no
  claim.
- **A skipped test is reported separately from a pass.** Absence of evidence is not evidence of a
  pass — a test that could not run for lack of environment, credentials, or a live dependency is
  excluded from the pass count, not folded into it.

## Vacuous-pass traps this project has actually hit

Guidance for anyone adding a browser workflow, drawn from the e2e harness's own code and comments —
these are documented in-repo as reasons for the pattern used, not hypothetical risks.

**Reading `textContent` where the surface carries its text in an accessible name.** A loading
placeholder can carry its label as an `aria-label` rather than as visible text content, so a
`textContent`-based wait can observe the loading state's label and treat it as the real value. The
diagnostics workflow (`e2e/usability-workflows.spec.mjs`) waits for a locator matching a measured
figure pattern (`/^\d+$/`) instead of waiting for any text to appear, and checks each headline metric
individually rather than as an aggregate — an aggregate check passes when one figure is real and every
other one is still a bare placeholder.

**Measuring a lazily-mounted route before it renders.** A route that mounts its screen after an
async data fetch will report a stale or default layout if measured immediately after navigation.
`e2e/app-ready.mjs`'s `navigateToAppReadyState` polls for the navigation trigger or the navigation
region to leave a "pending" state before treating the page as ready, rather than trusting
`domcontentloaded` alone.

**Resizing a viewport without reloading.** Layout that is computed at paint time can be measured
incorrectly if the viewport is resized after the page has already laid out at the previous size.
`e2e/usability-workflows.spec.mjs` sets the viewport before navigating, with an explicit comment that
this layout is measured at paint time and a post-resize measurement can report the pre-resize layout.

## What makes a deployed-browser workflow evidence

A deployed-browser workflow is only evidence for the behaviour it targets if it is capable of failing
on the thing the change replaced. Write it against the actual prior behaviour first — confirm it fails
for the reason the change fixes — before relying on it. A workflow that asserts something both the old
and the new behaviour satisfy (a green screen loaded, a 200 came back) proves only that the surface
responds, not that the specific regression it was meant to catch cannot recur.

No credential values, service-token values, or real hostnames appear in this repository's test suites
or configuration — the harness reads `E2E_BASE_URL`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`
and, for a loopback target only, `E2E_LOCAL_ACCESS_ASSERTION` from the environment, and refuses to run
if any required one is absent.
