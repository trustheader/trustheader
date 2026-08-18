import {
  EXPORT_FORMATS,
  EXPORT_RESOURCES,
  MAX_EXPORT_LIMIT,
  type ExportQuery,
  type ExportRepository,
  type FindingExportRow,
  type ReportExportRow,
  type SourceExportRow,
} from '../../api/export';
import { assertTenantScopedSql, type TenantDatabase } from '../../data/tenant';

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1_000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;

export interface D1ExportRepositoryOptions {
  readonly pageSize?: number;
}

interface ReportCursor {
  readonly receivedAt: string;
  readonly id: number;
}

interface SourceCursor {
  readonly lastSeen: string;
  readonly ip: string;
}

interface FindingCursor {
  readonly startedAt: string;
  readonly runId: number;
  readonly rowId: number;
}

interface TimeBounds {
  readonly lower?: string;
  readonly upper?: { readonly value: string; readonly exclusive: boolean };
}

export function createD1ExportRepository(
  database: TenantDatabase,
  options: D1ExportRepositoryOptions = {},
): ExportRepository {
  const pageSize = requiredPageSize(options.pageSize ?? DEFAULT_PAGE_SIZE);

  return {
    streamExportRows(tenantId, query) {
      try {
        const scopedTenantId = requiredTenantId(tenantId);
        validateQuery(query);
        const rows =
          query.resource === 'reports'
            ? streamReports(database, scopedTenantId, query, pageSize)
            : query.resource === 'sources'
              ? streamSources(database, scopedTenantId, query, pageSize)
              : streamFindings(database, scopedTenantId, query, pageSize);
        return Promise.resolve(rows);
      } catch (error) {
        return Promise.reject(
          error instanceof Error
            ? error
            : new Error('Export repository validation failed'),
        );
      }
    },
  };
}

async function* streamReports(
  database: TenantDatabase,
  tenantId: string,
  query: Extract<ExportQuery, { readonly resource: 'reports' }>,
  pageSize: number,
): AsyncGenerator<ReportExportRow> {
  const bounds = timeBounds(query.from, query.to);
  let cursor: ReportCursor | undefined;
  let emitted = 0;

  while (emitted < query.limit) {
    const clauses = ['r.tenant_id = ?'];
    const values: unknown[] = [];
    appendValueFilter(clauses, values, 'r.policy_domain', query.policyDomain);
    appendTimeFilters(clauses, values, 'r.received_at', bounds);
    if (cursor !== undefined) {
      clauses.push('(r.received_at < ? OR (r.received_at = ? AND r.id < ?))');
      values.push(cursor.receivedAt, cursor.receivedAt, cursor.id);
    }
    const requested = Math.min(pageSize, query.limit - emitted);
    values.push(requested);
    const page = await readTenantPage(
      database,
      tenantId,
      `
        SELECT
          r.id, r.tenant_id, r.report_type, r.reporter_org, r.reporter_email,
          r.external_report_id, r.policy_domain, r.period_start, r.period_end,
          r.r2_key, r.schema_generation, r.received_at, r.record_count
        FROM report r
        WHERE ${clauses.join(' AND ')}
        ORDER BY r.received_at DESC, r.id DESC
        LIMIT ?
      `,
      values,
    );
    if (page.length === 0) return;

    for (const value of page) {
      if (emitted >= query.limit) return;
      const row = reportFromD1(value, tenantId);
      cursor = { receivedAt: row.received_at, id: row.id };
      emitted += 1;
      yield row;
    }
    if (page.length < requested) return;
  }
}

async function* streamSources(
  database: TenantDatabase,
  tenantId: string,
  query: Extract<ExportQuery, { readonly resource: 'sources' }>,
  pageSize: number,
): AsyncGenerator<SourceExportRow> {
  const bounds = timeBounds(query.from, query.to);
  let cursor: SourceCursor | undefined;
  let emitted = 0;

  while (emitted < query.limit) {
    const clauses = ['s.tenant_id = ?'];
    const values: unknown[] = [];
    if (
      query.policyDomain !== undefined ||
      bounds.lower !== undefined ||
      bounds.upper !== undefined
    ) {
      const observationClauses = ['d.tenant_id = ?', 'd.source_ip = s.ip'];
      const observationValues: unknown[] = [tenantId];
      appendValueFilter(
        observationClauses,
        observationValues,
        'r.policy_domain',
        query.policyDomain,
      );
      appendTimeFilters(
        observationClauses,
        observationValues,
        'r.received_at',
        bounds,
      );
      clauses.push(`
        EXISTS (
          SELECT 1
          FROM dmarc_row d
          INNER JOIN report r
            ON r.tenant_id = d.tenant_id AND r.id = d.report_id
          WHERE ${observationClauses.join(' AND ')}
        )
      `);
      values.push(...observationValues);
    }
    if (cursor !== undefined) {
      clauses.push('(s.last_seen < ? OR (s.last_seen = ? AND s.ip > ?))');
      values.push(cursor.lastSeen, cursor.lastSeen, cursor.ip);
    }
    const requested = Math.min(pageSize, query.limit - emitted);
    values.push(requested);
    const page = await readTenantPage(
      database,
      tenantId,
      `
        SELECT
          s.tenant_id, s.ip, s.ptr, s.fcrdns_ok, s.asn, s.as_org,
          s.provider_key, s.classification, s.first_seen, s.last_seen
        FROM source s
        WHERE ${clauses.join(' AND ')}
        ORDER BY s.last_seen DESC, s.ip ASC
        LIMIT ?
      `,
      values,
    );
    if (page.length === 0) return;

    for (const value of page) {
      if (emitted >= query.limit) return;
      const row = sourceFromD1(value, tenantId);
      cursor = { lastSeen: row.last_seen, ip: row.ip };
      emitted += 1;
      yield row;
    }
    if (page.length < requested) return;
  }
}

async function* streamFindings(
  database: TenantDatabase,
  tenantId: string,
  query: Extract<ExportQuery, { readonly resource: 'findings' }>,
  pageSize: number,
): AsyncGenerator<FindingExportRow> {
  const bounds = timeBounds(query.from, query.to);
  let cursor: FindingCursor | undefined;
  let emitted = 0;

  while (emitted < query.limit) {
    const clauses = ['f.tenant_id = ?'];
    const values: unknown[] = [];
    appendValueFilter(clauses, values, 'a.domain', query.policyDomain);
    appendTimeFilters(clauses, values, 'a.started_at', bounds);
    appendValueFilter(clauses, values, 'f.status', query.status);
    appendValueFilter(clauses, values, 'f.severity', query.severity);
    if (cursor !== undefined) {
      clauses.push(`(
        a.started_at < ?
        OR (a.started_at = ? AND a.id < ?)
        OR (a.started_at = ? AND a.id = ? AND f.rowid > ?)
      )`);
      values.push(
        cursor.startedAt,
        cursor.startedAt,
        cursor.runId,
        cursor.startedAt,
        cursor.runId,
        cursor.rowId,
      );
    }
    const requested = Math.min(pageSize, query.limit - emitted);
    values.push(requested);
    const page = await readTenantPage(
      database,
      tenantId,
      `
        SELECT
          f.tenant_id, f.assessment_run_id, f.check_id, f.status, f.severity,
          f.observed, f.expected, f.detail,
          a.started_at AS assessment_started_at,
          f.rowid AS export_cursor
        FROM assessment_finding f
        INNER JOIN assessment_run a
          ON a.tenant_id = f.tenant_id AND a.id = f.assessment_run_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY a.started_at DESC, a.id DESC, f.rowid ASC
        LIMIT ?
      `,
      values,
    );
    if (page.length === 0) return;

    for (const value of page) {
      if (emitted >= query.limit) return;
      const parsed = findingFromD1(value, tenantId);
      cursor = parsed.cursor;
      emitted += 1;
      yield parsed.row;
    }
    if (page.length < requested) return;
  }
}

async function readTenantPage(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: readonly unknown[],
): Promise<readonly unknown[]> {
  assertTenantScopedSql(sql);
  const result = await database
    .prepare(sql)
    .bind(tenantId, ...values)
    .all();
  return result.results;
}

function appendValueFilter(
  clauses: string[],
  values: unknown[],
  column: string,
  value: string | undefined,
): void {
  if (value === undefined) return;
  clauses.push(`${column} = ?`);
  values.push(value);
}

function appendTimeFilters(
  clauses: string[],
  values: unknown[],
  column: string,
  bounds: TimeBounds,
): void {
  if (bounds.lower !== undefined) {
    clauses.push(`${column} >= ?`);
    values.push(bounds.lower);
  }
  if (bounds.upper !== undefined) {
    clauses.push(`${column} ${bounds.upper.exclusive ? '<' : '<='} ?`);
    values.push(bounds.upper.value);
  }
}

function timeBounds(from?: string, to?: string): TimeBounds {
  return {
    ...(from === undefined ? {} : { lower: lowerTimeBound(from) }),
    ...(to === undefined ? {} : { upper: upperTimeBound(to) }),
  };
}

function lowerTimeBound(value: string): string {
  return datePattern.test(value)
    ? `${value}T00:00:00.000Z`
    : canonicalInstant(value);
}

function upperTimeBound(value: string): {
  readonly value: string;
  readonly exclusive: boolean;
} {
  if (!datePattern.test(value)) {
    return { value: canonicalInstant(value), exclusive: false };
  }
  const nextDay = new Date(`${value}T00:00:00.000Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  return { value: nextDay.toISOString(), exclusive: true };
}

function canonicalInstant(value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Error('Export time is invalid');
  return new Date(milliseconds).toISOString();
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId.length === 0) throw new Error('tenantId is required');
  return tenantId;
}

function requiredPageSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new Error('Export page size is invalid');
  }
  return value;
}

function validateQuery(query: ExportQuery): void {
  if (
    !EXPORT_RESOURCES.includes(query.resource) ||
    !EXPORT_FORMATS.includes(query.format) ||
    !Number.isSafeInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > MAX_EXPORT_LIMIT
  ) {
    throw new Error('Export query or limit is invalid');
  }
}

function reportFromD1(value: unknown, tenantId: string): ReportExportRow {
  const row = tenantRecord(value, tenantId);
  if (
    !isPositiveInteger(row.id) ||
    !isReportType(row.report_type) ||
    !isNullableString(row.reporter_org) ||
    typeof row.reporter_email !== 'string' ||
    typeof row.external_report_id !== 'string' ||
    typeof row.policy_domain !== 'string' ||
    !isNonNegativeInteger(row.period_start) ||
    !isNonNegativeInteger(row.period_end) ||
    typeof row.r2_key !== 'string' ||
    !isSchemaGeneration(row.schema_generation) ||
    typeof row.received_at !== 'string' ||
    !isNonNegativeInteger(row.record_count)
  ) {
    throw new Error('Export query returned an invalid report row');
  }
  return {
    id: row.id,
    report_type: row.report_type,
    reporter_org: row.reporter_org,
    reporter_email: row.reporter_email,
    external_report_id: row.external_report_id,
    policy_domain: row.policy_domain,
    period_start: row.period_start,
    period_end: row.period_end,
    r2_key: row.r2_key,
    schema_generation: row.schema_generation,
    received_at: row.received_at,
    record_count: row.record_count,
  };
}

function sourceFromD1(value: unknown, tenantId: string): SourceExportRow {
  const row = tenantRecord(value, tenantId);
  if (
    typeof row.ip !== 'string' ||
    !isNullableString(row.ptr) ||
    !isNullableFlag(row.fcrdns_ok) ||
    !isNullableInteger(row.asn) ||
    !isNullableString(row.as_org) ||
    !isNullableString(row.provider_key) ||
    !isNullableString(row.classification) ||
    typeof row.first_seen !== 'string' ||
    typeof row.last_seen !== 'string'
  ) {
    throw new Error('Export query returned an invalid source row');
  }
  return {
    ip: row.ip,
    ptr: row.ptr,
    fcrdns_ok: row.fcrdns_ok,
    asn: row.asn,
    as_org: row.as_org,
    provider_key: row.provider_key,
    classification: row.classification,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
  };
}

function findingFromD1(
  value: unknown,
  tenantId: string,
): { readonly row: FindingExportRow; readonly cursor: FindingCursor } {
  const row = tenantRecord(value, tenantId);
  if (
    !isPositiveInteger(row.assessment_run_id) ||
    typeof row.check_id !== 'string' ||
    !isFindingStatus(row.status) ||
    !isFindingSeverity(row.severity) ||
    !isNullableString(row.observed) ||
    !isNullableString(row.expected) ||
    !isNullableString(row.detail) ||
    typeof row.assessment_started_at !== 'string' ||
    !isPositiveInteger(row.export_cursor)
  ) {
    throw new Error('Export query returned an invalid finding row');
  }
  return {
    row: {
      assessment_run_id: row.assessment_run_id,
      check_id: row.check_id,
      status: row.status,
      severity: row.severity,
      observed: row.observed,
      expected: row.expected,
      detail: row.detail,
    },
    cursor: {
      startedAt: row.assessment_started_at,
      runId: row.assessment_run_id,
      rowId: row.export_cursor,
    },
  };
}

function tenantRecord(
  value: unknown,
  tenantId: string,
): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error('Export query crossed its tenant boundary');
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReportType(value: unknown): value is ReportExportRow['report_type'] {
  return (
    value === 'dmarc-aggregate' ||
    value === 'dmarc-failure' ||
    value === 'tlsrpt' ||
    value === 'unknown'
  );
}

function isSchemaGeneration(
  value: unknown,
): value is ReportExportRow['schema_generation'] {
  return value === 'rfc7489' || value === 'rfc9990' || value === 'rfc8460';
}

function isFindingStatus(value: unknown): value is FindingExportRow['status'] {
  return (
    value === 'pass' ||
    value === 'fail' ||
    value === 'warn' ||
    value === 'info' ||
    value === 'skipped' ||
    value === 'error'
  );
}

function isFindingSeverity(
  value: unknown,
): value is FindingExportRow['severity'] {
  return value === 'critical' || value === 'warn' || value === 'info';
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === 'number' && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === 'number' && value >= 0;
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || Number.isSafeInteger(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableFlag(value: unknown): value is 0 | 1 | null {
  return value === null || value === 0 || value === 1;
}
