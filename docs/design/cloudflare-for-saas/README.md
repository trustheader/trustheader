---
kind: design
reader: contributor
design_status: approved
---

# Cloudflare for SaaS zone setup

This page records a design. For how it works today, see
[Self-hosting: add a monitored domain](../../operators/self-hosting.md#9-add-a-monitored-domain-and-publish-dmarc-records).

This is the attended setup design for serving customer-controlled vanity hostnames through the
public Worker. It records prerequisites, resource shapes, ordering, evidence, and rollback. It does
not authorize an unattended platform change.

All names and addresses below are reserved examples. An attended run resolves the real account,
zone, Worker, and customer hostname at run time and keeps them out of this repository.

## Scope and boundary

The intended request path is:

```text
reports.customer.example
  CNAME fallback.saas.example
    -> Cloudflare for SaaS custom hostname
      -> Worker route */*
        -> public Worker
          -> response, or fallback-origin resolution when the Worker passes through
```

The `*/*` route belongs on the platform zone represented here by `saas.example`. It must reference
the public Worker, never the authenticated application Worker. The route matches every inbound
hostname and path reaching that zone, including vanity hostnames whose customer-side Cloudflare
CNAME is either proxied or DNS-only. A dedicated platform zone is the safest shape. If the zone has
other traffic, the attended design must inventory it and create explicit route exclusions before
adding the catch-all.

The fallback origin is a Cloudflare for SaaS routing prerequisite. Its `active` status means that
Cloudflare is ready to send traffic to its DNS record; it does not prove that the target origin is
healthy. When the Worker is the origin and should answer every request, Cloudflare documents a
dummy proxied fallback record. This design uses the reserved example `A 192.0.2.0` for
`fallback.saas.example`. An attended run may instead select a real reachable origin, but must test
that origin separately.

## Exact prerequisites

Do not begin mutation until every item is satisfied and recorded in the attended run log.

1. The Cloudflare account and the active platform zone are unambiguously identified. The zone is
   preferably dedicated to this SaaS traffic.
2. Cloudflare for SaaS is enabled for the zone. Free, Pro, and Business enablement requires payment
   information; Enterprise commercial terms and limits are confirmed with the account team.
3. The public Worker is already deployed, has a stable script name, and has been verified on its
   existing route. No Worker deployment is part of this setup.
4. Existing DNS records, Worker routes, custom hostnames, fallback-origin state, and current
   consumers of the zone have been inventoried. Conflicts with `*/*` have an approved exclusion or
   migration plan.
5. A least-privilege credential is available only for the attended session, scoped to the platform
   zone. The required capabilities are DNS write for the fallback record, SSL and Certificates write
   for Cloudflare for SaaS resources, and Workers Routes write for the route. Read access is needed
   for polling and verification. No credential value is recorded in logs or IaC state.
6. The customer has authorized the exact vanity hostname and controls its authoritative DNS. The
   operator can publish the returned ownership and certificate-validation records and can restore
   the previous service record.
7. The onboarding shape is compatible with the plan. A subdomain such as
   `reports.customer.example` can CNAME to `fallback.saas.example`. Apex proxying is an Enterprise
   paid add-on and must not be assumed on Free, Pro, or Business.
8. The certificate-validation method is chosen before creation. The API accepts `http`, `txt`, or
   `email`; a zero-downtime flow should use a supported pre-issuance path such as Delegated DCV, TXT,
   or manual HTTP. The customer's CAA policy has been checked against the selected/default CA.
9. DNS TTLs, the customer's previous record and value, a rollback owner, a maintenance window, and
   stop conditions are written down. Propagation time is included in the window.
10. The current hostname count and expected growth fit the plan quota and approved cost described
    below.

## Attended provisioning sequence

Each phase has a verification gate. Do not continue on a pending, timed-out, ambiguous, or partially
active result.

### 1. Capture the rollback baseline

- Record the previous DNS record for `reports.customer.example`, including type, value, proxy state,
  and TTL.
- Export the platform zone's current DNS record, Worker route, fallback-origin, and custom-hostname
  inventories.
- Confirm that `*/*` will not send an authenticated surface or unrelated zone traffic to the public
  Worker.

### 2. Establish the fallback origin

1. Create a proxied `A`, `AAAA`, or `CNAME` record for `fallback.saas.example` in the platform zone.
   For the Worker-as-origin shape, use the reserved placeholder `A 192.0.2.0` only after confirming
   that the Worker handles every intended request.
2. Designate `fallback.saas.example` as the zone's Cloudflare for SaaS fallback origin.
3. Poll the fallback-origin resource until its status is exactly `active`. Treat errors,
   `deployment_timed_out`, and every pending state as a stop.
4. Test a real origin independently if one was selected. Do not treat fallback-origin activation as
   an origin health check.

### 3. Attach the public Worker

1. Create the Worker route with pattern `*/*` on the platform zone and associate it with the public
   Worker script.
2. Read the route back and verify the exact pattern, zone, and script association.
3. Send a request through the platform hostname and verify the public Worker response and logs before
   creating any customer hostname.

Cloudflare evaluates the Worker route before using the fallback origin. The Worker must therefore
handle arbitrary customer `Host` values safely. A pass-through fetch can reach the fallback origin;
an exception or accidental pass-through must not expose an authenticated application or an
unintended origin.

### 4. Create and validate one custom hostname

1. Create `reports.customer.example` as a Cloudflare for SaaS custom hostname with the selected SSL
   method and `type: dv`.
2. Publish the exact ownership proof returned by the API:
   - DNS pre-validation uses the returned `ownership_verification` TXT name and value, commonly under
     `_cf-custom-hostname.<hostname>`.
   - HTTP ownership validation uses the returned `ownership_verification_http` URL and body.
3. Publish the exact certificate DCV record or response returned in `ssl.validation_records` for the
   chosen method. Ownership validation and certificate validation are separate; one record must not
   be assumed to satisfy both.
4. Poll the custom hostname until both `result.status == "active"` and
   `result.ssl.status == "active"`. One active field is not readiness.
5. Confirm the certificate is issued and valid before DNS cutover. Automatic HTTP validation is
   simpler but can leave a TLS-error window after cutover, so it is not the zero-downtime default.
6. Only after both statuses are active, replace the customer record with the approved CNAME from
   `reports.customer.example` to `fallback.saas.example`.
7. Verify DNS, TLS, HTTP behavior, and Worker execution from outside the operator network.

Cloudflare's pre-validation flow does not apply to Orange-to-Orange custom hostnames; those require
real-time validation. An attended run must detect that case and follow the documented O2O path rather
than forcing the sequence above.

## Hostname ownership and certificate validation

These are independent control planes and independent acceptance gates.

| Gate               | API evidence                                                                                            | What it proves                                                   | What it does not prove                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Hostname ownership | `result.status == "active"`; proof comes from `ownership_verification` or `ownership_verification_http` | The custom hostname has passed Cloudflare's ownership validation | That a certificate is active or customer DNS serves traffic through the platform         |
| Certificate DCV    | `result.ssl.status == "active"`; proof details come from `ssl.validation_records`                       | Cloudflare has issued and activated the hostname certificate     | That the customer CNAME points to the SaaS target or that the Worker response is correct |
| Customer routing   | Authoritative DNS resolves the approved CNAME to `fallback.saas.example`                                | Requests can reach the platform through customer DNS             | That hostname ownership, TLS, or application behavior is healthy                         |

All three must be true. Validation names and values are opaque outputs: consume the exact API
response instead of constructing them from memory. CAA failures, stale DNS, or an incorrect DCV
method are stop conditions, not reasons to cut over early.

## Pricing and quota

Retrieved from Cloudflare's Cloudflare for SaaS plan documentation on **2026-08-20**:

| Plan       | Included custom hostnames | Documented maximum |        Additional hostname price |
| ---------- | ------------------------: | -----------------: | -------------------------------: |
| Free       |                       100 |             50,000 | USD $0.10 per hostname per month |
| Pro        |                       100 |             50,000 | USD $0.10 per hostname per month |
| Business   |                       100 |             50,000 | USD $0.10 per hostname per month |
| Enterprise |                    Custom |             Custom |                           Custom |

The attended run must retrieve this page again before approval because limits and prices are
commercial state, not a durable code contract. Apex proxying is separately described as an
Enterprise paid add-on.

## API and infrastructure-as-code resources

The table names the resources an attended implementation would manage. Paths are shapes only;
`{zone_id}` and `{custom_hostname_id}` are resolved during the run and are never committed.

| Concern                     | REST API shape                                                                                                                        | Terraform resource                           | Pulumi resource                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------- |
| Proxied fallback DNS record | `POST /zones/{zone_id}/dns_records`; read/update/delete the resulting record                                                          | `cloudflare_dns_record`                      | `cloudflare.DnsRecord`                    |
| Fallback-origin designation | `GET`, `PUT`, or `DELETE /zones/{zone_id}/custom_hostnames/fallback_origin`                                                           | `cloudflare_custom_hostname_fallback_origin` | `cloudflare.CustomHostnameFallbackOrigin` |
| Catch-all Worker route      | create/list/get/update/delete under `/zones/{zone_id}/workers/routes` with pattern `*/*` and the public script                        | `cloudflare_workers_route`                   | `cloudflare.WorkersRoute`                 |
| Customer custom hostname    | list/create under `/zones/{zone_id}/custom_hostnames`; get/edit/delete under `/zones/{zone_id}/custom_hostnames/{custom_hostname_id}` | `cloudflare_custom_hostname`                 | `cloudflare.CustomHostname`               |

Use the REST API, Terraform, or Pulumi as the source of mutation for a given resource, not a mixture
that leaves split ownership. IaC must preview the exact plan and preserve the dependency order:
fallback DNS record, fallback designation, Worker route, then custom hostname. Customer-owned DNS
validation and CNAME changes remain attended external steps unless a separately approved integration
owns that DNS.

The custom-hostname API also exposes returned ownership, validation, and status fields. Terraform and
Pulumi model the same resources, but the attended run still needs explicit polling and external DNS,
TLS, and HTTP evidence; an apply success alone is not acceptance.

## Verification evidence

Capture timestamps and sanitized outcomes, not identifiers or tokens.

| Layer                | Required evidence                                                                              | Pass condition                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Product and zone     | Account dashboard/API read and active zone read                                                | Cloudflare for SaaS enabled on the intended active zone and plan approved               |
| Fallback DNS         | Authoritative DNS read plus Cloudflare DNS record read                                         | `fallback.saas.example` is the intended proxied `A`, `AAAA`, or `CNAME`                 |
| Fallback designation | Fallback-origin API read                                                                       | Status exactly `active`; any returned error list is empty                               |
| Worker routing       | Worker route API read                                                                          | Exact `*/*` pattern is associated with the public Worker in the intended zone           |
| Ownership            | Custom-hostname API read                                                                       | `result.status` exactly `active`                                                        |
| Certificate          | Custom-hostname API read and an external TLS handshake using `reports.customer.example` as SNI | `result.ssl.status` exactly `active`; valid chain and hostname coverage                 |
| Customer DNS         | Authoritative DNS query from outside the operator network                                      | Approved CNAME resolves to `fallback.saas.example` after propagation                    |
| HTTP behavior        | External HTTPS request plus Worker logs                                                        | Expected public response, correct `Host` handling, and execution by the intended Worker |
| Security boundary    | Negative requests for authenticated-only paths through the vanity hostname                     | The public Worker does not expose the authenticated application surface                 |
| Regression           | Requests to every pre-existing zone route captured in the baseline                             | No unrelated route or hostname was captured or broken by `*/*`                          |

The final readiness predicate for a customer hostname is all of: hostname status active, SSL status
active, customer DNS pointing to the SaaS target, a valid external TLS handshake, and the expected
public Worker response. A dashboard screenshot, successful IaC apply, fallback `active` result, or one
focused request is insufficient by itself.

## Rollback

Rollback is customer-first and reverses the dependency graph without stranding traffic.

1. Stop new onboarding and preserve the API/IaC outputs and baseline.
2. Restore each customer's previous DNS record first. Wait for authoritative and external resolution,
   then verify that traffic has returned to the previous service.
3. Delete that Cloudflare for SaaS custom hostname only after the restored service is proven. Deleting
   a custom hostname also removes its associated Cloudflare for SaaS certificates.
4. Repeat the customer rollback and deletion for every hosted name. Confirm the custom-hostname
   inventory is empty before changing shared zone resources.
5. Remove the `*/*` Worker route only after no custom hostname or platform-zone consumer depends on
   it. Re-run the baseline route checks.
6. Delete the fallback-origin designation and confirm its deletion completes.
7. Delete the placeholder or real fallback DNS record last, after proving no remaining route or
   hostname uses it.
8. Disable the Cloudflare for SaaS add-on only when the inventory is empty, no consumers remain, and
   the account owner has approved the commercial change.

For IaC, preview the rollback and enforce the same dependency order. Do not use a broad destroy that
can remove unrelated zone resources. If customer DNS cannot be restored or its state is ambiguous,
stop: do not delete Cloudflare-side hostname or certificate state while traffic may still depend on
it.

## Cloudflare for SaaS is not Workers Custom Domains

The two features are not substitutes.

| Property                           | Cloudflare for SaaS custom hostname                                                                   | Workers Custom Domain                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Hostname owner                     | A customer can control a vanity hostname outside the platform operator's zone                         | The operator must own an active Cloudflare zone containing the hostname                                            |
| Intended use                       | Route many customer vanity domains to a SaaS service                                                  | Attach one operator-owned hostname directly to a Worker                                                            |
| DNS relationship                   | Customer normally publishes a CNAME to the SaaS target; apex proxying is an Enterprise add-on         | Cloudflare creates the DNS record for the Custom Domain; it cannot coexist with an existing CNAME at that hostname |
| Matching                           | Custom hostnames can represent customer names outside the zone; a `*/*` Worker route can receive them | Exact-hostname matching only; wildcard hostnames are not supported                                                 |
| Certificate                        | Cloudflare for SaaS issues and tracks a certificate per custom hostname after DCV                     | Cloudflare creates an Advanced Certificate for the Custom Domain                                                   |
| Fit for `reports.customer.example` | Yes, after ownership and certificate validation                                                       | No, unless the operator owns and manages the customer's zone in the same Cloudflare account                        |

Creating a Workers Custom Domain for `fallback.saas.example` would not provision or validate
`reports.customer.example`, and it would conflict with the CNAME-based fallback-origin record shape.

## Documentation searches and absences

The official Cloudflare documentation corpus was queried on 2026-08-20 for:

- plan availability, included and maximum hostname quotas, overage pricing, and enablement
  prerequisites;
- fallback-origin DNS and activation, `*/*` routing, hostname ownership, DCV, zero-downtime ordering,
  and the Workers Custom Domains distinction;
- custom-hostname and fallback-origin API lifecycle operations, Terraform/Pulumi resource coverage,
  verification, deletion, and rollback.

Cloudflare's own documentation did not name Pulumi resources. That search gap was resolved against
the current official Pulumi Cloudflare provider and Registry, which expose `CustomHostname`,
`CustomHostnameFallbackOrigin`, `WorkersRoute`, and `DnsRecord`. No unresolved documentation absence
changes this design. Live account eligibility, existing-resource state, and actual certificate or
routing behavior remain deliberately unproven until an attended run.

## Primary sources

Retrieved 2026-08-20 unless otherwise stated.

### Cloudflare for SaaS and routing

- [Plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)
- [Enable Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/)
- [Getting started](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/getting-started/)
- [Hostname routing and `*/*`](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/hostname-routing/)
- [Hostname validation](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/)
- [Hostname pre-validation](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/pre-validation/)
- [Zero-downtime migration](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/zero-downtime-migration/)
- [Issue and validate certificates](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/)
- [Common API calls](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/common-api-calls/)
- [Remove custom hostnames](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/remove-custom-hostnames/)
- [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

### REST API

- [Create a custom hostname](https://developers.cloudflare.com/api/resources/custom_hostnames/methods/create/)
- [Get custom-hostname details](https://developers.cloudflare.com/api/resources/custom_hostnames/methods/get/)
- [Delete a custom hostname](https://developers.cloudflare.com/api/resources/custom_hostnames/methods/delete/)
- [Get the fallback origin](https://developers.cloudflare.com/api/resources/custom_hostnames/subresources/fallback_origin/methods/get/)
- [Update the fallback origin](https://developers.cloudflare.com/api/resources/custom_hostnames/subresources/fallback_origin/methods/update/)
- [Delete the fallback origin](https://developers.cloudflare.com/api/resources/custom_hostnames/subresources/fallback_origin/methods/delete/)
- [Create a Worker route](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/create/)
- [Create a DNS record](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)

### Infrastructure as code

- Terraform: [`cloudflare_dns_record`](https://github.com/cloudflare/terraform-provider-cloudflare/blob/main/docs/resources/dns_record.md),
  [`cloudflare_custom_hostname`](https://github.com/cloudflare/terraform-provider-cloudflare/blob/main/docs/resources/custom_hostname.md),
  [`cloudflare_custom_hostname_fallback_origin`](https://github.com/cloudflare/terraform-provider-cloudflare/blob/main/docs/resources/custom_hostname_fallback_origin.md),
  and [`cloudflare_workers_route`](https://github.com/cloudflare/terraform-provider-cloudflare/blob/main/docs/resources/workers_route.md)
- Pulumi: [`cloudflare.DnsRecord`](https://www.pulumi.com/registry/packages/cloudflare/api-docs/dnsrecord/),
  [`cloudflare.CustomHostname`](https://www.pulumi.com/registry/packages/cloudflare/api-docs/customhostname/),
  [`cloudflare.CustomHostnameFallbackOrigin`](https://www.pulumi.com/registry/packages/cloudflare/api-docs/customhostnamefallbackorigin/),
  and [`cloudflare.WorkersRoute`](https://www.pulumi.com/registry/packages/cloudflare/api-docs/workersroute/)
