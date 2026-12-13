import { prepareTenantScoped, type TenantDatabase, type TenantStatement } from "./tenant";

const DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE = 10;
const MAX_PURGE_STATEMENTS = 90;

export interface SnapshotPurgeOptions {
  readonly snapshotPurgeBatchSize?: number;
}

/** Prepare oldest-first deletes for the domain removal transaction. The foreign
 * key cascade handles concurrent additions and history beyond the batch cap. */
export function snapshotPurgeStatements(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  count: number,
  options: SnapshotPurgeOptions,
): TenantStatement[] {
  // Prefer a single oldest snapshot per statement to avoid refilling selector
  // history in delete triggers. Only widen pages for long histories.
  const maxPageSize = Math.max(
    1,
    Math.floor(options.snapshotPurgeBatchSize ?? DEFAULT_SNAPSHOT_PURGE_BATCH_SIZE),
  );
  const size = Math.min(maxPageSize, Math.max(1, Math.ceil(count / MAX_PURGE_STATEMENTS)));
  return Array.from({ length: Math.min(MAX_PURGE_STATEMENTS, Math.ceil(count / size)) }, () =>
    prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM domain_dns_snapshot WHERE tenant_id = ?1 AND id IN (
           SELECT id FROM domain_dns_snapshot WHERE tenant_id = ?1 AND domain = ?2
           ORDER BY observed_at, id LIMIT ?3
         )`,
      [domain, size],
    ),
  );
}
