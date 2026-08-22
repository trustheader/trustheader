# TrustHeader quick start and example configuration

This is the shortest path to four locally running TrustHeader Workers and a
database populated with representative data. It uses only local emulation and
reserved example values. It does not create or change DNS records, Email
Routing rules, Access policies, custom hostnames, secrets or remote Cloudflare
resources.

For a production installation, follow the
[self-hosting guide](./self-hosting.md). Production needs four separately
deployed Workers, real Cloudflare resources, Access and Email Routing; a local
success does not prove any of those external parts are correct.

## Run locally

Use Node.js 24 or newer. From a clean checkout:

```sh
npm ci
npm run build
```

Start all four Workers in one terminal:

```sh
node scripts/dev/run-local.mjs
```

The command persists emulated D1, R2, KV and Queue state under the ignored
`.wrangler/dx-state` directory and waits for each Worker to become ready.

| Surface      | Local URL               |
| ------------ | ----------------------- |
| App          | `http://127.0.0.1:8787` |
| Email ingest | `http://127.0.0.1:8788` |
| Processor    | `http://127.0.0.1:8789` |
| Public       | `http://127.0.0.1:8790` |

In a second terminal, apply every migration and load the repository's
[reserved-domain seed](../../test/fixtures/dx/seed.sql):

```sh
node scripts/dev/seed.mjs
```

The final line should be:

```text
Local D1 migrations and representative data are ready.
```

The seed is idempotent. It adds a synthetic monitored domain, aggregate
report, observed source, assessment, MTA-STS policy, TLS result and alert. Its
domains are under `.invalid`, its IP addresses come from documentation ranges
and its ASN is reserved for examples. Those rows are designed to make the
product surfaces representative before any live report arrives once the local
tenant and authentication seams below are satisfied. Do not replace the seed
with data from `report-inbox/`.

The local app entry point is deliberately separate from the production Worker.
It accepts only the checked-in synthetic assertion and injects the normal
in-code verification seam; the production app continues to require a valid
Cloudflare Access JWT. To prove the seeded overview in a local browser after
starting and seeding the Workers, run:

```sh
E2E_BASE_URL=http://127.0.0.1:8787 \
CF_ACCESS_CLIENT_ID=synthetic-local-client \
CF_ACCESS_CLIENT_SECRET=synthetic-local-secret \
E2E_LOCAL_ACCESS_ASSERTION=synthetic-local-assertion \
npm run test:e2e:seeded
```

The assertion is public fixture data, not a credential. The harness permits
plain HTTP only for a loopback address and never sends the synthetic assertion
to a non-loopback target. The proof expects exactly one monitored domain, 42
messages, one sending source and a 100% aligned pass rate.

The seeded expectations are deliberately excluded from `npm run test:e2e`,
which is the deployment-safe browser suite. Run `npm run test:e2e:seeded` only
against the local instance after the documented seed has completed.

You can also inspect the seeded rows directly:

```sh
npx wrangler d1 execute DB \
  --local \
  --persist-to .wrangler/dx-state \
  --config scripts/dev/config/processor.jsonc \
  --command "SELECT tenant_id, domain FROM monitored_domain ORDER BY domain"
```

To exercise the local email-handler entrypoint with the repository's
[synthetic message](../../test/fixtures/dx/email-message.eml), run:

```sh
node scripts/dev/trigger-email.mjs
```

This checks only local handler invocation. It does not prove that production
Email Routing, report-address authorization or Queue delivery is configured.

For the client development loop, use Vite instead of starting the four
processes separately:

```sh
npx vite dev
```

Vite uses the same local configurations and persisted state. Do not enable
remote bindings in any local config.

## Local example configuration

The four checked-in files are the working local example:

| Worker       | Configuration                                                                    |
| ------------ | -------------------------------------------------------------------------------- |
| App          | [`scripts/dev/config/app.jsonc`](../../scripts/dev/config/app.jsonc)             |
| Email ingest | [`scripts/dev/config/ingest.jsonc`](../../scripts/dev/config/ingest.jsonc)       |
| Processor    | [`scripts/dev/config/processor.jsonc`](../../scripts/dev/config/processor.jsonc) |
| Public       | [`scripts/dev/config/public.jsonc`](../../scripts/dev/config/public.jsonc)       |

They use separate Worker names and ports but share one local D1 database, R2
archive, KV namespace and ingest Queue. All resource names are synthetic; all
bindings are local; both resolver URLs are intentionally non-routable; and the
app's synthetic local assertion is accepted only by
`scripts/dev/local-app.ts`. These are safe defaults for development, not values
to deploy. The root production configuration continues to use
`src/workers/app.ts` directly.

The configuration shape is:

```jsonc
{
  "name": "trustheader-<worker>-example",
  "main": "src/workers/<worker>.ts",
  "compatibility_date": "2026-08-17",
  "workers_dev": false,
  "vars": {
    "REPORTING_DOMAIN": "reports.example.invalid",
    "DEFAULT_TENANT_ID": "default",
  },
}
```

Each Worker then adds only the bindings and variables listed below. Keep every
binding name unchanged: application code addresses the binding, not the
underlying Cloudflare resource name.

## Binding and trigger reference

| Binding or trigger    | Worker(s)              | Configuration shape and safe starting point                                                                                                                           |
| --------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASSETS`              | App                    | `assets.binding`; directory `./dist/client`, SPA fallback and `run_worker_first: true`                                                                                |
| `DB`                  | Processor, app, public | `d1_databases[].binding`; one shared D1 database and `migrations_dir: "migrations"`                                                                                   |
| `ARCHIVE`             | All four               | `r2_buckets[].binding`; one private shared raw-report bucket                                                                                                          |
| `REFERENCE_DATA`      | Processor              | `r2_buckets[].binding`; a separate bucket for refreshable public reference data                                                                                       |
| `CACHE`               | Processor, app         | `kv_namespaces[].binding`; one shared KV cache, never a system of record                                                                                              |
| `ANALYTICS`           | Processor, app         | `analytics_engine_datasets[].binding`; one shared sampled-rollup dataset                                                                                              |
| `INGEST_QUEUE`        | All four               | `queues.producers[].binding`; one Queue carrying small R2 pointers                                                                                                    |
| `INGEST_DLQ`          | Processor              | Queue producer plus a consumer for the dead-letter Queue; keep bounded retries                                                                                        |
| `EMAIL`               | Processor, app         | `send_email[].name`; omit only if email alert delivery is intentionally unavailable                                                                                   |
| `TENANT_COORDINATOR`  | Processor, app         | Processor defines the SQLite Durable Object and `v1` migration; app uses a service binding whose `script_name` matches the processor Worker name                      |
| `TLSRPT_RATE_LIMITER` | Public                 | `ratelimits[].name`; use a deployment-specific namespace ID and keep the tracked 100 requests per 60 seconds until measurements justify a change                      |
| Email handler         | Ingest                 | Email Routing trigger; production must route the reporting-domain catch-all to this Worker                                                                            |
| Daily cron            | Processor, app         | `triggers.crons`; the tracked `17 3 * * *` schedule avoids an hour boundary                                                                                           |
| Custom route          | App, public            | `routes[].pattern` with `custom_domain: true`; use separate fictional shapes such as `dashboard.example.invalid` and `mta-sts.example.invalid` while reviewing config |
| Observability         | All four               | `observability.logs` and `.traces`; keep `persist: true`; remove `destinations` unless matching destinations exist in the target account                              |

Local files also declare extra inert D1, KV or Queue bindings where the
emulator needs a shared persistence shape. The production contract is the
[root configuration](../../wrangler.jsonc), and the self-hosting guide explains
how to inject deployment-specific D1 and KV identifiers without committing
them.

## Variable and secret reference

String variables belong under each Worker's `vars`. Secrets must be set with
`wrangler secret put`; never add a secret name to `vars`, because a later
deploy can overwrite the secret with the committed value.

| Key                             | Worker(s)                 | Safe example or default                             | Notes                                                                                                                                         |
| ------------------------------- | ------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `REPORTING_DOMAIN`              | All four                  | `reports.example.invalid` for review only           | Replace with the dedicated production reporting domain. It is an envelope-security boundary, not display text.                                |
| `DEFAULT_TENANT_ID`             | All four                  | `default`                                           | Keep one identical, non-empty value across all Workers in a single-tenant installation.                                                       |
| `OUT_OF_SCOPE_MAIL_DISPOSITION` | Ingest                    | `reject`                                            | Allowed values are `reject`, `drop` and `forward`; `reject` is the safest default.                                                            |
| `OUT_OF_SCOPE_MAIL_FORWARD_TO`  | Ingest secret             | Unset                                               | Required only with `forward`; the value must be an already verified Email Routing destination.                                                |
| `APPLICATION_BASE_URL`          | Processor, app            | `https://dashboard.example.invalid` for review only | Replace with the canonical app origin. It supplies absolute notification links and must be HTTPS without credentials, query or fragment.      |
| `DETAIL_RETENTION_DAYS`         | Processor, app            | `730`                                               | Positive integer controlling derived aggregate and TLS detail retention.                                                                      |
| `FAILURE_REPORT_RETENTION_DAYS` | Processor                 | `7`                                                 | Integer from 1 through 365 controlling raw-plus-derived failure-report retention. Failure reports may contain somebody's mail.                |
| `MAX_RAW_REPORT_BYTES`          | Processor, app, public    | `26214400`                                          | 25 MiB. Lowering it is safe but triages larger reports; do not raise it without reviewing ingest resource limits.                             |
| `MAX_DECOMPRESSED_BYTES`        | Ingest, processor, public | `26214400`                                          | 25 MiB mandatory hostile-input ceiling. Do not remove or casually raise it.                                                                   |
| `DNS_RESOLVER_PRIMARY`          | Processor, app            | Keep the tracked production endpoint                | Must be an HTTPS DNS-over-HTTPS endpoint compatible with the resolver's JSON requests. Local `.invalid` values deliberately prevent live DNS. |
| `DNS_RESOLVER_SECONDARY`        | Processor, app            | Keep the tracked production endpoint                | Must be a distinct HTTPS fallback compatible with the resolver's wire-format requests.                                                        |
| `ACCESS_TEAM_DOMAIN`            | App secret                | No default                                          | Complete `https://<team-name>.cloudflareaccess.com` origin, without a path. Placeholder values fail closed.                                   |
| `ACCESS_POLICY_AUD`             | App secret                | No default                                          | Exact Access application AUD tag. Placeholder and all-zero values fail closed.                                                                |
| `LOCAL_ACCESS_ASSERTION`        | Local app only            | `synthetic-local-assertion`                         | Public fixture value accepted only by `scripts/dev/local-app.ts`; never add it to production configuration.                                   |
| `REPORT_AUTH_DNS_TOKEN`         | App secret                | No default                                          | Zone-scoped token with DNS Read and DNS Edit on the reporting zone only.                                                                      |
| `REPORT_AUTH_ZONE_ID`           | App secret                | No default                                          | Identifier for the same reporting zone; never a monitored customer's zone.                                                                    |
| `WEBHOOK_SIGNING_SECRET`        | App secret, optional      | Unset                                               | High-entropy HMAC key. Leave webhook channels disabled until this secret is configured.                                                       |

The expected secret value shapes are also annotated in
[`.dev.vars.example`](../../.dev.vars.example). Its placeholders are not usable
credentials and must remain that way in version control.

## Moving from local to production

Stop here if the goal was local development. A production deployment is not a
matter of replacing the `.invalid` strings and running `wrangler deploy`.

The [self-hosting guide](./self-hosting.md) is the production checklist. It
covers account prerequisites, resource creation, private identifier
resolution, dry runs, migrations, first-deploy ordering, secrets, Access,
Email Routing, external DMARC authorization, MTA-STS, TLS reporting and a live
end-to-end ingest check. In particular:

- do not put the public Worker behind Access;
- do not expose the app without both edge Access and in-code JWT validation;
- do not enable inbound mail before every D1 migration is applied;
- do not infer DNS, Email Routing, Access or custom-hostname correctness from a
  local run or deploy dry run; and
- do not copy any value from `report-inbox/` into configuration, fixtures,
  documentation or issue-tracker records.
