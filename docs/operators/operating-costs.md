---
kind: explanation
reader: operator
---

# Operating costs

This guide is for an operator deciding whether to self-host the platform. It describes the
Cloudflare usage that the application is designed to create; it is not a quotation or a billing
guarantee.

## Short answer

A small deployment monitoring fewer than 10 domains should cost about **$5 USD/month** in Cloudflare
platform charges at the reference volume below. That figure is the Workers Paid account minimum. The
other application components remain inside their included allowances at that size. An external OTLP
telemetry destination, domain registration, and any mail service outside the platform are separate
operator costs.

The Workers Paid plan is mandatory. The Free plan allows only **10 ms of CPU time per invocation**.
The email handler is intentionally small, but the queue consumer that it invokes must stream and
decompress hostile attachments, parse the report, and write the result. That work cannot be made a
reliable 10 ms operation by retrying it or by moving it between Workers. Paid Workers provide a
30-second default CPU limit (up to 5 minutes where the invocation type permits it) and the included
request and CPU allowances used in this guide.

All figures in this guide were checked against Cloudflare's published documentation on
**2026-08-18**. Cloudflare changes prices and included allowances; check the linked source pages
before budgeting or deploying.

## Reference deployment

The feasibility model uses this deliberately conservative small-deployment shape:

| Input                       |                                           Reference volume |
| --------------------------- | ---------------------------------------------------------: |
| Monitored domains           |                                              Fewer than 10 |
| Reports                     | 10–20 per day per domain, or roughly 3,000–6,000 per month |
| Detail rows                 |      20–50 per report, or roughly 60,000–300,000 per month |
| Month used for calculations |                                                    30 days |

The storage and operation estimates below include report rows, detail rows, triage and deduplication
work, the dashboard, and scheduled processing. They are order-of-magnitude planning figures, not a
promise about a particular reporter. The number of unique source IPs is the largest uncertainty:
forwarding paths or an active spoofing campaign can produce far more detail rows from the same mail
volume.

## Component breakdown

The following is the current model for the reference deployment. A `$0` entry means that the usage
fits inside the listed included allowance; it does not mean that the component exists without the
Workers Paid account.

| Component                      | Reference usage                                               | Included allowance and current overage rate                                                                                                                                                            |    Reference cost |
| ------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------: |
| Workers Paid plan              | One account                                                   | $5/month minimum                                                                                                                                                                                       |   **$5.00/month** |
| Worker requests                | Less than 50,000/month                                        | 10 million/month; then $0.30 per additional million                                                                                                                                                    |                $0 |
| Worker CPU                     | Less than 1 million CPU-ms/month                              | 30 million CPU-ms/month; then $0.02 per additional million CPU-ms                                                                                                                                      |                $0 |
| D1 storage                     | About 1.1 GB after 24 months in the model                     | 5 GB-month/month; then $0.75 per additional GB-month                                                                                                                                                   |                $0 |
| D1 rows written                | About 500,000/month                                           | 50 million/month; then $1.00 per additional million rows                                                                                                                                               |                $0 |
| D1 rows read                   | About 10 million/month                                        | 25 billion/month; then $0.001 per additional million rows                                                                                                                                              |                $0 |
| R2 storage                     | About 2.2 GB after 24 months in the model                     | 10 GB-month/month account-wide; then for PAYG Standard storage $0.015 per GB-month through 2026-12-31, $0.0185 per GB-month from 2027-01-01 for new or restarted PAYG subscriptions, and $0.0185 per GB-month from 2027-03-15 for existing PAYG subscriptions (contract rates hold until renewal) |                $0 |
| R2 operations                  | Fewer than 10,000/month                                       | 1 million Class A and 10 million Class B operations/month                                                                                                                                              |                $0 |
| Queue operations               | About 14,000/month                                            | 1 million/month; then $0.40 per additional million operations                                                                                                                                          |                $0 |
| KV                             | About 10,000 writes/month plus cache reads                    | 1 million writes, 10 million reads, 1 million deletes and 1 million lists/month; then $5.00 per million writes/deletes/lists and $0.50 per million reads                                               |                $0 |
| Analytics Engine               | About 160,000 points and fewer than 10,000 read queries/month | 10 million points and 1 million queries included on Paid; announced overages are $0.25/additional million points and $1/additional million queries; billing has not started; retention is three months |      $0 currently |
| Workers Logs and traces        | Minimal, with sampling configured                             | 20 million log events/month on Paid; then $0.60 per additional million; current tracing beta is free, with published billing planned for 2026-10-01                                                    |  $0 in this model |
| Inbound Email Routing          | Report traffic                                                | Unlimited on Free and Paid plans                                                                                                                                                                       |                $0 |
| Outbound Email Service         | About 100 notifications/month                                 | 3,000/month on Paid; then $0.35 per additional 1,000 emails                                                                                                                                            |                $0 |
| Durable Objects                | Light coordination, no held connections                       | 1 million requests and 400,000 GB-seconds/month; then $0.15 per million requests and $12.50 per million GB-seconds                                                                                     |                $0 |
| Container SMTP prober          | Burst-only; not required for passive reporting                | 25 GiB-hours memory, 375 vCPU-minutes and 200 GB-hours disk/month                                                                                                                                      | $0 at this volume |
| Hosted-policy custom hostnames | Fewer than 10 customer hostnames                              | First 100 included on the applicable Cloudflare for SaaS plans; then $0.10 per hostname/month                                                                                                          |                $0 |

The total for this reference deployment is therefore **about $5/month**, before an external
telemetry destination or other operator-specific services.

### What the rows mean

- A queue operation is charged per 64 KB of message data for each write, read, or delete. The
  application sends an R2 pointer rather than a raw report, so one ordinary message is normally
  three operations across its lifecycle. Larger messages consume multiple 64 KB units.
- R2 storage is the permanent raw archive and reference-data store. The 10 GB-month included
  allowance applies at the Cloudflare account level rather than per deployment. For PAYG accounts,
  Standard storage rises from $0.015 to $0.0185 per GB-month on 2027-01-01 for new or restarted
  subscriptions and on 2027-03-15 for existing subscriptions, while contract accounts retain their
  contracted rates until renewal. R2 egress is free, but operation classes differ: writes are
  Class A and reads are Class B. A design that repeatedly reads many small objects can cross an
  operation allowance before it stores much data.
- D1 bills rows scanned, not rows returned. The 10-million-row estimate assumes indexed tenant and
  time-window queries. A query that scans a whole detail table can consume the allowance quickly even
  when the response contains only a few rows.
- Analytics Engine is a rollup and observability store, not the system of record. Its three-month
  retention is why raw reports remain in R2 and detail data remains in D1. Analytics Engine sampling
  also means exact counts must use the stored sample interval rather than an unweighted row count.
- Email Routing itself is unlimited, but invoking a Worker to process routed mail still contributes
  to the Worker request and CPU totals above.
- KV is used for short-lived cache data. It is not suitable for report detail, counters, or dedupe;
  high write rates are the expensive KV shape and KV has no atomic compare-and-swap.
- Static asset delivery is free when it is served directly as a static asset. Requests that run the
  application Worker for authentication or API work are Worker requests and should be included in
  the request budget.

## Costs that scale with volume

The $5 plan minimum is flat. These dimensions scale with activity or retained data:

| Scaling dimension                 | What drives it                                                                      | Practical control                                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Worker requests and CPU           | API traffic, authenticated dashboard requests, report processing and scheduled jobs | Keep the email handler to archive-and-enqueue; process through the retryable queue consumer; keep static assets static |
| D1 rows and storage               | Reports, source rows, assessment history and retention period                       | Keep the required indexes; retain detailed rows for the configured window; measure rows scanned                        |
| R2 storage and operations         | Permanent raw archives, reference-data versions, and reads/writes                   | Stream to R2, retain only the intended current and previous reference objects, and avoid small-object polling          |
| Queue operations                  | Messages and their 64 KB units, including each delivery read/write/delete           | Keep messages as small pointers; batch where appropriate without putting raw payloads in the queue                     |
| KV operations and storage         | Cache churn, especially writes, deletes and list calls                              | Cache immutable or slow-changing values and coalesce writes; never use KV as a database                                |
| Analytics points and query volume | Rollup points and dashboard analytics                                               | Treat it as sampled, short-lived analytics; keep exact history in D1/R2                                                |
| Logs and traces                   | Event count and sampling rate                                                       | Sample traces and verbose logs; set `persist: false` when the external destination is the system of record             |
| Outbound email                    | Notifications and digests                                                           | Keep routine notifications below the included 3,000/month; budget $0.35 per additional 1,000 if needed                 |
| SMTP probing                      | Active container time and provisioned memory/disk                                   | Run probes as short bursts; do not leave a container or connection alive between jobs                                  |
| Hosted policy hostnames           | One custom hostname per customer policy endpoint                                    | Track quota before provisioning and pass the overage to the hosted feature's pricing                                   |

## Containers and the SMTP prober

The SMTP prober is optional. Passive TLS-RPT evidence and DNS checks do not need a container. When
the prober is enabled, it uses a short-lived `lite` instance rather than an always-on process.

The current `lite` shape is 1/16 vCPU, 0.25 GiB memory and 2 GB disk. Paid includes 25 GiB-hours of
memory, 375 vCPU-minutes and 200 GB-hours of disk each month. Additional usage is billed at
$0.0000025 per GiB-second of memory, $0.000020 per vCPU-second of active CPU, and $0.00000007 per
GB-second of disk. Memory and disk use the provisioned allocation while the instance is active;
CPU is based on active usage.

For scale, 1,000 full 60-second `lite` bursts use approximately 4.2 GiB-hours of memory, 62.5
vCPU-minutes at full CPU, and 33.3 GB-hours of disk, which fits inside the Paid allowances. After
those allowances are exhausted, a fully utilised 60-second burst costs at most about **$0.000121**
before Worker request charges. A real probe normally uses less CPU. The cost cliff is keeping the
instance active, not the individual TCP connection; use a short sleep timeout and never run a
persistent prober.

## Hosted policy custom hostnames

Hosted MTA-STS policy serving needs a certificate for the customer's literal
`mta-sts.<customer-domain>` hostname. A single provider-owned hostname or wildcard cannot supply
that certificate for every customer, so each hosted policy endpoint consumes a Cloudflare for SaaS
custom hostname.

The first 100 custom hostnames are included on the Free, Pro and Business Cloudflare for SaaS plans.
Additional hostnames cost $0.10 per hostname per month. The simple estimate is:

```text
monthly hostname charge = max(0, custom hostnames - 100) * $0.10
```

| Custom hostnames | Monthly hostname charge |
| ---------------: | ----------------------: |
|              100 |                      $0 |
|              250 |                     $15 |
|            1,000 |                     $90 |
|           10,000 |                    $990 |
|           50,000 |                  $4,990 |

The published self-service ceiling is 50,000 hostnames, subject to the applicable quota and API
enforcement threshold. This is the clearest volume-linked cost for the hosted feature, so provision
hostnames only after checking current quota usage. A self-hoster that does not offer hosted policy
endpoints does not incur this line.

## The real cost cliffs

### Held connections

An outbound WebSocket or TCP connection keeps a Durable Object active; WebSocket hibernation does not
apply when the Durable Object is the client. Duration is billed by wall-clock time while the socket
keeps the object active, for up to 15 minutes per connection. After 15 minutes the socket can remain
open but no longer keeps the object alive. Repeated or reopened connections can still accumulate
duration continuously, so poll on a scheduled job instead. The same rule applies to a container
prober: a short burst is cheap, an always-on instance is not.

### Unindexed D1 scans

D1 charges for rows scanned. A dashboard query that lacks a usable tenant/time index can scan the
whole table on every page load. That may be invisible in development and become the dominant bill at
production size. Index design is therefore a cost control as well as a latency control.

### Retention and the D1 database ceiling

The reference model is about 1.1 GB after 24 months, but a deployment with unusually many source IPs
or no retention window can grow much faster. D1 has a 10 GB per-database technical ceiling in the
platform findings. Keep raw history in R2, keep the D1 detail window bounded, and monitor stored data
before approaching the ceiling.

### Custom-hostname growth

The hosted-policy line is flat through 100 customer hostnames and then grows linearly. At 10,000
hostnames it is $990/month before any other usage. This is a product-scale decision, not an incidental
Worker cost; expose quota and projected charge to the operator before onboarding a customer.

## Costs outside this estimate

- The external OTLP-compatible telemetry destination sets its own ingestion, retention and query
  price. The application can set `persist: false` per signal so the same event is not also stored in
  the Cloudflare dashboard.
- DNS registration, a domain's existing plan, and any third-party outbound mail provider are not
  included. Cloudflare Email Routing itself is unlimited on Free and Paid plans; outbound Email
  Service has the Paid allowance shown above.
- Higher-volume deployments should use their own measured report size, detail-row count, D1 rows
  scanned, R2 operation counts, queue message sizes and telemetry event counts. The reference model
  is a starting point, not a capacity guarantee.

## Sources and refresh date

Primary source pages checked on **2026-08-18**, with R2 Standard storage pricing updated from
Cloudflare's **2026-12-08** changelog:

- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [R2 pricing update (2026-12-08)](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/)
- [Workers KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)
- [Containers pricing](https://developers.cloudflare.com/containers/pricing/)
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [OpenTelemetry export](https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/)
- [Cloudflare for SaaS plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)
- [Cloudflare for SaaS quotas and billing](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/quotas-and-billing/)
- [Analytics Engine overview](https://developers.cloudflare.com/analytics/analytics-engine/)
- [Analytics Engine pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/)
- [Analytics Engine limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/)

The platform findings document records the sizing assumptions and the design decisions behind this
model. Re-check these pages whenever Cloudflare changes plan pricing, retention, quotas or the
hosted-policy product.
