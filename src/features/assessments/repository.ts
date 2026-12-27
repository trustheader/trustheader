import type { ComplianceTrendRow } from "../../analytics/compliance-trend";
import type {
  ApiAssessmentRepository,
  ApiAssessmentRun,
  ApiAssessmentRunSummary,
  AssessmentListQuery,
} from "../../api/repository";
import { boundedMessageCount, messageTotalSql } from "../../data/message-counts";
import { assertTenantScopedSql, type TenantDatabase } from "../../data/tenant";
import type { ReportInclusionOrigin } from "../../shared/types";
import type { SelectorDiscoveryClaim, SelectorSnapshotInput } from "./selector-health";

export interface SelectorPassRateBucketRow {
  readonly tenantId: string;
  readonly selector: string;
  readonly sourceIp: string;
  readonly bucketDate: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly passMessages: number;
  readonly totalMessages: number;
  readonly passMessageWeight?: number;
  readonly totalMessageWeight?: number;
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface OriginAwareComplianceTrendRow extends ComplianceTrendRow {
  readonly inclusionOrigin?: ReportInclusionOrigin;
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
  findAssessmentRun(tenantId: string, runId: number): Promise<ApiAssessmentRun | null>;
  listSelectorPassRateBuckets(
    tenantId: string,
    query: AssessmentFeatureRangeQuery,
  ): Promise<readonly SelectorPassRateBucketRow[]>;
  readonly listSelectorSnapshotHistory?: (
    tenantId: string,
    policyDomain: string,
  ) => Promise<readonly SelectorSnapshotInput[]>;
  readonly listSelectorDiscoveryClaims?: (
    tenantId: string,
    policyDomain: string,
  ) => Promise<readonly SelectorDiscoveryClaim[]>;
  listComplianceTrendRows(
    tenantId: string,
    query: AssessmentFeatureRangeQuery,
  ): Promise<readonly OriginAwareComplianceTrendRow[]>;
}

const selectorPassRateSql = `
  WITH auth AS (
    SELECT
      auth.tenant_id,
      auth.dmarc_row_id,
      lower(trim(auth.selector)) AS selector,
      row.source_ip,
      report.id AS report_id,
      report.period_start,
      report.period_end,
      report.authenticity_effective_disposition,
      row.count,
      MAX(CASE WHEN lower(auth.result) = 'pass' THEN 1 ELSE 0 END) AS passed
    -- Keep the domain-scoped reports outside the detail/auth loops: starting
    -- with auth otherwise inspects every DKIM result for the tenant.
    FROM report
    CROSS JOIN dmarc_row AS row
    CROSS JOIN dmarc_auth_dkim AS auth
    WHERE report.tenant_id = ?
      AND row.tenant_id = report.tenant_id
      AND row.report_id = report.id
      AND auth.tenant_id = row.tenant_id
      AND auth.dmarc_row_id = row.id
      AND auth.selector IS NOT NULL
      AND trim(auth.selector) <> ''
      AND lower(auth.result) IN ('pass', 'fail')
      AND report.policy_domain = ?
      AND report.period_end >= ?
      AND report.period_start <= ?
      AND (
        report.authenticity_effective_disposition IS NULL
        OR report.authenticity_effective_disposition = 'include'
      )
    GROUP BY
      auth.tenant_id, auth.dmarc_row_id, lower(trim(auth.selector)),
      row.source_ip, report.id, report.period_start, report.period_end,
      report.authenticity_effective_disposition, row.count
  )
  SELECT
    auth.tenant_id,
    auth.selector,
    auth.source_ip,
    date(auth.period_end, 'unixepoch') AS bucket_date,
    CASE
      WHEN auth.authenticity_effective_disposition IS NULL THEN 'unassessed'
      WHEN latest_override.decision = 'include' THEN 'operator-included'
      ELSE 'authentically-included'
    END AS inclusion_origin,
    MIN(auth.period_start) AS first_seen,
    MAX(auth.period_end) AS last_seen,
    TOTAL(CASE WHEN auth.passed = 1 THEN auth.count ELSE 0 END) AS pass_messages,
    TOTAL(auth.count) AS total_messages
  FROM auth
  LEFT JOIN report_authenticity_override AS latest_override
    ON latest_override.tenant_id = auth.tenant_id
   AND latest_override.report_id = auth.report_id
   AND latest_override.commit_order = (
     SELECT MAX(history.commit_order)
     FROM report_authenticity_override AS history
     WHERE history.tenant_id = auth.tenant_id
       AND history.report_id = auth.report_id
   )
  GROUP BY
    auth.tenant_id, auth.selector, auth.source_ip, bucket_date, inclusion_origin
  ORDER BY selector, bucket_date, auth.source_ip, inclusion_origin
`;

const complianceTrendSql = `
  WITH evaluated AS (
    SELECT
      row.tenant_id,
      report.period_end,
      row.count,
      CASE
        WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
        WHEN latest_override.decision = 'include' THEN 'operator-included'
        ELSE 'authentically-included'
      END AS inclusion_origin,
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
    LEFT JOIN report_authenticity_override AS latest_override
      ON latest_override.tenant_id = report.tenant_id
     AND latest_override.report_id = report.id
     AND latest_override.commit_order = (
       SELECT MAX(history.commit_order)
       FROM report_authenticity_override AS history
       WHERE history.tenant_id = report.tenant_id
         AND history.report_id = report.id
     )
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
    evaluated.inclusion_origin,
    ${messageTotalSql("evaluated.count")} AS message_count
  FROM evaluated
  WHERE evaluated.aligned_outcome IS NOT NULL
  GROUP BY
    evaluated.tenant_id, bucket_date, evaluated.aligned_outcome, evaluated.inclusion_origin
  ORDER BY bucket_date, evaluated.aligned_outcome, evaluated.inclusion_origin
`;

const selectorSnapshotHistorySql = `
  WITH selected_snapshots AS (
    SELECT DISTINCT history.tenant_id, history.domain, history.snapshot_id, history.observed_at
    FROM dkim_selector_snapshot_history AS history
    WHERE history.tenant_id = ?
      AND history.domain = ?
  )
  SELECT
    snapshot.tenant_id,
    snapshot.snapshot_id,
    snapshot.observed_at,
    record.selector_key,
    record.state,
    record.answer_index,
    record.value
  FROM selected_snapshots AS snapshot
  CROSS JOIN domain_dns_snapshot_record AS record
  WHERE record.tenant_id = snapshot.tenant_id
    AND record.snapshot_id = snapshot.snapshot_id
    AND record.record_kind = 'dkim'
    AND record.record_type = 'TXT'
    AND trim(record.selector_key) <> ''
    AND EXISTS (
      SELECT 1 FROM dkim_selector_snapshot_history AS retained
      WHERE retained.tenant_id = snapshot.tenant_id
        AND retained.domain = snapshot.domain
        AND retained.selector_key = lower(record.selector_key)
        AND retained.snapshot_id = snapshot.snapshot_id
    )
  ORDER BY lower(record.selector_key), snapshot.observed_at, snapshot.snapshot_id, record.answer_index
`;

const selectorDiscoveryClaimsSql = `
  SELECT tenant_id, selector, discovered_by
  FROM dkim_selector_provenance
  WHERE tenant_id = ? AND policy_domain = ?
  ORDER BY lower(selector)
`;

export async function listSelectorSnapshotHistory(
  database: TenantDatabase,
  tenantId: string,
  policyDomain: string,
) {
  const scopedTenantId = requiredTenantId(tenantId);
  const domain = requiredPolicyDomain(policyDomain);
  const result = await prepareTenantQuery(
    database,
    scopedTenantId,
    selectorSnapshotHistorySql,
    domain,
  ).all();
  return snapshotHistoryFromRows(result.results, scopedTenantId);
}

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
      return Object.freeze(result.results.map((row) => selectorBucketFromRow(row, scopedTenantId)));
    },
    async listSelectorSnapshotHistory(tenantId, policyDomain) {
      return listSelectorSnapshotHistory(database, tenantId, policyDomain);
    },
    async listSelectorDiscoveryClaims(tenantId, policyDomain) {
      const scopedTenantId = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        selectorDiscoveryClaimsSql,
        domain,
      ).all();
      return Object.freeze(result.results.map((row) => discoveryClaimFromRow(row, scopedTenantId)));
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
      return Object.freeze(result.results.map((row) => trendRowFromRow(row, scopedTenantId)));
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
  if (normalized === "") {
    throw new Error("tenantId is required for every assessment feature query");
  }
  return normalized;
}

function validRangeQuery(query: AssessmentFeatureRangeQuery): AssessmentFeatureRangeQuery {
  const policyDomain = query.policyDomain.trim().toLowerCase();
  if (
    policyDomain === "" ||
    !Number.isSafeInteger(query.startEpoch) ||
    !Number.isSafeInteger(query.endEpoch) ||
    query.startEpoch < 0 ||
    query.endEpoch < query.startEpoch
  ) {
    throw new Error("Assessment feature range query is invalid");
  }
  return { ...query, policyDomain };
}

function requiredPolicyDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (normalized === "") throw new Error("policyDomain is required");
  return normalized;
}

function snapshotHistoryFromRows(
  rows: readonly unknown[],
  tenantId: string,
): readonly SelectorSnapshotInput[] {
  const snapshots = new Map<
    string,
    {
      selector: string;
      observedAt: string;
      state: "present" | "absent" | "unresolved";
      answers: string[];
      answerIndexes: number[];
    }
  >();
  for (const value of rows) {
    const row = tenantRecord(value, tenantId, "Selector snapshot");
    const snapshotId = nonEmptyString(row, "snapshot_id");
    const selector = nonEmptyString(row, "selector_key").trim().toLowerCase();
    const observedAt = nonEmptyString(row, "observed_at");
    if (Number.isNaN(Date.parse(observedAt))) {
      throw new Error("Selector snapshot timestamp is invalid");
    }
    const state = stringState(row, "state");
    const answerIndex = nonNegativeIntegerField(row, "answer_index");
    const key = `${selector}\u0000${observedAt}\u0000${snapshotId}`;
    const current = snapshots.get(key) ?? {
      selector,
      observedAt,
      state,
      answers: [],
      answerIndexes: [],
    };
    if (current.state !== state) {
      throw new Error("Selector snapshot contains incompatible states");
    }
    if (current.answerIndexes.includes(answerIndex)) {
      throw new Error("Selector snapshot contains duplicate answer indexes");
    }
    current.answerIndexes.push(answerIndex);
    if (state === "present") {
      current.answers.push(nonEmptyString(row, "value"));
    } else if (nullableStringField(row, "value") !== null) {
      throw new Error("Non-present selector snapshot contains an answer");
    }
    snapshots.set(key, current);
  }
  return Object.freeze(
    [...snapshots.values()]
      .sort(
        (left, right) =>
          left.selector.localeCompare(right.selector) ||
          left.observedAt.localeCompare(right.observedAt),
      )
      .map((snapshot) =>
        Object.freeze({
          selector: snapshot.selector,
          observedAt: snapshot.observedAt,
          state: snapshot.state,
          answers: Object.freeze(snapshot.answers),
        }),
      ),
  );
}

function discoveryClaimFromRow(value: unknown, tenantId: string): SelectorDiscoveryClaim {
  const row = tenantRecord(value, tenantId, "Selector provenance");
  const discoveredBy = nonEmptyString(row, "discovered_by");
  if (
    discoveredBy !== "catalogue" &&
    discoveredBy !== "operator" &&
    discoveredBy !== "observed-in-report"
  ) {
    throw new Error("Selector discovery provenance is invalid");
  }
  return Object.freeze({
    selector: nonEmptyString(row, "selector").trim().toLowerCase(),
    discoveredBy,
  });
}

function selectorBucketFromRow(value: unknown, tenantId: string): SelectorPassRateBucketRow {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("Selector health query crossed its tenant boundary");
  }
  if (
    !isNonEmptyString(value.selector) ||
    !isNonEmptyString(value.source_ip) ||
    !isDate(value.bucket_date) ||
    !isNonNegativeInteger(value.first_seen) ||
    !isNonNegativeInteger(value.last_seen) ||
    value.last_seen < value.first_seen ||
    !isNonNegativeMessageWeight(value.pass_messages) ||
    !isNonNegativeMessageWeight(value.total_messages) ||
    value.pass_messages > value.total_messages
  ) {
    throw new Error("Selector health query returned an invalid row");
  }
  const passWeight = value.pass_messages;
  const totalWeight = value.total_messages;
  const totalMessages = boundedMessageCount(totalWeight);
  const passMessages =
    totalWeight <= Number.MAX_SAFE_INTEGER
      ? boundedMessageCount(passWeight)
      : Math.min(
          totalMessages,
          boundedMessageCount(Math.round((passWeight / totalWeight) * totalMessages)),
        );
  const row: SelectorPassRateBucketRow = {
    tenantId,
    selector: value.selector,
    sourceIp: value.source_ip,
    bucketDate: value.bucket_date,
    firstSeen: value.first_seen,
    lastSeen: value.last_seen,
    passMessages,
    totalMessages,
    ...(totalWeight > Number.MAX_SAFE_INTEGER
      ? { passMessageWeight: passWeight, totalMessageWeight: totalWeight }
      : {}),
    inclusionOrigin: inclusionOrigin(value.inclusion_origin, "Selector health"),
  };
  return Object.freeze(row);
}

function trendRowFromRow(value: unknown, tenantId: string): OriginAwareComplianceTrendRow {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("Compliance trend query crossed its tenant boundary");
  }
  if (
    !isDate(value.bucket_date) ||
    (value.policy_evaluated_dkim !== "pass" && value.policy_evaluated_dkim !== "fail") ||
    (value.policy_evaluated_spf !== "pass" && value.policy_evaluated_spf !== "fail") ||
    !isPositiveInteger(value.message_count)
  ) {
    throw new Error("Compliance trend query returned an invalid row");
  }
  return Object.freeze({
    bucketDate: value.bucket_date,
    policyEvaluatedDkim: value.policy_evaluated_dkim,
    policyEvaluatedSpf: value.policy_evaluated_spf,
    messageCount: value.message_count,
    sampleInterval: 1,
    inclusionOrigin: inclusionOrigin(value.inclusion_origin, "Compliance trend"),
  });
}

function inclusionOrigin(value: unknown, context: string): ReportInclusionOrigin {
  if (
    value === "authentically-included" ||
    value === "operator-included" ||
    value === "unassessed"
  ) {
    return value;
  }
  throw new Error(`${context} inclusion_origin is invalid`);
}

function tenantRecord(value: unknown, tenantId: string, context: string): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error(`${context} query crossed its tenant boundary`);
  }
  return value;
}

function nonEmptyString(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (!isNonEmptyString(value)) throw new Error(`${field} is invalid`);
  return value;
}

function nullableStringField(row: Record<string, unknown>, field: string): string | null {
  const value = row[field];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`${field} is invalid`);
  return value;
}

function nonNegativeIntegerField(row: Record<string, unknown>, field: string): number {
  const value = row[field];
  if (!isNonNegativeInteger(value)) throw new Error(`${field} is invalid`);
  return value;
}

function stringState(
  row: Record<string, unknown>,
  field: string,
): "present" | "absent" | "unresolved" {
  const value = nonEmptyString(row, field);
  if (value !== "present" && value !== "absent" && value !== "unresolved") {
    throw new Error(`${field} is invalid`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeMessageWeight(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return false;
  }
  return value > Number.MAX_SAFE_INTEGER || Number.isSafeInteger(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}
