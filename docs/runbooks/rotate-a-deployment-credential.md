# Rotate a deployment credential

Use this page when a credential the deploy pipeline uses must be replaced — suspected exposure, a
scheduled rotation, or a scope change. This is the most safety-critical page in this set: get the
order wrong and you turn a rotation into an outage, or leave an exposed credential live for longer
than necessary.

## What this repository actually stores, and where

Release metadata authentication mints a short-lived GitHub App token from OpenBao. The Cloudflare
and Access credentials used by `production-deploy` in `.github/workflows/release.yml` are stored in
the protected **`release` GitHub Actions environment** — Settings → Environments → `release` on this
repository — not in anything checked into the repository itself. Nothing in `wrangler.jsonc`, the
source tree, or any committed file holds a live credential value.

The `production-deploy` job (`.github/workflows/release.yml`, `environment: release`) reads these
named secrets:

| Secret | What reads it | What it authorises |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | every remote `wrangler` and Cloudflare API step in `production-deploy` | deploying all nine production Workers, applying D1 migrations, attaching custom domains, reading triggers and (on the `app` zone) `Zone Rulesets: Read` to verify the version-affinity Transform Rule |
| `CLOUDFLARE_ACCOUNT_ID` | same `wrangler` and API steps | which Cloudflare account those calls target |
| `DEPLOYMENT_PROTECTED_CONFIG` | `scripts/ci/resolve-config.mjs` and `scripts/ci/prepare-production-config.mjs` | live production D1/KV/Secrets-Store/rate-limit IDs, secret names, custom-domain routes and host variables |
| `PRODUCTION_ACCESS_ADMIN_IDENTITIES` | `scripts/ci/write-production-secret-files.mjs` | ephemeral mode-`0600` `app` upload secret file |
| `PRODUCTION_MCP_AUTH_TOKEN` | `scripts/ci/write-production-secret-files.mjs` | ephemeral mode-`0600` `mcp` upload secret file |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | `scripts/ci/authenticated-smoke.mjs` and `scripts/ci/await-deployed-assets.mjs` | a Cloudflare Access service token letting release automation reach the Access-protected `app` Worker to verify the deploy |

Resource identifiers inside `DEPLOYMENT_PROTECTED_CONFIG` are not credentials on their own, but they
are still handled as protected deployment configuration and must never be pasted into logs, issues,
or chat.

!!! danger "Order matters: mint and prove first, revoke last"
    1. Identify exactly which secret needs replacing and confirm what reads it, from the table above
       or by re-checking `.github/workflows/release.yml` for any step this table has not kept pace with.
    2. Create the replacement credential at its source (the Cloudflare dashboard or API for an API
       token; the Access service token issuer for `CF_ACCESS_CLIENT_ID`/`SECRET`), scoped to the
       minimum permissions the table above shows it actually needs.
    3. Write the new value into the `release` GitHub environment secret with the same name (and for
       `DEPLOYMENT_PROTECTED_CONFIG`, keep the companion readable environment variable in sync as its
       rollback preimage).
    4. Trigger or re-run the `production-deploy` job on a verified release commit and confirm it
       succeeds before doing anything else.
    5. Only after that run has succeeded, revoke the old credential at its source.

    **Revoking before step 4 succeeds turns this into an outage**, not a rotation: `production-deploy`
    has no fallback credential, and a failed deploy step blocks every subsequent release until it is
    fixed.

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
