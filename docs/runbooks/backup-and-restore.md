# Backup and disaster recovery

This runbook restores a self-hosted instance into new, disabled Cloudflare
resources. It is deliberately a clean-target procedure: restoring in place has a
larger blast radius and should use the provider's point-in-time recovery where
that exists.

Choose and record an RPO (maximum acceptable data loss) and RTO (maximum
acceptable outage) for the instance. The repository does not choose them for the
operator. Test this procedure at least quarterly and after a storage or binding
change.

## What is state

| Store | What this product keeps there | Backup, restore and regeneration | Blast radius if lost |
| --- | --- | --- | --- |
| D1 `DB` | Tenants, monitored domains and ingest addresses, parsed reports and detail, assessments, DNS snapshots, operator decisions, alert and audit history, retention and purge tombstones, and delivery/replay state | Export schema and data, then import it into an empty D1 target. D1 Time Travel is a useful short-window in-place recovery option, but it is not a portable backup. Raw report rows can be replayed from `ARCHIVE`; configuration, operator decisions, audit history and tombstones cannot. D1 is mandatory backup state. | The instance loses its control plane and durable history. R2 alone cannot reconstruct tenant ownership, decisions, deletions or every derived row. |
| R2 `ARCHIVE` | Immutable aggregate, failure and TLS report receipts; unknown receipts; scheduled export artifacts | Copy objects, HTTP metadata and custom metadata to separately protected storage, then copy them immutably into a clean bucket and verify bytes and metadata. The raw report archive is the replay source. Scheduled exports can be regenerated while their source D1 rows remain. | Existing D1 views may continue, but raw download, evidence replay and future rebuilds disappear. Rows whose D1 detail has expired become irrecoverable. |
| R2 `REFERENCE_DATA` | Versioned `current` and `previous` reference datasets | An independent copy shortens recovery and can be restored like `ARCHIVE`, but every current dataset can instead be fetched or generated from its documented upstream. The built-in previous version is rollback, not a backup. | Assessment enrichment is skipped or degraded until restore or refresh completes; customer report history is unaffected. |
| R2 `HOSTED_ASSETS` when configured | Operator-supplied hosted assets, including validation-approved logos or certificate material | Back up with metadata and restore immutably into a clean bucket. These inputs are not derivable from reports or D1 and must be retained by the operator. | Hosted material cannot be served until the operator restores or supplies it again. Other reporting and assessment data survives. |
| KV `CACHE` | DNS, RDAP and enrichment caches; scheduler hints; lookalike-monitoring state | Leave ordinary cache keys empty so they regenerate. Export and restore only `lookalike:dismissal:v1:` records: that prefix stores operator decisions rather than cache. | Ordinary cache loss causes a cold start and upstream traffic. Loss of the durable prefix makes dismissed candidates reappear; it does not lose report data. |
| SQLite Durable Object `TenantCoordinator` | Per-tenant leases, alarms, queued subjects, cursors and two-phase alert-suppression claims | Cloudflare retains per-object point-in-time recovery for 30 days. There is no portable namespace export in this application. Restore a surviving object with PITR, or rebuild a clean namespace from D1 by re-enqueuing active subjects and re-arming scheduled work. | A live lease or queued subject is lost. Work may run twice or wait until the next schedule. Suppression loss may duplicate an alert; D1 alert and assessment history remains authoritative. |
| SQLite Durable Object `AuthenticatedApiRateLimiter` | At most 60 seconds of request-admission records per authenticated identity | Do not back up or restore it. New objects rebuild automatically and old records age out after 60 seconds. | A clean namespace temporarily resets rate budgets. No customer or report data is lost. Keep the app disabled until cutover so this reset is not exploitable during restore. |
| Managed Rate Limiting binding `TLSRPT_RATE_LIMITER` | Short-lived anonymous TLS-report admission counters | Do not back up or restore it. Recreate the binding from tracked configuration; its counters regenerate with new traffic. | A replacement namespace resets TLS-report admission budgets and briefly weakens abuse protection. Keep public ingest disabled until cutover. No accepted report data is lost. |
| Analytics Engine `ANALYTICS` | Sampled, append-only rollups | Do not back up the dataset. Provision a fresh dataset and replay only included reports from D1 detail and archived reports. Do not replay into a surviving dataset: the platform has no cross-store transaction or idempotency key, so that can duplicate points. | Charts backed only by rollups are empty until replay. D1 and R2 remain authoritative. |
| Queues and DLQ | In-flight pointers to already-archived R2 objects | No backup or direct restore exists. Reconcile R2/D1 after recovery and re-enqueue archive pointers that have no terminal D1 lifecycle. | A pointer may be lost. Because ingest archives before enqueue, archived receipts are recoverable; a message that failed before archive is not. |
| Worker configuration, Secrets Store and Worker secrets | Binding names and non-secret configuration are tracked; resource identifiers and secret values are deployment state | Keep an encrypted, access-controlled inventory outside this repository. During restore, recreate or reissue every R2 credential, Access setting, report-authorization credential and notification secret. Never put their values in a backup manifest or this repository. | Workers may deploy but fail closed, integrations stop, or access cannot be established. Rotate a secret whose confidentiality cannot be established after an incident. |

Static client assets and Worker code are build output from the repository, not
backup state.

## Retention and privacy apply to backups

A backup is another copy of the data, not an exemption from deletion policy.
Failure-report-sensitive raw objects retain the same mandatory expiry in every
backup. This includes an `unknown`, malformed or mixed message whose D1 lifecycle
marks the shared object as failure-sensitive. Aggregate and TLS archive retention
also follows the configured window.

The D1 export contains purge tombstones. Before enabling a restored instance, run
the retention/reconciliation path against the restored R2 bucket and prove that
no object protected by a tombstone exists. Never restore an old archive snapshot
straight into a serving bucket: doing so can resurrect deliberately purged mail.
Use lifecycle rules on backup buckets as a ceiling, and mirror tombstone-driven
deletions as part of every successful backup cycle.

Keep backup storage private, in the required jurisdiction, encrypted by the
storage provider, and accessible through a separately scoped credential. A copy
in another bucket in the same account protects against an application mistake;
an independent account or provider is required to protect against account loss.

## Produce a recoverable backup

Use a maintenance window for a consistent checkpoint:

1. Prevent new email, public TLS-report and authenticated mutation traffic from
   reaching the instance. Pause queue consumers and scheduled work without
   deleting their resources.
2. Let both ingest queues drain. Record queue depth and the checkpoint time in
   UTC. If they cannot drain, record the remaining count and accept it in the RPO.
3. Export D1 while writers remain stopped. Use a lowercase-only UTC stamp in
   scratch R2 bucket names; Wrangler rejects the uppercase `T` and `Z` emitted
   by the usual basic ISO-8601 form.

   Do not use one unmodified `wrangler d1 export` as the restore input for this
   schema. The exporter currently writes tables lexically, so child rows can be
   imported before their parents, and it writes triggers before data. D1 cannot
   disable foreign-key enforcement, and its importer may end a deferred
   transaction before the whole dump has arrived. A full lexical dump therefore
   fails either on a missing parent table, a foreign key, or a trigger that is
   valid only after the complete state exists.

   Build `database.sql` in three phases: all table definitions; one data-only
   export per populated table in parent-before-child foreign-key order; then all
   indexes and triggers. The backup automation must derive that order from
   `pragma_foreign_key_list`, reject cycles it cannot order, and retain each
   per-table export as evidence. Never disable constraints to make the import
   pass. The exercised Wave 26 procedure used Wrangler's `--no-data`,
   `--no-schema` and repeatable `--table` options to produce that shape.

   The following commands produce the schema and manifests. Run the
   parent-before-child assembler after the per-table exports and before hashing
   or verifying anything; it supplies the ordered `database.sql` described
   above:

   ```sh
   backup_dir=/secure/path/to/backup-YYYYMMDDTHHMMSSZ
   mkdir -p "$backup_dir"
   npx wrangler d1 export <database-name> \
     --remote \
     --no-data \
     --output "$backup_dir/database-schema.sql" \
     --config wrangler.jsonc \
     --env processor
   # For each populated table, in the derived parent-before-child order:
   npx wrangler d1 export <database-name> \
     --remote --no-schema --table <validated-table-name> \
     --output "$backup_dir/table-data/<ordinal>-<table>.sql" \
     --config wrangler.jsonc --env processor
   # Run the parent-before-child assembler here. It writes database.sql as:
   # table definitions, ordered table-data/*.sql, then indexes and triggers.
   test -s "$backup_dir/database.sql"
   shasum -a 256 "$backup_dir/database.sql" > "$backup_dir/database.sql.sha256"

   backup_db="$backup_dir/backup-verification.sqlite"
   test ! -e "$backup_db"
   sqlite3 -bail "$backup_db" < "$backup_dir/database.sql"
   test "$(sqlite3 "$backup_db" 'PRAGMA integrity_check')" = "ok"
   test -z "$(sqlite3 "$backup_db" 'PRAGMA foreign_key_check')"

   d1_schema_query="SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name"
   sqlite3 -json "$backup_db" "$d1_schema_query" > "$backup_dir/d1-schema.json"
   jq -r '.[] | select(.type == "table") | .name' \
     "$backup_dir/d1-schema.json" > "$backup_dir/d1-table-names"
   : > "$backup_dir/d1-table-counts.ndjson"
   while IFS= read -r table_name; do
     case "$table_name" in
       ""|*[!A-Za-z0-9_]*) exit 1 ;;
     esac
     row_count=$(sqlite3 "$backup_db" \
       "SELECT COUNT(*) FROM \"${table_name}\"")
     jq -nc --arg name "$table_name" --argjson rowCount "$row_count" \
       '{name: $name, rowCount: $rowCount}' >> "$backup_dir/d1-table-counts.ndjson"
   done < "$backup_dir/d1-table-names"
   jq -n \
     --slurpfile schema "$backup_dir/d1-schema.json" \
     --slurpfile tables "$backup_dir/d1-table-counts.ndjson" \
     '{schema: $schema[0], tables: $tables}' \
     > "$backup_dir/d1-verification.json"
   ```

   The verification manifest contains schema and counts, not row values. Build
   it from the assembled backup checkpoint, not from a later live read, so a
   writer cannot make the dump and its counts disagree. Before accepting the
   backup, load `database.sql` into an isolated local SQLite database with
   `sqlite3 -bail`, require `PRAGMA integrity_check = ok` and an empty
   `PRAGMA foreign_key_check`, and derive the manifest from that database. The
   restore refuses to checkpoint D1 until integrity, foreign keys, schema and
   every table count match. The current schema has no FTS virtual table; if one
   is introduced, add its documented integrity/rebuild check to this procedure
   in the same change.

4. Copy each required R2 bucket with metadata. Cloudflare recommends an
   S3-compatible bulk tool such as rclone for bucket-scale operations; Wrangler
   handles only individual objects.

   ```sh
   rclone copy <live-remote>:<archive-bucket> <backup-remote>:<archive-backup> \
     --metadata --immutable
   rclone check <live-remote>:<archive-bucket> <backup-remote>:<archive-backup> \
     --metadata --download
   ```

   Repeat for `HOSTED_ASSETS`. `REFERENCE_DATA` is optional when the operator
   accepts regeneration time. Do not use `sync` without reviewing its deletes;
   `copy --immutable` cannot erase or replace a backup object.

5. Export the durable KV prefix. The namespace identifier is deployment state and
   is supplied at the terminal, never committed:

   ```sh
   npx wrangler kv key list \
     --namespace-id <kv-namespace-id> \
     --remote \
     --prefix 'lookalike:dismissal:v1:' > "$backup_dir/kv-keys.json"
   if jq -e 'length > 0' "$backup_dir/kv-keys.json" >/dev/null; then
     jq -c '[.[].name] | _nwise(100)' "$backup_dir/kv-keys.json" \
       | split -l 1 - "$backup_dir/kv-key-names-"
     for names in "$backup_dir"/kv-key-names-*; do
       npx wrangler kv bulk get "$names" \
         --namespace-id <kv-namespace-id> \
         --remote > "$names.readback"
     done
     jq -s 'add | to_entries | map({key: .key, value: .value.value})' \
       "$backup_dir"/kv-key-names-*.readback > "$backup_dir/kv-put.json"
   fi
   ```

   Wrangler bulk-get accepts at most 100 keys per request, so the split is
   mandatory. Lookalike dismissals are written without KV metadata or expiry;
   the portable backup deliberately contains only `key` and `value`. If the key
   list is empty, record a zero count and omit the KV options during restore.

6. Record, without secret values or real tenant data: repository commit, Wrangler
   version, UTC checkpoint, D1 export digest and size, R2 object counts and bytes
   per bucket, rclone check result, KV durable-key count, retention configuration,
   and the oldest recoverable Durable Object timestamp. Store the manifest beside
   the backup and protect it from alteration.
7. Resume writers only after all checks pass. A partial copy is not a successful
   backup.

Provider recovery windows are short-lived safety nets. Current Cloudflare
documentation gives D1 Time Travel 30 days on Workers Paid and 7 days on Workers
Free, and SQLite-backed Durable Objects a 30-day per-object window. Re-verify both
before relying on them.

## Choose the recovery path

Use D1 Time Travel only for a recent D1-only incident where the resource and
bindings survive. It overwrites the live database and cancels in-flight work:

```sh
npx wrangler d1 time-travel info <database-name> \
  --timestamp <rfc3339-time> \
  --config wrangler.jsonc
npx wrangler d1 time-travel restore <database-name> \
  --bookmark <verified-bookmark> \
  --config wrangler.jsonc
```

Record the previous bookmark printed by Wrangler; it is the undo point. Keep all
writers stopped through verification.

For account loss, multi-store corruption or a disaster-recovery exercise, restore
to new resources with `scripts/ops/restore.sh`. It is dry-run by default, requires
an exact target confirmation for `--apply`, refuses a non-empty D1 database, uses
immutable R2 copy plus byte/metadata verification, and checkpoints completed
stages. Re-running with the same state directory resumes after the last completed
stage. Reusing it with different inputs fails closed.

## Clean-target recovery order

1. Declare the incident checkpoint and stop all writers. Preserve the damaged
   resources for forensics; do not empty, overwrite or delete them.
2. Provision new D1, R2, KV, Queue, Analytics Engine and Worker resources. Keep
   HTTP routes, Email Routing and schedules disabled. Recreate bindings and
   secrets by name from the controlled inventory. Do not bind the new R2 target
   to any Worker yet, and issue its restore credential only to this procedure;
   that isolation is the required exclusive writer fence.
3. Select either Durable Object PITR on the surviving namespace or a clean
   namespace rebuild. Do not mix the two for one object. A clean-target restore
   uses `--durable-objects rebuild` and copies no DO state.
4. Restore `ARCHIVE` first. Restore `HOSTED_ASSETS` the same way when configured;
   either restore or regenerate `REFERENCE_DATA`. Nothing serves yet, and the
   subsequent D1 import will not expose references to absent objects.
5. Import D1 into an empty database and require remote
   `PRAGMA quick_check = ok`, an empty `PRAGMA foreign_key_check`, exact schema
   equality and every table count from `d1-verification.json`. D1 does not
   authorize remote `PRAGMA integrity_check`; the full check belongs to the
   offline backup validation in step 3. The orchestrator checkpoints a
   successful import separately from completed verification, so a transient
   verification failure resumes without replaying rows.
6. Restore the durable KV dismissal prefix if it was backed up. Leave all other
   cache keys empty.
7. Apply purge tombstones and retention before any Worker can read restored raw
   bytes. Refresh `REFERENCE_DATA` when it was regenerated.
8. Rebuild `TenantCoordinator`: enumerate active domains from D1, enqueue their
   assessment subjects once, schedule alert evaluation, and verify a second
   enqueue reports already queued. Rate-limiter objects need no seeding.
9. Reconcile archive receipts against D1. Re-enqueue only objects with no durable
   terminal lifecycle. Provision a fresh Analytics Engine dataset and replay only
   effectively included reports.
10. Deploy Workers against the new bindings while routes remain disabled. Run the
    verification checklist, then enable processor schedules and queue consumers,
    then authenticated app traffic, then public ingest and email intake last.

This order prevents three dangerous states: an app reading D1 pointers before R2
exists, an old backup resurrecting purged raw mail, and new ingest racing a
partial restore.

## Run the orchestrator

Configure two rclone remotes outside the repository: a read-only backup remote and
a target-scoped restore remote. Then preview the exact operation:

```sh
restore_state=$(mktemp -d /tmp/dmarc-restore.XXXXXX)
scripts/ops/restore.sh \
  --state-dir "$restore_state" \
  --d1-database <new-d1-name> \
  --d1-export /secure/path/database.sql \
  --d1-verification /secure/path/d1-verification.json \
  --r2-source <backup-remote>:<archive-backup> \
  --r2-target <restore-remote>:<new-archive-bucket> \
  --r2-writer-fence isolated-target \
  --kv-namespace-id <new-kv-namespace-id> \
  --kv-backup /secure/path/kv-put.json \
  --durable-objects rebuild \
  --config wrangler.jsonc
```

Copy the exact confirmation token printed by the dry run and add:

```sh
  --apply \
  --confirm 'd1=<new-d1-name>;r2=<restore-remote>:<new-archive-bucket>;kv=<new-kv-namespace-id>;do=rebuild;fence=isolated-target'
```

Omit both KV options only when no dismissal backup exists and the operator accepts
that those decisions will be lost. Keep the state directory with the evidence
until the exercise is recorded; it contains input digests, hashed Cloudflare/D1
and redacted-rclone target identities, and read-back output, not credentials.
Every applying run resolves those identities again before trusting a completion
marker. A changed remote configuration, account, D1 resource or backup input
therefore fails closed rather than silently resuming against a different target.
`--r2-writer-fence isolated-target` is an operator assertion, not a lock created
by rclone: it is valid only while the new bucket is unbound and the restore
credential is the sole writer. `--immutable` then refuses a conflicting existing
object; without the external fence, stop rather than run this procedure.

The orchestrator handles the authoritative `ARCHIVE` bucket. Before running it,
repeat the same `rclone copy --metadata --immutable` and `rclone check --metadata
--download` pair for a backed-up `HOSTED_ASSETS` bucket and, if restoring rather
than regenerating it, `REFERENCE_DATA`. Keep those clean targets disabled with
the rest of the instance.

If R2 copy or check fails, correct the credential, network or source problem and
rerun unchanged. If D1 import is interrupted before its completion marker, do not
guess whether it was atomic: discard that new scratch database, create another
empty target and use a new state directory. Never point the script at a populated
database to make an interrupted run continue.

## Verification before cutover

Keep the restored instance isolated while checking:

- D1 remote `PRAGMA quick_check` is `ok`; `PRAGMA foreign_key_check` returns no
  rows; the backup's offline `PRAGMA integrity_check` was `ok`; exact schema and
  every table count match `d1-verification.json`; the
  migration table reaches the expected version; and
  tenant-scoped counts for monitored domains, reports, decisions, alert events
  and purge tombstones match the backup manifest.
- `rclone check --metadata --download` passes. R2 object counts and bytes match,
  and a synthetic object's custom metadata is intact. Every tombstoned key is
  absent after retention reconciliation.
- Every KV key in `kv-put.json` reads back with the same value. Expect ordinary
  cache misses. KV propagation can take up to 60 seconds across locations; the
  orchestrator retries only missing or mismatched durable records with bounded
  backoff for that window, then fails rather than treating them as restored.
- One active tenant's coordinator reports scheduled or idle, never a stale live
  lease. Enqueue the same synthetic subject twice and prove the second call is
  idempotent. Confirm the rate limiter starts empty and enforces its normal limit.
- Queue and DLQ depth are known before enabling consumers. Reconciliation names
  every archived-but-unrecorded synthetic object and no recorded object twice.
- Rollups use a fresh Analytics Engine dataset. Compare one bounded D1-derived
  count with its replayed surface while respecting sampling; never assert exact
  equality from a bare Analytics Engine `COUNT(*)`.
- Run `npm run gate`, authenticated HTTP smoke and the deployment-safe browser
  suite against the isolated hostname. A skipped check is recorded as unproven.

Enable traffic only after one operator reviews this evidence and the resolved
bindings. Keep the old resources read-only until the cutover checkpoint is
accepted. Roll back routing to them if the new instance fails before new writes
begin. After new writes begin, do not split traffic between old and new stores;
stop traffic and reconcile explicitly.

## Scratch exercise evidence template

Record no account IDs, real domains, addresses, tenants or secret values.

```text
UTC start / finish:
Repository commit and Wrangler version:
Scratch prefix:
Input D1 SHA-256:
Input R2 objects / bytes / metadata marker:
Input durable KV keys:
Dry-run confirmation token matched: yes/no
First apply: exit and stage output
Second apply: stages reported already complete
D1 integrity and synthetic row read-back:
R2 byte and metadata read-back:
KV durable value read-back (or explicitly omitted):
Durable Object choice and idempotence evidence:
Retention/tombstone check:
Scratch resources destroyed and absence query:
Unproven boundaries:
```

## Current platform references

- [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [R2 bulk upload guidance](https://developers.cloudflare.com/r2/objects/upload-objects/)
- [R2 object metadata and checksums](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- [Workers KV write consistency and bulk limits](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)
- [SQLite Durable Object storage and PITR](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/)
- [rclone copy](https://rclone.org/commands/rclone_copy/) and [rclone check](https://rclone.org/commands/rclone_check/)

These links were re-verified on 2026-08-24. Platform recovery windows and CLI
syntax are drift-prone; retrieve current documentation and inspect `wrangler
--help` before every real recovery.
