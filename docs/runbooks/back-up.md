---
kind: guide
reader: operator
---

# Back up an instance

This runbook produces a recoverable backup of a self-hosted instance. To recover from one, see
[Restore from a backup](backup-and-restore.md).

Choose and record an RPO (maximum acceptable data loss) and RTO (maximum acceptable outage) for the
instance. The repository does not choose them for the operator. Test backup and restore at least
quarterly and after a storage or binding change.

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
