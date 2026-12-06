import { prepareTenantScoped, type TenantDatabase } from "./tenant";

/**
 * Snapshots deleted per statement. Each snapshot cascades to its records, DKIM observations and
 * selector history, and every deleted DKIM record fires a history-maintenance trigger, so one
 * snapshot costs a few hundred row writes. D1 aborts a query that runs longer than 30 seconds
 * (https://developers.cloudflare.com/d1/platform/limits/), so the delete is split into bounded
 * statements instead of one cascading delete of the whole history.
 */
export const DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE = 10;

export interface SnapshotPurgeOptions {
  readonly snapshotPurgeBatchSize?: number;
}

/**
 * Deletes a domain's DNS snapshot history, and everything that cascades from it, in bounded
 * batches. Callers run it before the final `monitored_domain` delete, so that delete only
 * cascades the small remainder and can stay atomic with the cleanup enqueue.
 */
export async function purgeDomainSnapshots(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  options: SnapshotPurgeOptions = {},
): Promise<void> {
  const batchSize = Math.max(
    1,
    Math.floor(options.snapshotPurgeBatchSize ?? DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE),
  );
  for (;;) {
    const result = (await prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM domain_dns_snapshot
       WHERE rowid IN (
         SELECT rowid FROM domain_dns_snapshot
         WHERE tenant_id = ?1 AND domain = ?2
         LIMIT ?3
       )`,
      [domain, batchSize],
    ).run()) as { meta?: { changes?: number } } | undefined;
    if ((result?.meta?.changes ?? 0) === 0) return;
  }
}
