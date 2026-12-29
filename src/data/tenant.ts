export const DEFAULT_TENANT_ID = "default";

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

export function resolveDefaultTenantId(configuredTenantId?: string): string {
  const normalizedTenantId = configuredTenantId?.trim();

  return normalizedTenantId === undefined || normalizedTenantId.length === 0
    ? DEFAULT_TENANT_ID
    : normalizedTenantId;
}

export function assertTenantScopedSql(sql: string): void {
  const statement = sql.trim();
  const insertColumns = /^INSERT\s+INTO\s+\w+\s*\(([^)]*)\)/i.exec(statement)?.[1];
  const hasTenantInsertColumn = /\btenant_id\b/i.test(insertColumns ?? "");
  const hasTenantPredicate = /\bWHERE\b[\s\S]*\btenant_id\s*=\s*\?/i.test(statement);

  if (!hasTenantInsertColumn && !hasTenantPredicate) {
    throw new Error("Tenant-scoped data access requires a tenant_id predicate or insert column.");
  }
}

function requiredTenantId(tenantId: string): string {
  const normalizedTenantId = tenantId.trim();

  if (normalizedTenantId.length === 0) {
    throw new Error("tenant_id must not be empty.");
  }

  return normalizedTenantId;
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
