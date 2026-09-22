# Rotate a deployment credential

Use this page when a credential the deploy pipeline uses must be replaced — suspected exposure, a
scheduled rotation, or a scope change. This is the most safety-critical page in this set: get the
order wrong and you turn a rotation into an outage, or leave an exposed credential live for longer
than necessary.

## What this repository actually stores, and where

This repository's CI does not mint deployment credentials per run. The credentials the deploy job
uses are stored as **GitHub Actions repository secrets** and read directly by the workflow steps that
need them (`.github/workflows/ci.yml`). Rotating a credential here means replacing its value in
GitHub's secret store — Settings → Secrets and variables → Actions on this repository — not editing
anything checked into the repository itself. Nothing in `wrangler.jsonc`, the source tree, or any
committed file holds a live credential value.

The deploy job (`.github/workflows/ci.yml`, job `deploy`) reads these named secrets:

| Secret | What reads it | What it authorises |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | every `wrangler` step in the deploy job | deploying all seven Workers, applying D1 migrations |
| `CLOUDFLARE_ACCOUNT_ID` | same `wrangler` steps | which Cloudflare account those calls target |
| `D1_DATABASE_ID` | `scripts/ci/resolve-config.mjs`, which substitutes it into the resolved `wrangler.jsonc` before deploy | which D1 database the `processor` environment binds to |
| `KV_NAMESPACE_ID` | same resolve step | which KV namespace is bound |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | the post-deploy smoke-test and E2E steps | a Cloudflare Access service token letting CI reach the Access-protected `app` Worker to verify the deploy |
| `E2E_BASE_URL`, `E2E_MONITORED_DOMAIN` | the same E2E steps | not credentials themselves, but reference the deployed environment those steps exercise |

`D1_DATABASE_ID` and `KV_NAMESPACE_ID` are resource identifiers, not secrets that grant access on
their own — but they are still handled as secrets in this pipeline and should not be pasted into logs,
issues, or chat either.

!!! danger "Order matters: mint and prove first, revoke last"
    1. Identify exactly which secret needs replacing and confirm what reads it, from the table above
       or by re-checking `.github/workflows/ci.yml` for any step this table has not kept pace with.
    2. Create the replacement credential at its source (the Cloudflare dashboard or API for an API
       token; the Access service token issuer for `CF_ACCESS_CLIENT_ID`/`SECRET`), scoped to the
       minimum permissions the table above shows it actually needs.
    3. Write the new value into the GitHub repository secret with the same name. This immediately
       becomes what the next workflow run uses — there is no staged rollout for a secret value.
    4. Trigger a run that exercises the credential — a push to `main`, or re-running the `deploy` job
       — and confirm it succeeds before doing anything else.
    5. Only after that run has succeeded, revoke the old credential at its source.

    **Revoking before step 4 succeeds turns this into an outage**, not a rotation: the deploy job has
    no fallback credential, and a failed deploy step blocks every subsequent deploy until it is fixed.

## Standing rules

!!! danger "Never create a durable personal access token or repository secret as a substitute"
    If a task appears to need broader or longer-lived access than the credential it is replacing, that
    is a signal to scope the replacement credential correctly at its source — not to hand-roll a
    separate, longer-lived token and wire it in alongside or instead of the named secret above.

!!! danger "Never print, log, echo, or commit a secret value"
    Report a missing or misconfigured credential by its variable name only — for example, "the
    `CLOUDFLARE_API_TOKEN` secret is missing or the deploy step rejected it" — never by including any
    part of the value, even truncated. `scripts/ci/resolve-config.mjs` already follows this
    convention: it fails with the missing variable's name, never its value.

!!! danger "A masking mechanism that operates line by line will not protect a multi-line value"
    If a credential you are rotating is ever multi-line (a PEM key, a JSON service-account blob), do
    not assume CI log masking will redact it — line-by-line masking only catches a secret that
    appears whole on one line. Treat any multi-line credential as unmaskable in a log, and make sure
    it is never written to one — not even during testing.

## What this page cannot do

This procedure depends on access to the GitHub repository's secret settings and to whatever issues
credentials at their source (the Cloudflare account, the Access service-token issuer). If you do not
have that access, the correct action is to stop here and involve whoever owns it — do not attempt a
workaround, and do not create a substitute credential to route around the gap. This page deliberately
does not document the internals, addresses, or authentication of any infrastructure outside this
repository.
