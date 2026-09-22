# Wave 17 D2 disposable tenant-isolation harness

This directory is production-excluded evidence tooling for MSS-0196. It does not create cloud
resources, contain credentials, or name live infrastructure. `route-inventory.mjs` is the complete
52-route mounted contract. `verify-evidence.mjs` accepts a redacted evidence packet only after root has run
the authorised isolated campaign.

## Frozen topology

Use one uniquely prefixed shared D1 database, archive bucket, queue, DLQ and the required Durable
Object scripts. Deploy two app Workers against those same isolated resources, with distinct
`DEFAULT_TENANT_ID` values. A JWT identity does not select a tenant; the app deployment variable
does. Production routes and production binding IDs must not appear in either generated config.

Use a prefix of `wave17-d2-YYYYMMDDHHMMSS`. Keep generated configs, SQL, credentials and raw response
bodies in a mode-0700 temporary directory outside the repository. Access service-token values stay
in environment variables and never enter the packet.

The shared D1 schema currently prevents literal numeric-ID overlap for `report.id`,
`assessment_run.id` and `alert_rule.id`: each is an `INTEGER PRIMARY KEY`, globally unique even though
tenant-qualified uniqueness also exists. Use real tenant-B-only numeric IDs for the foreign lookup
matrix. Domain, source, channel and scheduled-export identifiers can overlap literally because their
keys are tenant-composite. Do not claim AC1's every-family literal overlap unless the schema changes;
using separate D1 databases would evade the tenant predicates this task is meant to test.

## Root execution packet

Resolve every target name from the exact prefix before mutation. The current Wrangler CLI is 4.123.0;
re-run each `--help` command at execution time.

```sh
run_prefix="wave17-d2-$(date -u +%Y%m%d%H%M%S)"
evidence_dir="$(mktemp -d "/tmp/${run_prefix}.XXXXXX")"
chmod 700 "$evidence_dir"

npx wrangler d1 create "${run_prefix}-db"
npx wrangler r2 bucket create "${run_prefix}-archive"
npx wrangler queues create "${run_prefix}-ingest"
npx wrangler queues create "${run_prefix}-dlq"
```

Root then renders isolated configs into `$evidence_dir`, applies every repository migration to the
isolated D1, and inserts two synthetic tenants plus paired markers. The configs must use only the
new resource IDs/names, no custom routes, and no email or DNS-write bindings. Deploy processor first,
then app A and app B. Both app Workers share the isolated D1/R2/Queue; only `DEFAULT_TENANT_ID` and
Worker name differ.

Seed every composite-key family with (a) one literal overlap whose non-key marker differs by tenant
and (b) one tenant-B-only real identifier. Seed global numeric-ID families with distinct real IDs and
different markers. Put one tenant-B-only archive object in the isolated bucket. Snapshot canonical,
ordered D1 projections, the full R2 object listing, Queue/DLQ state and business Durable Object probe
state before requests. The authenticated API rate-limiter object is expected to change on reads and
is excluded from the business-object snapshot.

For each route, call app A with the tenant-B-only real identifier. Detail and direct mutation routes
must return the inventory's status without a tenant-B marker. Collection routes must contain no
tenant-B-only marker and must return app A's marker where the identifier overlaps. Capture only HTTP
status, a response digest and redacted marker counts; never retain raw bodies containing addresses,
IPs or identifiers. Re-snapshot all four side-effect surfaces after the matrix.

Six route shapes remain deliberately parked in `route-inventory.mjs`. They are create/delivery
operations without foreign-resource lookup semantics, or they can cause a side effect before tenant
ownership is established. In particular, `POST /api/v1/reports/reprocess` currently reads a
caller-supplied shared R2 key and enqueues it stamped with the caller tenant without a tenant-owned D1
lookup. MSS-0211 tracks the required tenant-owned archive lookup outside this isolated harness. Do not
execute that probe against a delivering queue merely to satisfy a row in the matrix.

Validate the redacted packet:

```sh
node test/security/wave17-tenant-isolation/verify-evidence.mjs "$evidence_dir/evidence.json"
```

## Teardown and absence proof

Delete only names resolved from the exact prefix. Capture each deletion result, then re-list every
resource class and filter by the literal prefix. Worker deletion must include both app Workers and
the processor Worker. Queue deletion includes the ingest queue and DLQ. R2 must be empty before its
bucket is deleted. Delete the D1 database last.

```sh
npx wrangler delete --name "${run_prefix}-app-a"
npx wrangler delete --name "${run_prefix}-app-b"
npx wrangler delete --name "${run_prefix}-processor"
npx wrangler queues delete "${run_prefix}-ingest"
npx wrangler queues delete "${run_prefix}-dlq"
aws s3 rm "s3://${run_prefix}-archive/" --recursive --endpoint-url "$R2_S3_ENDPOINT"
remaining_objects="$(aws s3api list-objects-v2 --bucket "${run_prefix}-archive" --endpoint-url "$R2_S3_ENDPOINT" --query 'length(Contents || `[]`)' --output text)"
[ "$remaining_objects" = "0" ] || { printf '%s\n' "isolated archive is not empty" >&2; exit 1; }
npx wrangler r2 bucket delete "${run_prefix}-archive"
npx wrangler d1 delete "${run_prefix}-db"

npx wrangler deployments list --name "${run_prefix}-app-a"
npx wrangler deployments list --name "${run_prefix}-app-b"
npx wrangler deployments list --name "${run_prefix}-processor"
npx wrangler queues list
npx wrangler r2 bucket list
npx wrangler d1 list
```

The filtered result for the prefix must be empty in every listing. Preserve the local redacted packet
until the wave report has consumed it, then remove it separately; do not copy it into the repository.
