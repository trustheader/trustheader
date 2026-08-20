import type { MonitoredDomainRow, ReportRow, SourceRow } from '../shared/types';

export const DEFAULT_TENANT_ID = 'default';
const MAX_PAGE_SIZE = 100;

export interface TenantStatement {
  bind(...values: unknown[]): TenantStatement;
  first(): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
  run(): Promise<unknown>;
}

export interface TenantDatabase {
  prepare(query: string): TenantStatement;
  batch?(statements: readonly TenantStatement[]): Promise<readonly unknown[]>;
}

export interface TenantDataAccess {
  readonly tenantId: string;
  findMonitoredDomain(domain: string): Promise<MonitoredDomainRow | null>;
  listReportsForPolicyDomain(
    policyDomain: string,
    limit: number,
  ): Promise<ReportRow[]>;
  findReport(id: number): Promise<ReportRow | null>;
  listSources(limit: number): Promise<SourceRow[]>;
}

export function resolveDefaultTenantId(configuredTenantId?: string): string {
  const normalizedTenantId = configuredTenantId?.trim();

  return normalizedTenantId === undefined || normalizedTenantId.length === 0
    ? DEFAULT_TENANT_ID
    : normalizedTenantId;
}

export function assertTenantScopedSql(sql: string): void {
  const statement = sql.trim();
  const insertColumns = /^INSERT\s+INTO\s+\w+\s*\(([^)]*)\)/i.exec(
    statement,
  )?.[1];
  const hasTenantInsertColumn = /\btenant_id\b/i.test(insertColumns ?? '');
  const hasTenantPredicate = /\bWHERE\b[\s\S]*\btenant_id\s*=\s*\?/i.test(
    statement,
  );

  if (!hasTenantInsertColumn && !hasTenantPredicate) {
    throw new Error(
      'Tenant-scoped data access requires a tenant_id predicate or insert column.',
    );
  }
}

function requiredTenantId(tenantId: string): string {
  const normalizedTenantId = tenantId.trim();

  if (normalizedTenantId.length === 0) {
    throw new Error('tenant_id must not be empty.');
  }

  return normalizedTenantId;
}

function requiredPageSize(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new Error('page size must be an integer between 1 and 100.');
  }

  return limit;
}

/** The single guarded entry point for tenant-scoped SQL in this directory. */
export function prepareTenantScoped(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: unknown[] = [],
): TenantStatement {
  assertTenantScopedSql(sql);
  return database.prepare(sql).bind(requiredTenantId(tenantId), ...values);
}

export async function ensureDefaultTenant(
  database: TenantDatabase,
  configuredTenantId?: string,
): Promise<void> {
  const tenantId = resolveDefaultTenantId(configuredTenantId);

  await prepareTenantScoped(
    database,
    tenantId,
    `
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES (?, 'Default tenant', CURRENT_TIMESTAMP)
      ON CONFLICT (tenant_id) DO NOTHING
    `,
  ).run();
}

export function createTenantDataAccess(
  database: TenantDatabase,
  tenantId: string,
): TenantDataAccess {
  const scopedTenantId = requiredTenantId(tenantId);

  return {
    tenantId: scopedTenantId,
    async findMonitoredDomain(domain) {
      return prepareTenantScoped(
        database,
        scopedTenantId,
        `
          SELECT tenant_id, domain, added_at, ingest_mode, report_token, is_active
          FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?
        `,
        [domain],
      ).first() as Promise<MonitoredDomainRow | null>;
    },
    async listReportsForPolicyDomain(policyDomain, limit) {
      const pageSize = requiredPageSize(limit);
      const result = await prepareTenantScoped(
        database,
        scopedTenantId,
        `
          SELECT
            id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end, r2_key,
            schema_generation, received_at, record_count
          FROM report
          WHERE tenant_id = ? AND policy_domain = ?
          ORDER BY received_at DESC
          LIMIT ?
        `,
        [policyDomain, pageSize],
      ).all();

      return result.results as ReportRow[];
    },
    async findReport(id) {
      return prepareTenantScoped(
        database,
        scopedTenantId,
        `
          SELECT
            id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end, r2_key,
            schema_generation, received_at, record_count
          FROM report
          WHERE tenant_id = ? AND id = ?
        `,
        [id],
      ).first() as Promise<ReportRow | null>;
    },
    async listSources(limit) {
      const pageSize = requiredPageSize(limit);
      const result = await prepareTenantScoped(
        database,
        scopedTenantId,
        `
          SELECT
            tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
            classification, first_seen, last_seen
          FROM source
          WHERE tenant_id = ?
          ORDER BY last_seen DESC
          LIMIT ?
        `,
        [pageSize],
      ).all();

      return result.results as SourceRow[];
    },
  };
}
