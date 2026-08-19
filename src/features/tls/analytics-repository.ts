import { assertTenantScopedSql, type TenantDatabase } from '../../data/tenant';
import {
  TLS_RPT_RESULT_TYPE_MEANINGS,
  type TlsRptRegisteredResultType,
} from '../../ingest/parse/tlsrpt';
import type {
  TlsRptAnalytics,
  TlsRptAnalyticsQuery,
  TlsRptAnalyticsRepository,
  TlsRptFailingMxHost,
  TlsRptFailureType,
  TlsRptReporterCoverage,
  TlsRptTimePoint,
} from './analytics-model';

const MAX_RESULT_ROWS = 5_000;

const timeSeriesSql = `
  SELECT
    r.tenant_id,
    r.period_start,
    r.period_end,
    p.mx_host AS policy_mx_targets,
    SUM(p.success_count) AS successful_sessions,
    SUM(p.failure_count) AS failed_sessions
  FROM report AS r
  INNER JOIN tlsrpt_policy AS p
    ON p.tenant_id = r.tenant_id AND p.report_id = r.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'tlsrpt'
    AND p.policy_domain = ?
    AND r.received_at >= ?
  GROUP BY
    r.tenant_id, r.period_start, r.period_end, p.mx_host
  ORDER BY r.period_start ASC, r.period_end ASC, p.mx_host ASC
  LIMIT 5001
`;

const failureTypesSql = `
  SELECT
    r.tenant_id,
    f.result_type,
    SUM(f.failed_session_count) AS failed_sessions
  FROM report AS r
  INNER JOIN tlsrpt_policy AS p
    ON p.tenant_id = r.tenant_id AND p.report_id = r.id
  INNER JOIN tlsrpt_failure AS f
    ON f.tenant_id = p.tenant_id AND f.tlsrpt_policy_id = p.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'tlsrpt'
    AND p.policy_domain = ?
    AND r.received_at >= ?
  GROUP BY r.tenant_id, f.result_type
  ORDER BY failed_sessions DESC, f.result_type ASC
  LIMIT 5001
`;

const failingMxHostsSql = `
  SELECT
    r.tenant_id,
    f.receiving_mx_hostname,
    SUM(f.failed_session_count) AS failed_sessions
  FROM report AS r
  INNER JOIN tlsrpt_policy AS p
    ON p.tenant_id = r.tenant_id AND p.report_id = r.id
  INNER JOIN tlsrpt_failure AS f
    ON f.tenant_id = p.tenant_id AND f.tlsrpt_policy_id = p.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'tlsrpt'
    AND p.policy_domain = ?
    AND r.received_at >= ?
    AND NULLIF(TRIM(f.receiving_mx_hostname), '') IS NOT NULL
  GROUP BY r.tenant_id, f.receiving_mx_hostname
  ORDER BY failed_sessions DESC, f.receiving_mx_hostname ASC
  LIMIT 5001
`;

const reporterCoverageSql = `
  SELECT
    r.tenant_id,
    COALESCE(NULLIF(TRIM(r.reporter_org), ''), r.reporter_email) AS reporter,
    COUNT(DISTINCT r.id) AS report_count,
    MIN(r.period_start) AS first_period_start,
    MAX(r.period_end) AS last_period_end,
    SUM(p.success_count) AS successful_sessions,
    SUM(p.failure_count) AS failed_sessions
  FROM report AS r
  INNER JOIN tlsrpt_policy AS p
    ON p.tenant_id = r.tenant_id AND p.report_id = r.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'tlsrpt'
    AND p.policy_domain = ?
    AND r.received_at >= ?
  GROUP BY
    r.tenant_id,
    COALESCE(NULLIF(TRIM(r.reporter_org), ''), r.reporter_email)
  ORDER BY report_count DESC, reporter ASC
  LIMIT 5001
`;

export function createD1TlsRptAnalyticsRepository(
  database: TenantDatabase,
): TlsRptAnalyticsRepository {
  return {
    async getDomainAnalytics(tenantId, query) {
      const scope = validatedScope(tenantId, query);

      // Keep D1 operations sequential: platform I/O shares a six-connection cap.
      const timeSeriesRows = await runQuery(database, scope, timeSeriesSql);
      const failureRows = await runQuery(database, scope, failureTypesSql);
      const failingMxRows = await runQuery(database, scope, failingMxHostsSql);
      const reporterRows = await runQuery(database, scope, reporterCoverageSql);

      const timeSeries = timeSeriesRows.map((row) =>
        timePointFromRow(row, scope.tenantId),
      );
      const failureTypes = failureRows.map((row) =>
        failureTypeFromRow(row, scope.tenantId),
      );
      const failingMxHosts = failingMxRows.map((row, index) =>
        failingMxHostFromRow(row, scope.tenantId, index),
      );
      const reporters = reporterRows.map((row) =>
        reporterFromRow(row, scope.tenantId),
      );

      return {
        policyDomain: scope.policyDomain,
        receivedSince: scope.receivedSince,
        totals: sumSessions(timeSeries),
        timeSeries,
        failureTypes,
        failingMxHosts,
        reporters,
      } satisfies TlsRptAnalytics;
    },
  };
}

interface ValidatedScope {
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly receivedSince: string;
}

function validatedScope(
  tenantId: string,
  query: TlsRptAnalyticsQuery,
): ValidatedScope {
  const normalizedTenantId = tenantId.trim();
  if (normalizedTenantId.length === 0) {
    throw new Error('tenantId is required for every TLS-RPT analytics query');
  }
  const policyDomain = query.policyDomain.trim().toLowerCase();
  if (policyDomain.length === 0) {
    throw new Error('policyDomain is required for TLS-RPT analytics');
  }
  const receivedSinceTimestamp = Date.parse(query.receivedSince);
  if (!Number.isFinite(receivedSinceTimestamp)) {
    throw new Error('receivedSince must be a valid date-time');
  }
  return {
    tenantId: normalizedTenantId,
    policyDomain,
    receivedSince: new Date(receivedSinceTimestamp).toISOString(),
  };
}

async function runQuery(
  database: TenantDatabase,
  scope: ValidatedScope,
  sql: string,
): Promise<readonly unknown[]> {
  assertTenantScopedSql(sql);
  const result = await database
    .prepare(sql)
    .bind(scope.tenantId, scope.policyDomain, scope.receivedSince)
    .all();
  if (result.results.length > MAX_RESULT_ROWS) {
    throw new Error(
      'TLS-RPT analytics range exceeds the bounded query result size',
    );
  }
  return result.results;
}

function timePointFromRow(value: unknown, tenantId: string): TlsRptTimePoint {
  const row = tenantRow(value, tenantId);
  return {
    periodStart: nonnegativeInteger(row.period_start, 'period_start'),
    periodEnd: nonnegativeInteger(row.period_end, 'period_end'),
    policyMxTargets: policyMxTargets(row.policy_mx_targets),
    successfulSessions: nonnegativeInteger(
      row.successful_sessions,
      'successful_sessions',
    ),
    failedSessions: nonnegativeInteger(row.failed_sessions, 'failed_sessions'),
  };
}

function failureTypeFromRow(
  value: unknown,
  tenantId: string,
): TlsRptFailureType {
  const row = tenantRow(value, tenantId);
  const resultType = nonemptyString(row.result_type, 'result_type');
  const registered = isRegisteredResultType(resultType);
  return {
    resultType,
    failedSessions: nonnegativeInteger(row.failed_sessions, 'failed_sessions'),
    explanation: registered
      ? asSentence(TLS_RPT_RESULT_TYPE_MEANINGS[resultType])
      : 'The reporting sender supplied a result type this version does not recognise. Review the stored failure detail.',
    registered,
  };
}

function failingMxHostFromRow(
  value: unknown,
  tenantId: string,
  index: number,
): TlsRptFailingMxHost {
  const row = tenantRow(value, tenantId);
  return {
    rank: index + 1,
    mxHost: nonemptyString(row.receiving_mx_hostname, 'receiving_mx_hostname'),
    failedSessions: nonnegativeInteger(row.failed_sessions, 'failed_sessions'),
  };
}

function reporterFromRow(
  value: unknown,
  tenantId: string,
): TlsRptReporterCoverage {
  const row = tenantRow(value, tenantId);
  return {
    reporter: nonemptyString(row.reporter, 'reporter'),
    reportCount: nonnegativeInteger(row.report_count, 'report_count'),
    firstPeriodStart: nonnegativeInteger(
      row.first_period_start,
      'first_period_start',
    ),
    lastPeriodEnd: nonnegativeInteger(row.last_period_end, 'last_period_end'),
    successfulSessions: nonnegativeInteger(
      row.successful_sessions,
      'successful_sessions',
    ),
    failedSessions: nonnegativeInteger(row.failed_sessions, 'failed_sessions'),
  };
}

function sumSessions(points: readonly TlsRptTimePoint[]) {
  return points.reduce(
    (totals, point) => ({
      successfulSessions: totals.successfulSessions + point.successfulSessions,
      failedSessions: totals.failedSessions + point.failedSessions,
    }),
    { successfulSessions: 0, failedSessions: 0 },
  );
}

function tenantRow(value: unknown, tenantId: string): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error('TLS-RPT analytics query crossed its tenant boundary');
  }
  return value;
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`TLS-RPT analytics returned an invalid ${field}`);
  }
  return value;
}

function policyMxTargets(value: unknown): readonly string[] {
  if (value === null) return Object.freeze([]);
  const targets = nonemptyString(value, 'policy_mx_targets')
    .split(',')
    .map((target) => target.trim().toLowerCase())
    .filter((target) => target !== '');
  if (targets.length === 0) {
    throw new Error('TLS-RPT analytics returned invalid policy_mx_targets');
  }
  return Object.freeze([...new Set(targets)]);
}

function nonnegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`TLS-RPT analytics returned an invalid ${field}`);
  }
  return value as number;
}

function isRegisteredResultType(
  value: string,
): value is TlsRptRegisteredResultType {
  return Object.hasOwn(TLS_RPT_RESULT_TYPE_MEANINGS, value);
}

function asSentence(value: string): string {
  const sentence = `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
  return sentence.endsWith('.') ? sentence : `${sentence}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
