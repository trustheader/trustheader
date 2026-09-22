# Wave 16 isolated ingest-load packet

`wave16-harness.mjs` generates only synthetic identities under `*.invalid`. It requires every
resource/object identifier it emits or accepts to contain `wave16`, never reads credentials from disk,
and makes no automatic submission retry. It bypasses no parser controls: the generated aggregate is
ordinary gzip MIME, contains no DOCTYPE/entity, and the separate large case stays below the configured
decompressed-size ceiling.

The production-volume value is deliberately an operator input, not a guessed constant. Record the
timestamp and method used to obtain it, then pass that exact value to `--production-volume`.

## Provision

Run from the repository root. These create a distinct Worker, D1, archive/reference R2 buckets,
Queue, DLQ and KV cache. Analytics Engine dataset management requires an API authority unavailable to
the unattended run, so the isolated entry point replaces only that binding with a log-visible no-op
and records the real Analytics Engine write as skipped. Reusing the production dataset is prohibited.
No command adds a route, custom domain, Email Routing rule, secret-store binding, email binding, or
production resource binding.

```sh
export W16_RUN_ID="wave16-$(date -u +%Y%m%d%H%M%S)"
export W16_WORKER="$W16_RUN_ID-processor"
export W16_DB="$W16_RUN_ID-db"
export W16_ARCHIVE_BUCKET="$W16_RUN_ID-archive"
export W16_REFERENCE_BUCKET="$W16_RUN_ID-reference"
export W16_QUEUE="$W16_RUN_ID-ingest"
export W16_DLQ="$W16_RUN_ID-ingest-dlq"
export W16_CACHE_TITLE="$W16_RUN_ID-cache"
export W16_DIR="$(mktemp -d /tmp/$W16_RUN_ID.XXXXXX)"
export W16_PRODUCTION_REPORTS='<fresh positive production report count>'
export W16_ACCOUNT_ID='runtime-only-account-id'
read -r -s 'CLOUDFLARE_API_TOKEN?Cloudflare API token: '
printf '\n'
export CLOUDFLARE_API_TOKEN

npx wrangler d1 create "$W16_DB" --location weur
npx wrangler r2 bucket create "$W16_ARCHIVE_BUCKET" --location weur
npx wrangler r2 bucket create "$W16_REFERENCE_BUCKET" --location weur
npx wrangler queues create "$W16_QUEUE" --message-retention-period-secs 86400
npx wrangler queues create "$W16_DLQ" --message-retention-period-secs 86400
npx wrangler kv namespace create "$W16_CACHE_TITLE"
```

Copy the isolated D1 database ID and KV namespace ID from the creation responses; obtain the
isolated Queue ID from `npx wrangler queues info "$W16_QUEUE"`. Set the account ID and API token only
in the process environment. The token needs the documented Queues Write permission for the run and
the provisioning permissions above; never echo it, commit it, or put it in an argument.

```sh
export W16_DATABASE_ID='isolated-d1-id'
export W16_CACHE_ID='isolated-kv-id'
export W16_QUEUE_ID='isolated-queue-id'

node scripts/load/wave16-harness.mjs render-config --out "$W16_DIR/wrangler.jsonc" \
  --worker "$W16_WORKER" --database-name "$W16_DB" --database-id "$W16_DATABASE_ID" \
  --archive-bucket "$W16_ARCHIVE_BUCKET" --reference-bucket "$W16_REFERENCE_BUCKET" \
  --queue "$W16_QUEUE" --dlq "$W16_DLQ" --cache-id "$W16_CACHE_ID" --max-batch-size 10
npx wrangler d1 migrations apply DB --remote --config "$W16_DIR/wrangler.jsonc"
npx wrangler deploy --config "$W16_DIR/wrangler.jsonc"
```

`--max-batch-size 10` is an explicit test setting, not an assertion about production. Replace it
only if the operator has captured a different current production consumer setting.

## Generate, execute and measure

Start a tail and retain the output outside the repository. The normal corpus below is exactly 10× the
freshly measured production count; it also submits one duplicate pointer to test D1 dedupe. The large
report is separate, generated at 20,000,000 decompressed bytes (under the 25 MiB ceiling).

```sh
npx wrangler tail "$W16_WORKER" --format json >"$W16_DIR/processor-tail.ndjson" 2>&1 &
export W16_TAIL_PID=$!

node scripts/load/wave16-harness.mjs generate --out "$W16_DIR/corpus" \
  --run-id "$W16_RUN_ID" --production-volume "$W16_PRODUCTION_REPORTS" --multiplier 10
npx wrangler d1 execute DB --remote --config "$W16_DIR/wrangler.jsonc" --file "$W16_DIR/corpus/seed.sql"
W16_ARCHIVE_BUCKET="$W16_ARCHIVE_BUCKET" sh "$W16_DIR/corpus/upload.sh"
sh "$W16_DIR/corpus/submit.sh"

npx wrangler queues info "$W16_QUEUE"
npx wrangler queues info "$W16_DLQ"
npx wrangler d1 execute DB --remote --config "$W16_DIR/wrangler.jsonc" --file "$W16_DIR/corpus/measure.sql"
```

Repeat the two `queues info` and D1 measurement commands until the normal and large entries reach a
terminal outcome. Preserve before/after queue snapshots, the manifest, tail, D1 query output, and
the isolated Worker's dashboard analytics/traces for the same window. That dashboard capture is the
evidence for per-Worker CPU and subrequests; compare it to a fresh Cloudflare limits-page capture at
run time. The repository feasibility document records Workers Paid CPU/subrequest orientation, but
the live documentation capture is the acceptance evidence.

The submitter uses Cloudflare's documented `POST /accounts/{account_id}/queues/{queue_id}/messages`
API with the frozen pointer-message body as JSON. The runtime credential needs Queues Write permission.
Each request has a 30-second timeout and no retry. `submission-progress.json` records the successful
publish count after every request and at failure, so an interrupted run is not silently resubmitted.
It prints no identifiers or credentials.

## Proof boundaries

This runs the deployed Queue consumer, R2 archive read, MIME/decompression/parser hardening, D1
writer and dedupe path. Analytics writer calls reach a log-visible isolated stub, not Analytics
Engine; that binding is a SKIP, never a pass. The duplicate pointer should yield one stored report and
a resolved duplicate-triage row. Record any mismatch as actual duplicate/loss/operator-visibility
evidence; do not rerun without new evidence.

It does not prove SMTP receipt, Email Routing, or the `email()` archive-then-enqueue edge: the target
intentionally has no mail route. It also does not manufacture CPU/D1 failure. If saturation produces
retry, duplicate delivery, DLQ movement or a hard failure, preserve the evidence; if it does not,
report that no failure point was reached rather than predicting one. Existing consumer logic
acknowledges/retries per message, so actual batch boundaries require the queue configuration snapshot
plus tail/trace evidence; the harness alone cannot invent them.

## Cleanup proof

Only after collecting the final measurements, stop the tail and delete exact, literal `wave16` names.
Retain each deletion result and the final listings. Do not use a glob, a guessed ID, or a production
identifier. Check the installed Wrangler help immediately before deletion if its syntax differs.

```sh
case "$W16_RUN_ID" in wave16-*) ;; *) echo 'Invalid Wave 16 run ID' >&2; exit 2 ;; esac
test "$W16_WORKER" = "$W16_RUN_ID-processor"
test "$W16_DB" = "$W16_RUN_ID-db"
test "$W16_ARCHIVE_BUCKET" = "$W16_RUN_ID-archive"
test "$W16_REFERENCE_BUCKET" = "$W16_RUN_ID-reference"
test "$W16_QUEUE" = "$W16_RUN_ID-ingest"
test "$W16_DLQ" = "$W16_RUN_ID-ingest-dlq"
node - "$W16_DIR/wrangler.jsonc" "$W16_CACHE_ID" <<'NODE'
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const cacheId = process.argv[3];
const expected = {
  worker: process.env.W16_WORKER,
  database: process.env.W16_DB,
  archive: process.env.W16_ARCHIVE_BUCKET,
  reference: process.env.W16_REFERENCE_BUCKET,
  queue: process.env.W16_QUEUE,
  dlq: process.env.W16_DLQ,
};
const actual = {
  worker: config.name,
  database: config.d1_databases?.[0]?.database_name,
  archive: config.r2_buckets?.find(({ binding }) => binding === "ARCHIVE")?.bucket_name,
  reference: config.r2_buckets?.find(({ binding }) => binding === "REFERENCE_DATA")?.bucket_name,
  queue: config.queues?.producers?.find(({ binding }) => binding === "INGEST_QUEUE")?.queue,
  dlq: config.queues?.producers?.find(({ binding }) => binding === "INGEST_DLQ")?.queue,
};
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Wave 16 target mismatch");
if (config.kv_namespaces?.[0]?.id !== cacheId) throw new Error("Wave 16 KV ID mismatch");
NODE
kill "$W16_TAIL_PID"
npx wrangler queues consumer remove "$W16_QUEUE" "$W16_WORKER"
npx wrangler delete "$W16_WORKER"
npx wrangler queues delete "$W16_QUEUE"
npx wrangler queues delete "$W16_DLQ"
# Delete every exact marked object from the archive bucket before deleting it.
npx wrangler r2 bucket delete "$W16_ARCHIVE_BUCKET"
npx wrangler r2 bucket delete "$W16_REFERENCE_BUCKET"
npx wrangler d1 delete "$W16_DB"
npx wrangler kv namespace delete --namespace-id "$W16_CACHE_ID"
npx wrangler queues list
npx wrangler r2 bucket list
npx wrangler d1 list
npx wrangler kv namespace list
```

Deletion plus the final listing is the cleanup proof. The generated configuration and isolated D1
measurement are the proof that production report rows were outside this run's write path.
