---
kind: guide
reader: operator
---

# Restore from a backup

This runbook restores a self-hosted instance into new, disabled Cloudflare resources. It is
deliberately a clean-target procedure: restoring in place has a larger blast radius and should use the
provider's point-in-time recovery where that exists. To produce the backup, and for what each store
holds, see [Back up an instance](back-up.md).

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
to new resources with `just restore`. It is dry-run by default, requires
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
   offline backup validation in
   [Produce a recoverable backup](back-up.md#produce-a-recoverable-backup). The orchestrator checkpoints a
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
just restore -- \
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
- Run `just check`, authenticated HTTP smoke and the deployment-safe browser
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
