import { assertTenantScopedSql, type TenantDatabase } from "../../data/tenant";
import {
  TLS_RPT_RESULT_TYPE_MEANINGS,
  type TlsRptRegisteredResultType,
} from "../../ingest/parse/tlsrpt";
import type {
  TlsRptAnalytics,
  TlsRptAnalyticsQuery,
  TlsRptAnalyticsRepository,
  TlsRptFailingMxHost,
  TlsRptFailureType,
  TlsRptReporterCoverage,
  TlsRptSessionTotals,
  TlsRptTimePoint,
} from "./analytics-model";
import {
  type BoundedRowsResult,
  MAX_TLS_QUERY_ROWS,
  saturatingAdd,
  saturatingSessionCount,
  sliceBoundedRows,
} from "./bounded-counts";

const totalsSql = `
  SELECT
    r.tenant_id,
    CAST(MIN(TOTAL(p.success_count), 9007199254740991) AS INTEGER) AS successful_sessions,
    CAST(MIN(TOTAL(p.failure_count), 9007199254740991) AS INTEGER) AS failed_sessions,
    CASE WHEN TOTAL(p.success_count) > 9007199254740991 THEN 1 ELSE 0 END AS successful_sessions_saturated,
    CASE WHEN TOTAL(p.failure_count) > 9007199254740991 THEN 1 ELSE 0 END AS failed_sessions_saturated
  FROM report AS r
  INNER JOIN tlsrpt_policy AS p
    ON p.tenant_id = r.tenant_id AND p.report_id = r.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'tlsrpt'
    AND p.policy_domain = ?
    AND r.received_at >= ?
  GROUP BY r.tenant_id
`;

const timeSeriesSql = `
  SELECT
    r.tenant_id,
    r.period_start,
    r.period_end,
    p.mx_host AS policy_mx_targets,
    CAST(MIN(TOTAL(p.success_count), 9007199254740991) AS INTEGER) AS successful_sessions,
    CAST(MIN(TOTAL(p.failure_count), 9007199254740991) AS INTEGER) AS failed_sessions,
    CASE WHEN TOTAL(p.success_count) > 9007199254740991 THEN 1 ELSE 0 END AS successful_sessions_saturated,
    CASE WHEN TOTAL(p.failure_count) > 9007199254740991 THEN 1 ELSE 0 END AS failed_sessions_saturated,
    CASE
      WHEN TOTAL(p.success_count) + TOTAL(p.failure_count) = 0 THEN NULL
      ELSE (TOTAL(p.success_count) / (TOTAL(p.success_count) + TOTAL(p.failure_count))) * 100.0
    END AS success_rate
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
    CAST(MIN(TOTAL(f.failed_session_count), 9007199254740991) AS INTEGER) AS failed_sessions,
    CASE WHEN TOTAL(f.failed_session_count) > 9007199254740991 THEN 1 ELSE 0 END AS failed_sessions_saturated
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
  ORDER BY TOTAL(f.failed_session_count) DESC, f.result_type ASC
  LIMIT 5001
`;

const failingMxHostsSql = `
  SELECT
    r.tenant_id,
    f.receiving_mx_hostname,
    CAST(MIN(TOTAL(f.failed_session_count), 9007199254740991) AS INTEGER) AS failed_sessions,
    CASE WHEN TOTAL(f.failed_session_count) > 9007199254740991 THEN 1 ELSE 0 END AS failed_sessions_saturated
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
  ORDER BY TOTAL(f.failed_session_count) DESC, f.receiving_mx_hostname ASC
  LIMIT 5001
`;

const reporterCoverageSql = `
  SELECT
    r.tenant_id,
    COALESCE(NULLIF(TRIM(r.reporter_org), ''), r.reporter_email) AS reporter,
    COUNT(DISTINCT r.id) AS report_count,
    MIN(r.period_start) AS first_period_start,
    MAX(r.period_end) AS last_period_end,
    CAST(MIN(TOTAL(p.success_count), 9007199254740991) AS INTEGER) AS successful_sessions,
    CAST(MIN(TOTAL(p.failure_count), 9007199254740991) AS INTEGER) AS failed_sessions,
    CASE WHEN TOTAL(p.success_count) > 9007199254740991 THEN 1 ELSE 0 END AS successful_sessions_saturated,
    CASE WHEN TOTAL(p.failure_count) > 9007199254740991 THEN 1 ELSE 0 END AS failed_sessions_saturated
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
      const saturation = { saturated: false };

      // Keep D1 operations sequential: platform I/O shares a six-connection cap.
      const timeSeriesResult = await runQuery(database, scope, timeSeriesSql);
      const failureResult = await runQuery(database, scope, failureTypesSql);
      const failingMxResult = await runQuery(database, scope, failingMxHostsSql);
      const reporterResult = await runQuery(database, scope, reporterCoverageSql);

      const timeSeries = timeSeriesResult.rows.map((row) =>
        timePointFromRow(row, scope.tenantId, saturation),
      );
      const failureTypes = failureResult.rows.map((row) =>
        failureTypeFromRow(row, scope.tenantId, saturation),
      );
      const failingMxHosts = failingMxResult.rows.map((row, index) =>
        failingMxHostFromRow(row, scope.tenantId, index, saturation),
      );
      const reporters = reporterResult.rows.map((row) =>
        reporterFromRow(row, scope.tenantId, saturation),
      );

      // Compute overall totals from an ungrouped query when timeSeries is truncated so
      // slicing grouped rows never distorts domain-wide session totals.
      const totals = timeSeriesResult.truncated
        ? await loadTotals(database, scope, saturation)
        : sumSessions(timeSeries, saturation);

      const truncated =
        timeSeriesResult.truncated ||
        failureResult.truncated ||
        failingMxResult.truncated ||
        reporterResult.truncated;

      return {
        policyDomain: scope.policyDomain,
        receivedSince: scope.receivedSince,
        totals,
        timeSeries,
        failureTypes,
        failingMxHosts,
        reporters,
        truncated,
        saturated: saturation.saturated,
      } satisfies TlsRptAnalytics;
    },
  };
}

interface ValidatedScope {
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly receivedSince: string;
}

interface SaturationTracker {
  saturated: boolean;
}

function validatedScope(tenantId: string, query: TlsRptAnalyticsQuery): ValidatedScope {
  const normalizedTenantId = tenantId.trim();
  if (normalizedTenantId.length === 0) {
    throw new Error("tenantId is required for every TLS-RPT analytics query");
  }
  const policyDomain = query.policyDomain.trim().toLowerCase();
  if (policyDomain.length === 0) {
    throw new Error("policyDomain is required for TLS-RPT analytics");
  }
  const receivedSinceTimestamp = Date.parse(query.receivedSince);
  if (!Number.isFinite(receivedSinceTimestamp)) {
    throw new Error("receivedSince must be a valid date-time");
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
): Promise<BoundedRowsResult<unknown>> {
  assertTenantScopedSql(sql);
  const result = await database
    .prepare(sql)
    .bind(scope.tenantId, scope.policyDomain, scope.receivedSince)
    .all();
  return sliceBoundedRows(result.results, MAX_TLS_QUERY_ROWS);
}

async function loadTotals(
  database: TenantDatabase,
  scope: ValidatedScope,
  saturation: SaturationTracker,
): Promise<TlsRptSessionTotals> {
  const result = await runQuery(database, scope, totalsSql);
  const firstRow = result.rows[0];
  if (firstRow === undefined) {
    return { successfulSessions: 0, failedSessions: 0 };
  }
  const row = tenantRow(firstRow, scope.tenantId);
  return {
    successfulSessions: readSessionCount(
      row.successful_sessions,
      "successful_sessions",
      row.successful_sessions_saturated,
      saturation,
    ),
    failedSessions: readSessionCount(
      row.failed_sessions,
      "failed_sessions",
      row.failed_sessions_saturated,
      saturation,
    ),
  };
}

function timePointFromRow(
  value: unknown,
  tenantId: string,
  saturation: SaturationTracker,
): TlsRptTimePoint {
  const row = tenantRow(value, tenantId);
  const successful = saturatingSessionCount(
    row.successful_sessions,
    "successful_sessions",
    (name) => `TLS-RPT analytics returned an invalid ${name}`,
    row.successful_sessions_saturated,
  );
  const failed = saturatingSessionCount(
    row.failed_sessions,
    "failed_sessions",
    (name) => `TLS-RPT analytics returned an invalid ${name}`,
    row.failed_sessions_saturated,
  );
  const rowSaturated = successful.saturated || failed.saturated;
  if (rowSaturated) {
    saturation.saturated = true;
  }
  const successRate = readSuccessRate(row.success_rate, rowSaturated);
  return {
    periodStart: nonnegativeInteger(row.period_start, "period_start"),
    periodEnd: nonnegativeInteger(row.period_end, "period_end"),
    policyMxTargets: policyMxTargets(row.policy_mx_targets),
    successfulSessions: successful.value,
    failedSessions: failed.value,
    ...(successRate === undefined ? {} : { successRate }),
    ...(rowSaturated ? { saturated: true } : {}),
  };
}

function readSuccessRate(value: unknown, rowSaturated: boolean): number | null | undefined {
  if (value === undefined) {
    return rowSaturated ? null : undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("TLS-RPT analytics returned an invalid success_rate");
  }
  return Math.min(100, value);
}

function failureTypeFromRow(
  value: unknown,
  tenantId: string,
  saturation: SaturationTracker,
): TlsRptFailureType {
  const row = tenantRow(value, tenantId);
  const resultType = nonemptyString(row.result_type, "result_type");
  const registered = isRegisteredResultType(resultType);
  return {
    resultType,
    failedSessions: readSessionCount(
      row.failed_sessions,
      "failed_sessions",
      row.failed_sessions_saturated,
      saturation,
    ),
    explanation: registered
      ? asSentence(TLS_RPT_RESULT_TYPE_MEANINGS[resultType])
      : "The reporting sender supplied a result type this version does not recognise. Review the stored failure detail.",
    registered,
  };
}

function failingMxHostFromRow(
  value: unknown,
  tenantId: string,
  index: number,
  saturation: SaturationTracker,
): TlsRptFailingMxHost {
  const row = tenantRow(value, tenantId);
  return {
    rank: index + 1,
    mxHost: nonemptyString(row.receiving_mx_hostname, "receiving_mx_hostname"),
    failedSessions: readSessionCount(
      row.failed_sessions,
      "failed_sessions",
      row.failed_sessions_saturated,
      saturation,
    ),
  };
}

function reporterFromRow(
  value: unknown,
  tenantId: string,
  saturation: SaturationTracker,
): TlsRptReporterCoverage {
  const row = tenantRow(value, tenantId);
  return {
    reporter: nonemptyString(row.reporter, "reporter"),
    reportCount: nonnegativeInteger(row.report_count, "report_count"),
    firstPeriodStart: nonnegativeInteger(row.first_period_start, "first_period_start"),
    lastPeriodEnd: nonnegativeInteger(row.last_period_end, "last_period_end"),
    successfulSessions: readSessionCount(
      row.successful_sessions,
      "successful_sessions",
      row.successful_sessions_saturated,
      saturation,
    ),
    failedSessions: readSessionCount(
      row.failed_sessions,
      "failed_sessions",
      row.failed_sessions_saturated,
      saturation,
    ),
  };
}

function sumSessions(
  points: readonly TlsRptTimePoint[],
  saturation: SaturationTracker,
): TlsRptSessionTotals {
  let successfulSessions = 0;
  let failedSessions = 0;
  for (const point of points) {
    const nextSuccessful = saturatingAdd(successfulSessions, point.successfulSessions);
    successfulSessions = nextSuccessful.value;
    if (nextSuccessful.saturated) saturation.saturated = true;

    const nextFailed = saturatingAdd(failedSessions, point.failedSessions);
    failedSessions = nextFailed.value;
    if (nextFailed.saturated) saturation.saturated = true;
  }
  return { successfulSessions, failedSessions };
}

function readSessionCount(
  value: unknown,
  field: string,
  sqlSaturatedFlag: unknown,
  saturation: SaturationTracker,
): number {
  const parsed = saturatingSessionCount(
    value,
    field,
    (name) => `TLS-RPT analytics returned an invalid ${name}`,
    sqlSaturatedFlag,
  );
  if (parsed.saturated) {
    saturation.saturated = true;
  }
  return parsed.value;
}

function tenantRow(value: unknown, tenantId: string): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("TLS-RPT analytics query crossed its tenant boundary");
  }
  return value;
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`TLS-RPT analytics returned an invalid ${field}`);
  }
  return value;
}

function policyMxTargets(value: unknown): readonly string[] {
  if (value === null) return Object.freeze([]);
  const targets = nonemptyString(value, "policy_mx_targets")
    .split(",")
    .map((target) => target.trim().toLowerCase())
    .filter((target) => target !== "");
  if (targets.length === 0) {
    throw new Error("TLS-RPT analytics returned invalid policy_mx_targets");
  }
  return Object.freeze([...new Set(targets)]);
}

function nonnegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`TLS-RPT analytics returned an invalid ${field}`);
  }
  return value as number;
}

function isRegisteredResultType(value: string): value is TlsRptRegisteredResultType {
  return Object.hasOwn(TLS_RPT_RESULT_TYPE_MEANINGS, value);
}

function asSentence(value: string): string {
  const sentence = `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
  return sentence.endsWith(".") ? sentence : `${sentence}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
