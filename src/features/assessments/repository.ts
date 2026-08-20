import type {
  ApiAssessmentRepository,
  ApiAssessmentRun,
  ApiAssessmentRunSummary,
  AssessmentListQuery,
} from '../../api/repository';
import type { ComplianceTrendRow } from '../../analytics/compliance-trend';
import { assertTenantScopedSql, type TenantDatabase } from '../../data/tenant';

export interface SelectorPassRateBucketRow {
  readonly tenantId: string;
  readonly selector: string;
  readonly sourceIp: string;
  readonly bucketDate: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly passMessages: number;
  readonly totalMessages: number;
}

export interface AssessmentFeatureRangeQuery {
  readonly policyDomain: string;
  readonly startEpoch: number;
  readonly endEpoch: number;
}

export interface AssessmentFeatureRepository {
  listAssessmentRuns(
    tenantId: string,
    query: AssessmentListQuery,
  ): Promise<readonly ApiAssessmentRunSummary[]>;
  findAssessmentRun(
    tenantId: string,
    runId: number,
  ): Promise<ApiAssessmentRun | null>;
  listSelectorPassRateBuckets(
    tenantId: string,
    query: AssessmentFeatureRangeQuery,
  ): Promise<readonly SelectorPassRateBucketRow[]>;
  listComplianceTrendRows(
    tenantId: string,
    query: AssessmentFeatureRangeQuery,
  ): Promise<readonly ComplianceTrendRow[]>;
}

const selectorPassRateSql = `
  WITH auth AS (
    SELECT
      auth.tenant_id,
      auth.dmarc_row_id,
      lower(trim(auth.selector)) AS selector,
      MAX(CASE WHEN lower(auth.result) = 'pass' THEN 1 ELSE 0 END) AS passed
    FROM dmarc_auth_dkim AS auth
    WHERE auth.tenant_id = ?
      AND auth.selector IS NOT NULL
      AND trim(auth.selector) <> ''
      AND lower(auth.result) IN ('pass', 'fail')
    GROUP BY auth.tenant_id, auth.dmarc_row_id, lower(trim(auth.selector))
  )
  SELECT
    auth.tenant_id,
    auth.selector,
    row.source_ip,
    date(report.period_end, 'unixepoch') AS bucket_date,
    MIN(report.period_start) AS first_seen,
    MAX(report.period_end) AS last_seen,
    SUM(CASE WHEN auth.passed = 1 THEN row.count ELSE 0 END) AS pass_messages,
    SUM(row.count) AS total_messages
  FROM auth
  INNER JOIN dmarc_row AS row
    ON row.tenant_id = auth.tenant_id
   AND row.id = auth.dmarc_row_id
  INNER JOIN report
    ON report.tenant_id = row.tenant_id
   AND report.id = row.report_id
  WHERE report.policy_domain = ?
    AND report.period_end >= ?
    AND report.period_start <= ?
    AND (
      report.authenticity_effective_disposition IS NULL
      OR report.authenticity_effective_disposition = 'include'
    )
  GROUP BY
    auth.tenant_id, auth.selector, row.source_ip, bucket_date
  ORDER BY selector, bucket_date, row.source_ip
`;

const complianceTrendSql = `
  WITH evaluated AS (
    SELECT
      row.tenant_id,
      report.period_end,
      row.count,
      CASE
        WHEN lower(row.dkim_evaluated) = 'pass'
          OR lower(row.spf_evaluated) = 'pass'
          THEN 'pass'
        WHEN lower(row.dkim_evaluated) = 'fail'
          AND lower(row.spf_evaluated) = 'fail'
          THEN 'fail'
        ELSE NULL
      END AS aligned_outcome
    FROM dmarc_row AS row
    INNER JOIN report
      ON report.tenant_id = row.tenant_id
     AND report.id = row.report_id
    WHERE row.tenant_id = ?
      AND report.policy_domain = ?
      AND report.period_end >= ?
      AND report.period_start <= ?
      AND (
        report.authenticity_effective_disposition IS NULL
        OR report.authenticity_effective_disposition = 'include'
      )
  )
  SELECT
    evaluated.tenant_id,
    date(evaluated.period_end, 'unixepoch') AS bucket_date,
    evaluated.aligned_outcome AS policy_evaluated_dkim,
    evaluated.aligned_outcome AS policy_evaluated_spf,
    SUM(evaluated.count) AS message_count
  FROM evaluated
  WHERE evaluated.aligned_outcome IS NOT NULL
  GROUP BY
    evaluated.tenant_id, bucket_date, evaluated.aligned_outcome
  ORDER BY bucket_date, evaluated.aligned_outcome
`;

export function createAssessmentFeatureRepository(
  assessments: ApiAssessmentRepository,
  database: TenantDatabase,
): AssessmentFeatureRepository {
  return {
    listAssessmentRuns(tenantId, query) {
      return assessments.listAssessmentRuns(requiredTenantId(tenantId), query);
    },
    findAssessmentRun(tenantId, runId) {
      return assessments.findAssessmentRun(requiredTenantId(tenantId), runId);
    },
    async listSelectorPassRateBuckets(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      const range = validRangeQuery(query);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        selectorPassRateSql,
        range.policyDomain,
        range.startEpoch,
        range.endEpoch,
      ).all();
      return Object.freeze(
        result.results.map((row) => selectorBucketFromRow(row, scopedTenantId)),
      );
    },
    async listComplianceTrendRows(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      const range = validRangeQuery(query);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        complianceTrendSql,
        range.policyDomain,
        range.startEpoch,
        range.endEpoch,
      ).all();
      return Object.freeze(
        result.results.map((row) => trendRowFromRow(row, scopedTenantId)),
      );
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
  if (normalized === '') {
    throw new Error('tenantId is required for every assessment feature query');
  }
  return normalized;
}

function validRangeQuery(
  query: AssessmentFeatureRangeQuery,
): AssessmentFeatureRangeQuery {
  const policyDomain = query.policyDomain.trim().toLowerCase();
  if (
    policyDomain === '' ||
    !Number.isSafeInteger(query.startEpoch) ||
    !Number.isSafeInteger(query.endEpoch) ||
    query.startEpoch < 0 ||
    query.endEpoch < query.startEpoch
  ) {
    throw new Error('Assessment feature range query is invalid');
  }
  return { ...query, policyDomain };
}

function selectorBucketFromRow(
  value: unknown,
  tenantId: string,
): SelectorPassRateBucketRow {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error('Selector health query crossed its tenant boundary');
  }
  if (
    !isNonEmptyString(value.selector) ||
    !isNonEmptyString(value.source_ip) ||
    !isDate(value.bucket_date) ||
    !isNonNegativeInteger(value.first_seen) ||
    !isNonNegativeInteger(value.last_seen) ||
    value.last_seen < value.first_seen ||
    !isNonNegativeInteger(value.pass_messages) ||
    !isNonNegativeInteger(value.total_messages) ||
    value.pass_messages > value.total_messages
  ) {
    throw new Error('Selector health query returned an invalid row');
  }
  return Object.freeze({
    tenantId,
    selector: value.selector,
    sourceIp: value.source_ip,
    bucketDate: value.bucket_date,
    firstSeen: value.first_seen,
    lastSeen: value.last_seen,
    passMessages: value.pass_messages,
    totalMessages: value.total_messages,
  });
}

function trendRowFromRow(value: unknown, tenantId: string): ComplianceTrendRow {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error('Compliance trend query crossed its tenant boundary');
  }
  if (
    !isDate(value.bucket_date) ||
    (value.policy_evaluated_dkim !== 'pass' &&
      value.policy_evaluated_dkim !== 'fail') ||
    (value.policy_evaluated_spf !== 'pass' &&
      value.policy_evaluated_spf !== 'fail') ||
    !isPositiveInteger(value.message_count)
  ) {
    throw new Error('Compliance trend query returned an invalid row');
  }
  return Object.freeze({
    bucketDate: value.bucket_date,
    policyEvaluatedDkim: value.policy_evaluated_dkim,
    policyEvaluatedSpf: value.policy_evaluated_spf,
    messageCount: value.message_count,
    sampleInterval: 1,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}
