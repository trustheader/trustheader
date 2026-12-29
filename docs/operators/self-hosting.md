---
kind: guide
reader: operator
---

# Self-hosting TrustHeader

This guide deploys one TrustHeader instance to a Cloudflare account. It covers the repository's
nine-Worker topology, every production binding, the initial bootstrap that CI deliberately
does not perform, and a live report-ingest check. Bootstrap deploys the five core Workers by
default (`public`, `processor`, `ingest`, `report_auth_dns`, `app`), optionally includes the
Cloudflare Container `smtp_probe` Worker when `--with-smtp-probe` is passed, and leaves the
separately configured `mcp`, `relay_control` and `relay` Workers to manual deployment when needed.

To run the experimental local runtime instead, see [Docker Compose](compose.md).

## Prerequisites

Have all of these before starting:

- A **Workers Paid** account. D1, R2, KV and inbound Email Routing have free allowances, but this
  application is not a reliable Free-plan workload: the processor decompresses and parses hostile
  attachments, performs DNS and enrichment work, and can exceed the Free plan's CPU limit. Outbound
  email to arbitrary recipients also requires Workers Paid. See the current
  [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and
  [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/).
- A domain active on **Cloudflare authoritative DNS**. Email Routing requires Cloudflare DNS and
  adds MX, SPF and DKIM records during onboarding. Use a dedicated reporting domain or subdomain so
  its catch-all does not unexpectedly take over mail intended for people.
- Two Cloudflare-hosted HTTPS names: one for the authenticated application, such as
  `trustheader.example.com`, and one public policy/report name, such as
  `mta-sts.mail.example`. The public name must not be behind Access.
- A Cloudflare Zero Trust organization, an identity provider, and an Access allow policy for the
  people who may use the dashboard. Access at the edge is necessary but not sufficient: the app
  Worker also verifies every Access JWT in code.
- Node.js 24 or newer, npm, Git, and a local browser. Bootstrap commands use Wrangler through the
  repository's pinned dependency, so a global Wrangler installation is not required.
- **Docker (optional):** required only if you pass `--with-smtp-probe` to build and deploy the
  `smtp_probe` Cloudflare Container Worker for live port-25 STARTTLS, certificate and DANE checks.
  Without Docker, omit `--with-smtp-probe`; bootstrap strips the `SMTP_PROBE` service binding
  cleanly and dependent checks report `skipped`.
- An external OTLP-compatible destination if you keep the tracked log and trace destinations. If
  you do not want external export, remove the `destinations` arrays before deployment and retain
  Cloudflare dashboard persistence (bootstrap strips owner-specific `destinations` and
  `OTLP_EXPORT_ENDPOINT` automatically).

Do not put account IDs, resource IDs, monitored domains, report addresses, Access identifiers or
secrets in a public fork. The examples below use reserved domains and placeholders.

## Bootstrap in one command

After `just setup` (or `npm ci`) and `npx wrangler login`, bootstrap storage, Queues, migrations
and the five core Workers (`public`, `processor`, `ingest`, `report_auth_dns`, `app`) with one
command. Pass `--with-smtp-probe` (requires local Docker for Cloudflare Containers) to deploy
`smtp_probe` alongside them, or `--skip-gate` to skip the pre-bootstrap client asset build if
`dist/client` is already current. The `mcp`, `relay_control` and `relay` Workers are not part of
this bootstrap and are deployed separately only if you use them.

```sh
just bootstrap \
  --config wrangler.jsonc \
  --prefix <instance-prefix> \
  --reporting-domain <reporting-domain> \
  --application-host <app-host> \
  --admin-identities-file <private-mode-0600-file> \
  --public-host <public-policy-and-tls-host>
```

Before running the command, create the administrator-source file outside the repository with mode
`0600`. It contains one or more comma-separated Access identity keys. Bootstrap validates that source
before it creates a remote resource, writes its contents only to an ephemeral mode-`0600` app secrets
file outside the checkout, deploys that file only with the app Worker, and then removes the generated
file. Bootstrap preserves the administrator-source file; it is operator-owned private configuration.
Do not put its contents in `wrangler.jsonc`, a command argument, a tracked document, or a shell log.

For a fresh installation whose D1 and R2 storage must use the EU jurisdiction, add
`--jurisdiction eu`. The flag is create-time only. It does not retrofit existing resources, cover
KV or Worker compute, or make this release's existing `TenantCoordinator.getByName` Durable Object
path EU-pinned. The full storage-layer boundary is documented in
[Data residency](data-residency.md).

Bootstrap builds client assets (`npm run build`, unless `--skip-gate` is passed) rather than running
the full developer test and policy gate. It then discovers or creates one D1 database, three R2
buckets (`<prefix>-archive`, `<prefix>-reference-data`, `<prefix>-hosted-assets`), one KV namespace
and two Queues; rewrites all cross-Worker Durable Object, service and Workflow bindings plus
`PUBLIC_HOSTED_ASSET_ORIGIN` and `TELEMETRY_SERVICE_NAME`; strips owner-specific
`OTLP_EXPORT_ENDPOINT`, `destinations`, `send_email` and `secrets_store_secrets`; writes the
resolved configuration to a durable, gitignored mode-`0600` file
(`.wrangler/wrangler.selfhost.json` by default, or `--output <path>`); preflights each selected
Worker with `wrangler deploy --dry-run`; applies pending D1 migrations; and deploys them in valid
Durable Object dependency order (`public` before `processor`, with `smtp_probe` first when
`--with-smtp-probe` is enabled). Bootstrap temporarily omits `CHAT_PRODUCT` from `public`
and `PENDING_CHANGE_DETECTOR` from `processor`. Once `app` exists, it redeploys `processor`
and then `public` with the full configuration. If deployment stops between these steps,
rerun bootstrap to restore the missing callbacks.
Bootstrap never edits `wrangler.jsonc`. Resource creation, migrations and
Worker deploys are all safe to repeat. If any command fails, fix the reported cause and run the same
command again; already-created resources are discovered and reused, and no cleanup or state file
repair is needed.

The command finishes by printing these genuinely manual steps:

1. Set the remaining app Access secrets and the report-authorization DNS secrets described in **Set
   Worker secrets** below. Bootstrap has already installed the configured administrator source on the
   app Worker. Configure notification and webhook secrets only when those delivery channels are enabled.
2. Create and test the Access allow policy for the app host. Keep the public Worker outside Access
   and keep in-code JWT verification enabled. Authenticate as the configured administrator, grant the
   automation identity its role through `PUT /api/v1/roles/<identity>`, then read the assignment back
   through `GET /api/v1/roles`. Do not insert the role row directly.
3. Onboard the reporting domain in Email Routing and route its catch-all to the ingest Worker. Add
   exact human-address rules first if the same zone receives mail for people.
4. Attach the app custom hostname only to the authenticated app Worker and the public hostname only
   to the anonymous public Worker, then confirm valid certificates for both. This DNS/custom-host
   step is manual by design.
5. Add account-specific outbound-email, Secrets Store and OTLP bindings to your private
   configuration if those capabilities are required, then redeploy. Bootstrap deliberately removes
   the repository owner's account-specific copies from the resolved config.
6. If you passed `--with-smtp-probe`, configure `SMTP_PROBE_SIGNING_IDENTITIES` on `processor` and
   `SMTP_PROBE_VERIFYING_IDENTITIES` on `smtp_probe`. Deploy `mcp`, `relay_control` and `relay`
   separately only if you use those surfaces.
7. Add a monitored domain, publish its generated DMARC and external-authorization DNS records, and
   perform the synthetic ingest and anonymous public-boundary checks in **Verify ingest end to end**.

Sections 1 through 6 below remain the detailed configuration and manual-command reference. They are
useful when customising the generated shape or diagnosing a stopped bootstrap; they are not a second
provisioning procedure that must be completed after the command.

## What gets deployed

The nine Workers and what each one does are listed in
[Architecture](../architecture/overview.md#nine-workers-one-deployable-boundary-each), and the
bindings each one declares in the [Configuration reference](../operations/configuration.md#bindings).
The binding names are code contracts. Keep them unchanged even when you rename the underlying
Cloudflare resources.

## 1. Prepare the checkout

Clone your private deployment fork, install the exact dependencies, and authenticate Wrangler:

```sh
git clone <your-private-fork-url> trustheader
cd trustheader
npm ci
npx wrangler login
```

Review `wrangler.jsonc` before creating anything. Replace every deployment-specific value while
keeping the binding names. In particular:

- give all nine deployable Workers (or the subset you deploy) names unique to your account; bootstrap
  derives names for the five core Workers plus optional `smtp_probe` (and rewrites `mcp`,
  `relay_control` and `relay` when present);
- set the D1 database name, all three R2 bucket names (`archive`, `reference-data`, `hosted-assets`),
  both Queue names, the KV-backed `CACHE`, and the Analytics Engine dataset name;
- make `env.app.durable_objects.bindings[0].script_name` match the processor Worker name, and
  `env.processor.durable_objects.bindings[1].script_name` (`RELEASE_PROOF_STATE`) match the public
  Worker name;
- set `REPORTING_DOMAIN` to the Email Routing domain and `APPLICATION_BASE_URL` to the app's HTTPS
  origin;
- replace the app and public custom-domain routes;
- choose a stable rate-limit namespace identifier for `TLSRPT_RATE_LIMITER` and keep its configured
  limit unless you have measured a reason to change it;
- either create OTLP destinations matching the names under every `observability` block or remove the
  `destinations` arrays; and
- choose `reject`, `drop` or `forward` for `OUT_OF_SCOPE_MAIL_DISPOSITION`. `reject` is the safest
  default. `forward` also requires a verified Email Routing destination and a Worker secret.

Do not change `DEFAULT_TENANT_ID` from `default` for a single-tenant installation. Keep the raw and
decompressed byte ceilings unless you have reviewed the ingest hardening contract. Lower limits are
safe but will triage reports that exceed them; higher limits increase memory, CPU and denial-of-
service exposure.

## 2. Create the storage and delivery resources

For an EU-pinned instance, read [Data residency](data-residency.md) before you create anything.

Choose private resource names. If you did not choose the [EU jurisdiction](data-residency.md), create one D1
database and three R2 buckets now; otherwise those four resources already exist. Every installation
then creates one KV namespace and two Queues:

```sh
# Omit these four commands when the EU-jurisdiction commands above created them.
npx wrangler d1 create <d1-database-name>
npx wrangler r2 bucket create <archive-bucket-name>
npx wrangler r2 bucket create <reference-data-bucket-name>
npx wrangler r2 bucket create <hosted-assets-bucket-name>

npx wrangler kv namespace create <cache-namespace-name>
npx wrangler queues create <ingest-queue-name>
npx wrangler queues create <ingest-dlq-name>
```

Save the D1 database ID and KV namespace ID printed by Wrangler in your password manager or CI secret
store. The tracked configuration intentionally omits both IDs. R2 and Queue bindings use the names
you put in `wrangler.jsonc`.

Analytics Engine needs no separate create command; the configured dataset exists when a bound Worker
first writes to it. The rate-limit binding is declared in the public Worker configuration and needs
no separately provisioned object. The `TenantCoordinator` Durable Object class and its SQLite
storage are created by the processor Worker's `v1` migration on first deployment.

The cron triggers are also configuration-owned. The processor has a daily trigger, a second trigger
at 15:17 UTC that adds an assessment run when `ASSESSMENT_SCHEDULE` is `twice-daily`, and a
five-minute trigger for scheduled work. The app has a daily trigger that retries removal of stale external DMARC
authorization records and refreshes automatic hosted SPF targets.

## 3. Resolve private resource IDs and validate all bundles

Before resolving production configuration, [set the required notification email destinations](../operations/deployment.md#migrate-notification-email-destinations-before-the-next-release).
The repository resolver injects private production identifiers and hostnames from
`DEPLOYMENT_PROTECTED_CONFIG` into an ephemeral file outside the repository (or `--preflight` for a
credential-free local dry run):

```sh
SELF_HOST_DIR="$(mktemp -d)"
SELF_HOST_CONFIG="$SELF_HOST_DIR/wrangler.resolved.json"
node scripts/ci/resolve-config.mjs \
  --input wrangler.jsonc \
  --output "$SELF_HOST_CONFIG" \
  --deployment-environment production
```

Build the browser assets, run the repository gate, then preflight each deployable against the
resolved configuration:

```sh
just check
for worker_env in ingest processor report_auth_dns app public; do
  npx wrangler deploy --dry-run --config "$SELF_HOST_CONFIG" --env "$worker_env"
done
```

The gate builds `dist/client`; the second loop repeats only the deploy preflight against the resolved
remote-resource configuration.

Do not continue on a failed gate or dry run. A dry run proves that code and bindings can be bundled;
it does not prove that DNS, Email Routing, Access or secrets are correct.

## 4. Apply every D1 migration

Apply the numbered migrations through the processor environment, which owns the D1 migration
directory:

```sh
npx wrangler d1 migrations apply DB \
  --remote \
  --config "$SELF_HOST_CONFIG" \
  --env processor
```

Confirm that Wrangler reports no unapplied migrations before enabling inbound mail. Never edit an
applied migration. Repair a schema by adding a new forward migration; see `migrations/README.md` for
the destructive-recovery boundary.

## 5. Bootstrap the core Workers; deploy optional Workers separately

The checked-in CI workflow uploads versions without reconciling routes or custom domains. It is for
routine releases after bootstrap, not the first deployment. Deploy `public` before `processor`
because `processor` binds `RELEASE_PROOF_STATE` owned by `public`; deploy `processor` and
`report_auth_dns` before `app` because `app` binds `TENANT_COORDINATOR` on `processor` and
`REPORT_AUTH_DNS` on `report_auth_dns`. If you enable live port-25 probing (requires Docker), deploy
`smtp_probe` first.

For a manual installation with the standard bindings, use `jq` to make a private copy without
the two callbacks to `app`. Use that copy only for the first deployments of `public` and
`processor`. The final two deployments connect both callbacks to the new `app` Worker.

```sh
# Optional (requires Docker / Cloudflare Containers):
# npx wrangler deploy --config "$SELF_HOST_CONFIG" --env smtp_probe
STAGED_CONFIG="$SELF_HOST_DIR/staged.json"
(umask 077 && jq 'del(.env.public.services[] | select(.binding == "CHAT_PRODUCT")) |
  del(.env.processor.services[] | select(.binding == "PENDING_CHANGE_DETECTOR")) |
  del(.env.public.services, .env.processor.services | select(. == []))' \
  "$SELF_HOST_CONFIG" > "$STAGED_CONFIG")
npx wrangler deploy --config "$STAGED_CONFIG" --env public
npx wrangler deploy --config "$STAGED_CONFIG" --env processor
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env ingest
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env report_auth_dns
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env app
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env processor
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env public
```

These commands are the core bootstrap order. `mcp`, `relay_control` and `relay` are optional and
not included in `scripts/bootstrap/bootstrap.mjs`; after setting `MCP_AUTH_TOKEN` on the private
`mcp` environment, deploy it separately and verify its dedicated endpoint as described in
[Read-only MCP access](mcp.md):

```sh
npx wrangler secret put MCP_AUTH_TOKEN --config "$SELF_HOST_CONFIG" --env mcp
npx wrangler deploy --config "$SELF_HOST_CONFIG" --env mcp
```

Confirm in the Cloudflare dashboard that:

- the processor is the consumer for both Queues and the ingest Queue uses the configured DLQ;
- the app binding points to the processor's `TenantCoordinator` class;
- the app's service binding resolves to the deployed `report_auth_dns` Worker;
- the app and public custom domains are active with valid certificates;
- the processor and app cron triggers exist; and
- the public Worker is not covered by an Access application.

The app fails closed until its Access secrets are set. That temporary failure is safer than exposing
the dashboard during bootstrap.

## 6. Set Worker secrets

Wrangler prompts for each value without writing it to the configuration file. Set the app's Access
issuer and audience:

```sh
npx wrangler secret put ACCESS_TEAM_DOMAIN --config "$SELF_HOST_CONFIG" --env app
npx wrangler secret put ACCESS_POLICY_AUD --config "$SELF_HOST_CONFIG" --env app
```

`ACCESS_TEAM_DOMAIN` is the complete HTTPS team origin, such as
`https://<team-name>.cloudflareaccess.com`, with no path. `ACCESS_POLICY_AUD` is the exact AUD tag
shown for the Access application.

Bootstrap has already set `ACCESS_ADMIN_IDENTITIES` from the required private administrator-source
file. Do not replace it with a D1 insert: use the configured administrator to assign every subsequent
human or automation role through the product roles route.

To let TrustHeader create and later remove external DMARC authorization records, create a
least-privilege API token with DNS Read and DNS Edit on the **reporting zone only**, then set it and
that zone's ID:

```sh
npx wrangler secret put REPORT_AUTH_DNS_TOKEN --config "$SELF_HOST_CONFIG" --env report_auth_dns
npx wrangler secret put REPORT_AUTH_ZONE_ID --config "$SELF_HOST_CONFIG" --env report_auth_dns
```

If `OUT_OF_SCOPE_MAIL_DISPOSITION` is `forward`, verify the destination in Email Routing first and
set it on the ingest Worker:

```sh
npx wrangler secret put OUT_OF_SCOPE_MAIL_FORWARD_TO \
  --config "$SELF_HOST_CONFIG" \
  --env ingest
```

Production deployments require `WEBHOOK_SIGNING_SECRET`: generic webhook delivery fails closed and
sends nothing when the secret is absent or empty. Generate one high-entropy value outside the
repository and store the same value as a secret on both Workers that can deliver notifications:

```sh
npx wrangler secret put WEBHOOK_SIGNING_SECRET --config "$SELF_HOST_CONFIG" --env processor
npx wrangler secret put WEBHOOK_SIGNING_SECRET --config "$SELF_HOST_CONFIG" --env app
```

Secrets survive later version uploads. Do not also put these names under `vars`: a deploy would
replace the secret with a committed value.

## 7. Configure Access for the app Worker

In Zero Trust, create an Access application whose destination is the app Worker itself, or its exact
custom hostname if Worker destinations are unavailable in your account. Attach an allow policy for
your intended identities and test the login flow.

Cloudflare adds the signed token to `Cf-Access-Jwt-Assertion`. TrustHeader independently validates
the token's RS256 signature against the team JWKS, plus its issuer, audience and expiry. Keep this
in-code verification enabled even when the edge policy works: hostname-scoped Access alone does not
cover every Worker route, preview URL or `workers.dev` hostname that could be enabled later.

Do not add the ingest, processor or public Worker to this Access application. In particular,
`/.well-known/mta-sts.txt` and `POST /v1/tls` must remain reachable by anonymous third-party mail
infrastructure.

Verification:

1. An unauthenticated browser request to the app hostname should enter the Access login flow.
2. After login, `https://trustheader.example.com/api/health` should return `{"status":"ok"}`.
3. A request that reaches the Worker without `Cf-Access-Jwt-Assertion` must return an access error;
   it must never return the dashboard or API data.

See [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [validating Access JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

## 8. Configure Email Routing

Email Routing only works for domains using Cloudflare DNS. In **Email Service > Email Routing**,
onboard the reporting domain or reporting subdomain and allow Cloudflare to add its MX, SPF and DKIM
records. Wait until the dashboard shows the domain as active.

Create a catch-all rule for the reporting domain whose action sends mail to the ingest Worker.
Central report addresses use an unpredictable 48-character local part, so a small list of exact
address rules is not sufficient. If the zone also receives mail for people, create exact human
address rules first; the ingest Worker still rejects, drops or forwards any envelope recipient
outside `REPORTING_DOMAIN` before writing to R2.

Cloudflare's current setup steps are in
[Route emails](https://developers.cloudflare.com/email-service/get-started/route-emails/), and the
subdomain-specific flow is in
[Email Routing subdomains](https://developers.cloudflare.com/email-service/configuration/subdomains/).

If you want outbound email alerts, separately onboard an Email Sending domain and keep the `EMAIL`
bindings on the app and processor Workers. The sender must belong to an onboarded domain. Inbound
Email Routing being active does not by itself authorize arbitrary outbound sending.

## 9. Add a monitored domain and publish DMARC records

Sign in to the app and add a domain you control. TrustHeader generates either a central report
address of the form `<48-hex-token>@<reporting-domain>` or a per-zone address. Add the generated
`mailto:` URI to the existing `rua` tag at `_dmarc.<monitored-domain>`; do not replace unrelated DMARC
tags or weaken the existing policy.

On **Monitored domains**, search by domain name, filter by status or health, and sort by domain,
health, status or routing. The count shows how many domains match. Open a domain to copy the host
names and values in its required DNS records.

After adding a domain, choose **Open setup journey** to continue its setup. On the domain's
**Subdomains** page, an observed subdomain that is already monitored links to its records. For another
observed subdomain, **Add monitored domain** opens the add form with its name filled in. An uncovered
subdomain also offers a non-sending lockdown review; the proposed records target the monitored parent.
Add the subdomain as a monitored domain to manage it independently.

**Managed records and rollback** shows the latest DNS comparison and read-only earlier changes from
up to 12 stored snapshots, newest first. The displayed times are observation times, not the times a
record changed. Comparisons omit a lookup if it was not checked in either snapshot; that does not
mean the record was absent. Earlier comparisons also omit unresolved lookups. The latest comparison
can show changes involving an unresolved lookup.
Only an eligible service-managed record in the latest comparison can be restored.

If a DNS provider is configured on the server, an active domain also offers **Publish via DNS
provider**. This publishes the customer-owned TXT records in the most specific accessible zone;
credentials stay on the server. A confirmed publication has passed DNS read-back, but independent
domain verification still decides whether the domain is verified. If the provider lists a different
DMARC policy or more than one policy at the same name, publication leaves the policy unchanged and
unconfirmed. Consolidate multiple policies into one valid record and add the generated address to its
`rua` list. Verification remains incomplete for multiple or invalid policies, even when the expected
address is present; correct the record before verifying again. If publication is otherwise unconfirmed,
wait for propagation and select **Verify DNS now**. If no accessible zone covers the domain, the
provider is unavailable, or publication fails, use the required DNS records table to publish
manually. A failed publication may have written some records, so check DNS before retrying.

When the reporting destination is outside the monitored domain's organizational domain, receivers
also require this TXT record in the **reporting zone**:

```text
<monitored-domain>._report._dmarc.<reporting-domain> TXT "v=DMARC1;"
```

With `REPORT_AUTH_DNS_TOKEN` and `REPORT_AUTH_ZONE_ID` configured, the app publishes this record when
the domain is onboarded. The monitored domain's operator cannot publish it in the reporting zone;
that is why the reporting platform owns this write. This is the external-destination authorization
defined by [RFC 9990 section 4](https://www.rfc-editor.org/rfc/rfc9990.html#section-4).

SMTP TLS reporting is optional. To receive TLS-RPT reports for a monitored domain, publish a
`v=TLSRPTv1` TXT record at `_smtp._tls.<monitored-domain>` pointing `rua=` to either the public
Worker's HTTPS `/v1/tls` endpoint or the monitored domain's generated `mailto:` report address
(or both, comma-separated):

```text
_smtp._tls.<monitored-domain> TXT "v=TLSRPTv1; rua=https://mta-sts.mail.example/v1/tls"
```

```text
_smtp._tls.<monitored-domain> TXT "v=TLSRPTv1; rua=mailto:<report-address>"
```

Mail-delivered TLS-RPT attachments sent to `<report-address>` enter through Email Routing and the
`ingest` Worker, while HTTPS submissions to `/v1/tls` enter through the `public` Worker. RFC 8460
defines no external-destination DNS authorization mechanism for TLS reporting, so neither `https:`
nor `mailto:` requires a separate `_report` TXT record.

If you publish MTA-STS for the monitored domain, its policy must be available without authentication at
`https://mta-sts.<monitored-domain>/.well-known/mta-sts.txt` with a valid certificate for that exact
hostname. The tracked configuration serves only the one exact custom domain in `wrangler.jsonc`;
it does not provision `mta-sts.<monitored-domain>` hostnames. A multi-domain installation must
provision and route each exact custom hostname, or complete the separate custom-hostname automation,
before enabling MTA-STS for that domain.

## 10. Verify ingest end to end

Do not call the deployment complete after a bundle check. Prove the actual external path:

1. Open tails for both Workers in separate terminals:

   ```sh
   npx wrangler tail <ingest-worker-name>
   npx wrangler tail <processor-worker-name>
   ```

2. `test/fixtures/ingest/deviations/compressed-ipv6.xml` hardcodes `example.invalid` as its
   policy domain (`<policy_published><domain>`) and record domains, which is unmonitored unless
   replaced. Copy it to a temporary file outside the repository and substitute an active
   `<monitored-domain>` from Section 9 before sending it from a mailbox outside Cloudflare Email
   Routing to the generated report address as an XML attachment. Leave the checked-in fixture
   unchanged, remove the temporary file afterwards, and do not use anything from `report-inbox/`:

   ```sh
   SYNTHETIC_DMARC="$(mktemp "${TMPDIR:-/tmp}/synthetic-dmarc-XXXXXX.xml")"
   sed 's|>example\.invalid<|><monitored-domain><|g' \
     test/fixtures/ingest/deviations/compressed-ipv6.xml > "$SYNTHETIC_DMARC"
   ```

3. Confirm the ingest tail records an archive write followed by a queue enqueue. Confirm the
   processor tail records queue processing rather than a retry or dead letter. Email acceptance at
   Email Routing and the `ingest` Worker confirms only admission, R2 archival, and `INGEST_QUEUE`
   enqueue - it does not mean the report was stored under a monitored domain.
4. Query D1 through the processor environment:

   ```sh
   npx wrangler d1 execute DB \
     --remote \
     --config "$SELF_HOST_CONFIG" \
     --env processor \
     --command "SELECT report_type, policy_domain, received_at FROM report ORDER BY id DESC LIMIT 5"
   ```

   If `report` has no new row for `<monitored-domain>`, query `ingest_triage` through the same
   environment to inspect unmonitored or failed arrivals:

   ```sh
   npx wrangler d1 execute DB \
     --remote \
     --config "$SELF_HOST_CONFIG" \
     --env processor \
     --command "SELECT id, kind, policy_domain, error_code, error_detail, reprocess_status, received_at FROM ingest_triage ORDER BY id DESC LIMIT 10"
   ```

   When the `processor` Worker parses a DMARC or TLS report whose `policy_domain` is not an active
   row in `monitored_domain` (such as an unmodified `example.invalid` fixture), it writes no row to
   `report` and instead records an `unmonitored` row (`error_code` `unmonitored-domain`) in
   `ingest_triage`.

5. Sign in to the app and confirm that the same synthetic report is visible in **Monitoring →
   Reports** for `<monitored-domain>`. **Monitoring → Reports** and **Needs triage** (backed by
   `GET /api/v1/report-surface`) show only stored reports and triage rows attributed to a selected
   active monitored domain, so `unmonitored` rows are hidden from that console view. Check
   **Monitoring → Reports → Needs triage** for triage rows attributed to `<monitored-domain>`, and
   check **Diagnostics** (`GET /api/v1/diagnostics`) for tenant-wide **Active unresolved payloads**
   counts and **Review unresolved dead letters (admin)** (`GET /api/v1/diagnostics/dead-letters`).
6. Publish the real monitored domain's `rua` and external-authorization records, then confirm that a
   genuine reporter's next aggregate report takes the same archive, Queue, D1 and dashboard path.

The synthetic check proves Email Routing, the email Worker, R2, Queues, the processor, D1 and the app
read path. The later genuine report proves that public DNS authorization is correct. Neither proof
may be replaced by “the deploy command succeeded.”

Also test the anonymous public boundary. `test/fixtures/ingest/tlsrpt/registered-result-types.json`
also sets `"policy-domain": "example.invalid"`, so write a temporary copy outside the repository with
`"policy-domain"` set to your active `<monitored-domain>` before posting to `/v1/tls`, then remove
the temporary file afterwards:

```sh
just mta-sts-reachability mta-sts.mail.example

SYNTHETIC_TLS="$(mktemp "${TMPDIR:-/tmp}/synthetic-tls-XXXXXX.json")"
sed 's/"policy-domain": "example\.invalid"/"policy-domain": "<monitored-domain>"/' \
  test/fixtures/ingest/tlsrpt/registered-result-types.json > "$SYNTHETIC_TLS"

curl -i https://mta-sts.mail.example/.well-known/mta-sts.txt
curl -i -X POST \
  -H 'content-type: application/tlsrpt+json' \
  --data-binary @"$SYNTHETIC_TLS" \
  https://mta-sts.mail.example/v1/tls
```

The policy request returns `200` with `content-type: text/plain` only after a policy has been
published for that host. An unconfigured host can return `404`; an Access login page or redirect is
always a configuration error. A valid TLS report returns HTTP `201` (accepted) and follows the same
R2 and Queue pipeline. An HTTP `201` acceptance response does not mean the report was stored under
a monitored domain; if `policy-domain` does not match an active monitored domain, the processor
writes an `unmonitored` (`unmonitored-domain`) row to `ingest_triage` instead of `report`, which
you inspect with the `ingest_triage` D1 query above.

Before considering a hosted policy hostname ready, add a zone custom rule at the
`http_request_firewall_custom` entrypoint. Use action `skip`, enable logging, select products `bic`,
`hot`, `securityLevel`, `uaBlock`, and `zoneLockdown`, and use this expression:

```text
(starts_with(http.host, "mta-sts.")) or (http.request.uri.path eq "/.well-known/mta-sts.txt") or (http.request.uri.path eq "/v1/tls")
```

This keeps Browser Integrity Check enabled elsewhere while allowing anonymous mail infrastructure
to fetch a policy and reach the TLS-report Worker regardless of its normal client signature. Run the
named `just mta-sts-reachability` check after every new hosted hostname is routed; one working client
does not prove the public surface.

An edge rejection is visible after the fact in Cloudflare Security Events and in the
`firewallEventsAdaptive` GraphQL dataset, where `source: bic`, the action, request path, timestamp,
and User-Agent identify the Browser Integrity Check decision. It cannot appear in Worker logs because
the Worker did not run. Keep logging enabled on the skip rule so matching skip events are available
in Security Events. Treat these event surfaces as diagnostic evidence rather than a complete traffic
census.

## 11. Enable routine CI deployment

This repository publishes releases and deploys nothing. To automate upgrades, use a private repository
of your own whose workflow checks out a release tag and runs the
[deployment steps](../operations/deployment.md) in order. Give it a protected `release` environment
with these secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`
- `DEPLOYMENT_PROTECTED_CONFIG` with the database and namespace identifiers and the
  [notification email destinations](../operations/deployment.md#migrate-notification-email-destinations-before-the-next-release)

Use a least-privilege deployment token capable of uploading all nine Workers (or the subset you
deploy) and managing their declared bindings, Queues and D1 migrations. The application and ingest
runtime secrets remain on their Workers; they do not belong in GitHub.

Such a workflow builds the assets, resolves protected identifiers and hostnames into an ephemeral
configuration, preflights the bundles, applies D1 migrations, uploads versions, and deploys them in
dependency order. It does not create resources, Email Routing rules or Access policies.

For a public-Worker change, verify the existing anonymous policy and TLS-report endpoints before
deploying the new public version, then check them again afterward. A public endpoint is used by
third-party mail infrastructure and must not be protected by a dashboard health check alone.

## Troubleshooting

### Reports never arrive: missing external DMARC authorization

This is the most common silent failure. A receiver ignores an external `rua` destination when it
cannot find a valid authorization TXT record; it does not send a report that the ingest pipeline can
log.

Check the exact constructed name:

```sh
dig +short TXT <monitored-domain>._report._dmarc.<reporting-domain>
```

It must return a record beginning with `v=DMARC1`; `"v=DMARC1;"` is the repository's generated value.
The record belongs in the reporting zone, not the monitored domain's zone. If automatic publication
failed, verify that `REPORT_AUTH_ZONE_ID` names the reporting zone and that
`REPORT_AUTH_DNS_TOKEN` has DNS Read and DNS Edit only there. A record at
`_report._dmarc.<monitored-domain>`, a record in the customer zone, or one missing the monitored
domain prefix does not authorize the destination.

### Email Routing receives nothing

- Confirm the reporting domain is active under Email Routing and its Cloudflare-managed MX records
  are present.
- Confirm the catch-all action targets the ingest Worker, not an external mailbox.
- Confirm the SMTP envelope recipient is inside `REPORTING_DOMAIN`; the Worker intentionally rejects
  unrelated recipients before archive or Queue work.
- If forwarding out-of-scope mail, confirm the destination is verified and
  `OUT_OF_SCOPE_MAIL_FORWARD_TO` exists. Otherwise switch to `reject` or `drop`.
- Cloudflare rejects inbound messages larger than 25 MiB. The application also enforces its own raw
  and decompressed limits.

### R2 contains a message but D1 has no report

The edge path worked and processing did not complete. Tail the processor, inspect the ingest DLQ and
query `ingest_triage`. Common causes are a malformed attachment, a payload limit, missing D1
migrations, an unavailable binding, or repeated queue failure. Do not replay by bypassing the
processor; repair the cause and reprocess the archived object through the normal path.

### D1 reports `no such table` or a migration error

Run `wrangler d1 migrations apply DB --remote` with the **processor** environment and the resolved
configuration. Check the target database ID before applying anything. Never “fix” production by
editing a numbered migration that has already run.

### Access redirects forever, or the app returns 401/403/500

- Confirm the Access application covers the app Worker or exact app hostname and its allow policy
  matches the signed-in identity.
- Confirm `ACCESS_TEAM_DOMAIN` is an HTTPS `*.cloudflareaccess.com` origin with no path.
- Copy the app's AUD tag exactly into `ACCESS_POLICY_AUD`; do not use an application name or client
  ID.
- A 401 means the Worker did not receive a JWT. A 403 usually means verification failed. A 500 on an
  otherwise valid request indicates invalid or missing Access configuration.
- Do not work around the error by removing in-code verification or by putting the public Worker
  behind Access.

### A deploy cannot resolve a binding

- Re-run `scripts/ci/resolve-config.mjs` with the correct D1 and KV identifiers.
- Check that R2 bucket and Queue names in `wrangler.jsonc` exactly match the created resources.
- Check that the app's Durable Object `script_name` exactly matches the processor Worker name and
  that the processor was deployed first.
- Configure the named OTLP destinations or remove their `destinations` arrays.
- Build `dist/client` before deploying the app Worker.

### The public endpoint redirects or returns 503

The public Worker must have no Access application. A `503` from `/v1/tls` indicates missing runtime
bindings or an invalid byte ceiling; a `503` from the MTA-STS path indicates a missing D1 binding.
Confirm `DB`, `ARCHIVE`, `INGEST_QUEUE`, `TLSRPT_RATE_LIMITER`, `MAX_RAW_REPORT_BYTES` and
`MAX_DECOMPRESSED_BYTES` are present in the public environment. A policy `404` is different: it means
no policy is published for the request host.

### No telemetry appears

Destination names in `wrangler.jsonc` must exactly match OTLP destinations created in the Cloudflare
dashboard. `persist: true` also retains events in Cloudflare's dashboard; `persist: false` exports
without retaining them there. See
[OpenTelemetry export](https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/).

## Updating an installation

Follow the [supported upgrade path](../operations/deployment.md#supported-upgrade-path).
