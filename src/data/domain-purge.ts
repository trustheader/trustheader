import { prepareTenantScoped, type TenantDatabase } from "./tenant";

/**
 * Snapshots deleted per D1 round trip. Each statement in the batch deletes the domain's oldest
 * remaining snapshot, which cascades to its own records, DKIM observations and selector history
 * rows. Deleting the oldest snapshot never refills selector history (migration 0093), so each
 * statement reads about as many rows as one snapshot owns, however long the history is.
 */
export const DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE = 10;

export interface SnapshotPurgeOptions {
  readonly snapshotPurgeBatchSize?: number;
}

/**
 * Deletes a domain's DNS snapshot history, and everything that cascades from it, oldest
 * snapshot first and one snapshot per statement. Callers run it before the final
 * `monitored_domain` delete, so that delete only cascades the small remainder and can stay
 * atomic with the cleanup enqueue.
 */
export async function purgeDomainSnapshots(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  options: SnapshotPurgeOptions = {},
): Promise<void> {
  if (database.batch === undefined) {
    throw new Error("Snapshot purge requires D1 batch support.");
  }
  const batchSize = Math.max(
    1,
    Math.floor(options.snapshotPurgeBatchSize ?? DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE),
  );
  for (;;) {
    const statements = Array.from({ length: batchSize }, () =>
      prepareTenantScoped(
        database,
        tenantId,
        `DELETE FROM domain_dns_snapshot
         WHERE tenant_id = ?1 AND id = (
           SELECT id FROM domain_dns_snapshot
           WHERE tenant_id = ?1 AND domain = ?2
           ORDER BY observed_at ASC, id ASC
           LIMIT 1
         )`,
        [domain],
      ),
    );
    const results = await database.batch(statements);
    const deleted = results.filter(
      (result) => ((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) > 0,
    ).length;
    if (deleted < batchSize) return;
  }
}
