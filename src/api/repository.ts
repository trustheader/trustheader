import { assertTenantScopedSql, type TenantDatabase } from '../data/tenant';
import type { ReportType } from '../shared/types';

export interface ReportListQuery {
  readonly policyDomain: string;
  readonly limit: number;
}

export interface ApiReportSummary {
  readonly id: number;
  readonly reportType: ReportType;
  readonly policyDomain: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly receivedAt: string;
  readonly recordCount: number;
}

export interface TenantReportStore {
  listReports(
    tenantId: string,
    query: ReportListQuery,
  ): Promise<readonly ApiReportSummary[]>;
  findReport(
    tenantId: string,
    reportId: number,
  ): Promise<ApiReportSummary | null>;
}

export interface ApiReportRepository {
  listReports(
    tenantId: string,
    query: ReportListQuery,
  ): Promise<readonly ApiReportSummary[]>;
  findReport(
    tenantId: string,
    reportId: number,
  ): Promise<ApiReportSummary | null>;
}

const listReportsSql = `
  SELECT
    id, tenant_id, report_type, policy_domain, period_start, period_end,
    received_at, record_count
  FROM report
  WHERE tenant_id = ? AND policy_domain = ?
  ORDER BY received_at DESC
  LIMIT ?
`;

const findReportSql = `
  SELECT
    id, tenant_id, report_type, policy_domain, period_start, period_end,
    received_at, record_count
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

export function createD1TenantReportStore(
  database: TenantDatabase,
): TenantReportStore {
  return {
    async listReports(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        listReportsSql,
        query.policyDomain,
        query.limit,
      ).all();
      return result.results.map((row) =>
        reportSummaryFromRow(row, scopedTenantId),
      );
    },
    async findReport(tenantId, reportId) {
      const scopedTenantId = requiredTenantId(tenantId);
      const row = await prepareTenantQuery(
        database,
        scopedTenantId,
        findReportSql,
        reportId,
      ).first();
      return row === null ? null : reportSummaryFromRow(row, scopedTenantId);
    },
  };
}

export function createApiReportRepository(
  store: TenantReportStore,
): ApiReportRepository {
  return {
    async listReports(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (
        query.policyDomain.trim().length === 0 ||
        !Number.isSafeInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 100
      ) {
        throw new Error('Report list query is invalid');
      }
      return store.listReports(scopedTenantId, query);
    },
    async findReport(tenantId, reportId) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (!Number.isSafeInteger(reportId) || reportId < 1) {
        throw new Error('Report id is invalid');
      }
      return store.findReport(scopedTenantId, reportId);
    },
  };
}

function prepareTenantQuery(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  ...values: unknown[]
) {
  assertTenantScopedSql(sql);
  return database.prepare(sql).bind(tenantId, ...values);
}

function requiredTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (normalized.length === 0) {
    throw new Error('tenantId is required for every API query');
  }
  return normalized;
}

function reportSummaryFromRow(
  value: unknown,
  tenantId: string,
): ApiReportSummary {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error('Report query crossed its tenant boundary');
  }
  if (
    !isPositiveInteger(value.id) ||
    !isReportType(value.report_type) ||
    typeof value.policy_domain !== 'string' ||
    !isNonNegativeInteger(value.period_start) ||
    !isNonNegativeInteger(value.period_end) ||
    typeof value.received_at !== 'string' ||
    !isNonNegativeInteger(value.record_count)
  ) {
    throw new Error('Report query returned an invalid row');
  }
  return {
    id: value.id,
    reportType: value.report_type,
    policyDomain: value.policy_domain,
    periodStart: value.period_start,
    periodEnd: value.period_end,
    receivedAt: value.received_at,
    recordCount: value.record_count,
  };
}

function isReportType(value: unknown): value is ReportType {
  return (
    value === 'dmarc-aggregate' ||
    value === 'dmarc-failure' ||
    value === 'tlsrpt' ||
    value === 'unknown'
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
