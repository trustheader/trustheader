---
kind: guide
reader: operator
---

# TrustHeader quick start and example configuration

This is the shortest path to four locally running TrustHeader Workers and a
database populated with representative data. It uses only local emulation and
reserved example values. It does not create or change DNS records, Email
Routing rules, Access policies, custom hostnames, secrets or remote Cloudflare
resources.

For a production installation, follow the
[self-hosting guide](./self-hosting.md). Production deploys the full nine-Worker
topology from `wrangler.jsonc` (with five core Workers bootstrapped by default
and optional SMTP probe, MCP, and relay Workers), real Cloudflare resources,
Access and Email Routing; a local success does not prove any of those external
parts are correct.

## Run locally

Use Node.js 24 or newer. From a clean checkout:

```sh
just setup
just build
```

Start all four Workers in one terminal:

```sh
just run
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
reserved-domain seed (`test/fixtures/dx/seed.sql`):

```sh
just seed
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
to a non-loopback target. The proof expects 5 monitored domains, 298
messages, 4 sending sources and a 42.28% aligned pass rate. It also makes source decisions on the
Sources page and then puts the earlier ones back.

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
synthetic message (`test/fixtures/dx/email-message.eml`), run:

```sh
just trigger-email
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

| Worker       | Configuration                        |
| ------------ | ------------------------------------ |
| App          | `scripts/dev/config/app.jsonc`       |
| Email ingest | `scripts/dev/config/ingest.jsonc`    |
| Processor    | `scripts/dev/config/processor.jsonc` |
| Public       | `scripts/dev/config/public.jsonc`    |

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

Each Worker then adds only the bindings and variables it needs. Keep every binding name unchanged:
application code addresses the binding, not the underlying Cloudflare resource name. The
[Configuration reference](../operations/configuration.md) lists every binding, variable and secret.
`.dev.vars.example` shows the expected shape of each secret. `LOCAL_ACCESS_ASSERTION` is a public
fixture value that only `scripts/dev/local-app.ts` accepts, so never add it to production
configuration.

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
