import { assertTenantScopedSql, type TenantDatabase } from "../../data/tenant";
import type { ReportInclusionOrigin } from "../../shared/types";

export type ReporterCoverageStatus = "receiving" | "stopped-reporting" | "cadence-unavailable";

export interface ReporterCoverageRow {
  readonly reporterName: string;
  readonly reportType: "dmarc-aggregate" | "tlsrpt";
  readonly firstReceivedAt: string;
  readonly lastReceivedAt: string;
  readonly receivedReportCount: number;
  readonly zeroVolumeReportCount: number;
  readonly cadenceHours: number | null;
  readonly timeSinceLastReceiptHours: number;
  readonly stoppedAfterHours: number | null;
  readonly status: ReporterCoverageStatus;
  /** Operator inclusion is a review decision, never an authenticity verdict. */
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface ReporterCoverageRepository {
  listReporterCoverage(
    tenantId: string,
    policyDomain: string,
    observedAt: Date,
  ): Promise<readonly ReporterCoverageRow[]>;
}

interface CoverageDatabaseRow {
  readonly tenant_id: string;
  readonly reporter_org: string | null;
  readonly reporter_domain: string | null;
  readonly report_type: "dmarc-aggregate" | "tlsrpt";
  readonly first_received_at: string;
  readonly last_received_at: string;
  readonly received_report_count: number;
  readonly zero_volume_report_count: number;
  readonly cadence_hours: number | null;
  readonly inclusion_origin?: ReportInclusionOrigin;
}

const coverageSql = `
  WITH classified_receipts AS (
    SELECT
      report.tenant_id,
      report.id,
      report.reporter_email,
      NULLIF(trim(report.reporter_org), '') AS reporter_org,
      CASE
        WHEN instr(report.reporter_email, '@') > 1
        THEN lower(substr(report.reporter_email, instr(report.reporter_email, '@') + 1))
        ELSE NULL
      END AS reporter_domain,
      report.report_type,
      report.received_at,
      report.record_count,
      CASE
        WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
        WHEN latest_override.decision = 'include' THEN 'operator-included'
        ELSE 'authentically-included'
      END AS inclusion_origin
    FROM report
    LEFT JOIN report_authenticity_override AS latest_override
      ON latest_override.tenant_id = report.tenant_id
     AND latest_override.report_id = report.id
     AND latest_override.commit_order = (
       SELECT MAX(history.commit_order)
       FROM report_authenticity_override AS history
       WHERE history.tenant_id = report.tenant_id
         AND history.report_id = report.id
     )
    WHERE report.tenant_id = ?
      AND report.policy_domain = ?
      AND report.report_type IN ('dmarc-aggregate', 'tlsrpt')
      AND (report.authenticity_effective_disposition IS NULL
        OR report.authenticity_effective_disposition = 'include')
  ), report_receipts AS (
    SELECT
      *,
      LAG(received_at) OVER (
        PARTITION BY tenant_id, reporter_email, report_type, inclusion_origin
        ORDER BY received_at ASC, id ASC
      ) AS previous_received_at
    FROM classified_receipts
  ), cadence_intervals AS (
    SELECT
      *,
      CASE
        WHEN previous_received_at IS NULL THEN NULL
        ELSE (julianday(received_at) - julianday(previous_received_at)) * 24
      END AS interval_hours
    FROM report_receipts
  )
  SELECT
    tenant_id,
    MAX(reporter_org) AS reporter_org,
    MAX(reporter_domain) AS reporter_domain,
    report_type,
    inclusion_origin,
    MIN(received_at) AS first_received_at,
    MAX(received_at) AS last_received_at,
    COUNT(*) AS received_report_count,
    SUM(CASE WHEN record_count = 0 THEN 1 ELSE 0 END) AS zero_volume_report_count,
    AVG(interval_hours) AS cadence_hours
  FROM cadence_intervals
  GROUP BY tenant_id, reporter_email, report_type, inclusion_origin
  ORDER BY last_received_at DESC, report_type ASC, reporter_org ASC, reporter_domain ASC, inclusion_origin
`;

/**
 * A reporter with two or more receipts is overdue after three observed
 * intervals, with a 72-hour floor. The floor avoids marking a daily reporter
 * as stopped after a short delivery delay while still deriving every longer
 * deadline from the reporter's own receipt history.
 */
export const STOPPED_REPORTING_MIN_HOURS = 72;
export const STOPPED_REPORTING_CADENCE_MULTIPLIER = 3;

export function createD1ReporterCoverageRepository(
  database: TenantDatabase,
): ReporterCoverageRepository {
  return {
    async listReporterCoverage(tenantId, policyDomain, observedAt) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      if (!(observedAt instanceof Date) || Number.isNaN(observedAt.valueOf())) {
        throw new Error("observedAt must be a valid date");
      }
      assertTenantScopedSql(coverageSql);
      const result = await database.prepare(coverageSql).bind(tenant, domain).all();
      return result.results.map((row) => reporterCoverageFromRow(row, tenant, observedAt));
    },
  };
}

export function reporterCoverageFromRow(
  value: unknown,
  tenantId: string,
  observedAt: Date,
): ReporterCoverageRow {
  if (!isCoverageRow(value) || value.tenant_id !== tenantId) {
    throw new Error("Reporter coverage query crossed its tenant boundary");
  }
  const firstReceivedAt = requiredTimestamp(value.first_received_at, "first_received_at");
  const lastReceivedAt = requiredTimestamp(value.last_received_at, "last_received_at");
  const cadenceHours = nullableNonNegativeNumber(value.cadence_hours, "cadence_hours");
  const receivedReportCount = requiredPositiveInteger(
    value.received_report_count,
    "received_report_count",
  );
  const zeroVolumeReportCount = requiredNonNegativeInteger(
    value.zero_volume_report_count,
    "zero_volume_report_count",
  );
  if (zeroVolumeReportCount > receivedReportCount) {
    throw new Error("Reporter coverage has more zero-volume reports than receipts");
  }

  const timeSinceLastReceiptHours = Math.max(
    0,
    (observedAt.valueOf() - Date.parse(lastReceivedAt)) / (60 * 60 * 1000),
  );
  const stoppedAfterHours =
    cadenceHours === null
      ? null
      : Math.max(STOPPED_REPORTING_MIN_HOURS, cadenceHours * STOPPED_REPORTING_CADENCE_MULTIPLIER);
  const status: ReporterCoverageStatus =
    stoppedAfterHours === null
      ? "cadence-unavailable"
      : timeSinceLastReceiptHours > stoppedAfterHours
        ? "stopped-reporting"
        : "receiving";

  return {
    reporterName: reporterName(value.reporter_org, value.reporter_domain),
    reportType: value.report_type,
    firstReceivedAt,
    lastReceivedAt,
    receivedReportCount,
    zeroVolumeReportCount,
    cadenceHours,
    timeSinceLastReceiptHours,
    stoppedAfterHours,
    status,
    inclusionOrigin: inclusionOrigin(value.inclusion_origin),
  };
}

function inclusionOrigin(value: unknown): ReportInclusionOrigin {
  if (value === undefined) return "unassessed";
  if (
    value === "authentically-included" ||
    value === "operator-included" ||
    value === "unassessed"
  ) {
    return value;
  }
  throw new Error("Reporter coverage inclusion_origin is invalid");
}

function reporterName(reporterOrg: string | null, reporterDomain: string | null): string {
  if (typeof reporterOrg === "string" && reporterOrg.trim() !== "") return reporterOrg;
  if (typeof reporterDomain === "string" && reporterDomain.trim() !== "") return reporterDomain;
  return "Unnamed reporter";
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("tenantId is required");
  return tenantId;
}

function requiredPolicyDomain(value: string): string {
  const policyDomain = value.trim().toLowerCase();
  if (policyDomain === "") throw new Error("policyDomain is required");
  return policyDomain;
}

function isCoverageRow(value: unknown): value is CoverageDatabaseRow {
  return value !== null && typeof value === "object";
}

function requiredTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || new Date(value).toISOString() !== value) {
    throw new Error(`Reporter coverage ${field} is invalid`);
  }
  return value;
}

function requiredPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Reporter coverage ${field} is invalid`);
  }
  return value;
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Reporter coverage ${field} is invalid`);
  }
  return value;
}

function nullableNonNegativeNumber(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Reporter coverage ${field} is invalid`);
  }
  return value;
}
