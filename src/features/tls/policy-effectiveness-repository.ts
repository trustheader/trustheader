import { assertTenantScopedSql, type TenantDatabase } from "../../data/tenant";
import {
  type BoundedRowsResult,
  MAX_TLS_QUERY_ROWS,
  saturatingAdd,
  saturatingSessionCount,
  sliceBoundedRows,
} from "./bounded-counts";
import {
  correlateTlsPolicyEffectiveness,
  type MtaStsMode,
  type ServedMtaStsPolicyVersion,
  type TlsPolicyEffectivenessRepository,
  type TlsPolicyFailureObservation,
  type TlsPolicyReportObservation,
} from "./policy-effectiveness";

// Fetch the newest 5,000 policy revisions so recent transitions and current
// enforcement windows keep their exact successor boundaries when history truncates.
const policyHistorySql = `
  SELECT tenant_id, policy_id, mode, mx_patterns, max_age, published_at
  FROM mta_sts_policy_version
  WHERE tenant_id = ?
    AND domain = ?
    AND published_at IS NOT NULL
    AND published_at NOT LIKE 'pending:%'
    AND published_at NOT LIKE 'removing:%'
  ORDER BY published_at DESC, id DESC
  LIMIT 5001
`;

const tlsEvidenceSql = `
  SELECT
    p.tenant_id,
    r.id AS report_id,
    p.id AS policy_row_id,
    COALESCE(NULLIF(TRIM(r.reporter_org), ''), r.reporter_email) AS reporter,
    r.period_start,
    r.period_end,
    p.policy_type,
    p.success_count AS successful_sessions,
    p.failure_count AS failed_sessions,
    f.result_type,
    f.failed_session_count AS detail_failed_sessions
  FROM tlsrpt_policy AS p
  INNER JOIN report AS r
    ON r.tenant_id = p.tenant_id AND r.id = p.report_id
  LEFT JOIN tlsrpt_failure AS f
    ON f.tenant_id = p.tenant_id AND f.tlsrpt_policy_id = p.id
  WHERE p.tenant_id = ?
    AND p.policy_domain = ?
    AND r.report_type = 'tlsrpt'
  ORDER BY r.period_start ASC, r.period_end ASC, r.id ASC, p.id ASC, f.result_type ASC
  LIMIT 5001
`;

export function createD1TlsPolicyEffectivenessRepository(
  database: TenantDatabase,
): TlsPolicyEffectivenessRepository {
  return {
    async get(tenantId, policyDomain) {
      const tenant = requiredValue(tenantId, "tenantId");
      const domain = requiredValue(policyDomain, "policyDomain").toLowerCase();
      const policyResult = await query(database, policyHistorySql, tenant, domain);
      const policies = policyResult.rows.map((row) => policyFromRow(row, tenant)).reverse();
      const evidenceResult = await query(database, tlsEvidenceSql, tenant, domain);
      const observations = observationsFromRows(evidenceResult.rows, tenant);
      return correlateTlsPolicyEffectiveness(domain, policies, observations, {
        truncated: policyResult.truncated || evidenceResult.truncated,
        policyHistoryTruncated: policyResult.truncated,
      });
    },
  };
}

async function query(
  database: TenantDatabase,
  sql: string,
  tenantId: string,
  policyDomain: string,
): Promise<BoundedRowsResult<unknown>> {
  assertTenantScopedSql(sql);
  const result = await database.prepare(sql).bind(tenantId, policyDomain).all();
  return sliceBoundedRows(result.results, MAX_TLS_QUERY_ROWS);
}

function policyFromRow(value: unknown, tenantId: string): ServedMtaStsPolicyVersion {
  const row = tenantRow(value, tenantId);
  return {
    policyId: requiredValue(row.policy_id, "policy_id"),
    mode: mode(row.mode),
    mxPatterns: stringArray(row.mx_patterns, "mx_patterns"),
    maxAge: nonnegativeInteger(row.max_age, "max_age"),
    publishedAt: timestamp(row.published_at, "published_at"),
  };
}

function observationsFromRows(
  values: readonly unknown[],
  tenantId: string,
): readonly TlsPolicyReportObservation[] {
  const observations = new Map<number, MutableObservation>();
  for (const value of values) {
    const row = tenantRow(value, tenantId);
    const policyRowId = positiveInteger(row.policy_row_id, "policy_row_id");
    const candidate: MutableObservation = {
      reportId: positiveInteger(row.report_id, "report_id"),
      policyRowId,
      reporter: requiredValue(row.reporter, "reporter"),
      periodStart: nonnegativeInteger(row.period_start, "period_start"),
      periodEnd: nonnegativeInteger(row.period_end, "period_end"),
      policyType: requiredValue(row.policy_type, "policy_type"),
      successfulSessions: readSessionCount(row.successful_sessions, "successful_sessions"),
      failedSessions: readSessionCount(row.failed_sessions, "failed_sessions"),
      failureDetails: [],
    };
    const existing = observations.get(policyRowId);
    if (existing !== undefined && !sameObservation(existing, candidate)) {
      throw new Error("TLS policy effectiveness returned inconsistent policy evidence");
    }
    const observation = existing ?? candidate;
    if (row.result_type !== null || row.detail_failed_sessions !== null) {
      observation.failureDetails.push(failureFromRow(row));
    }
    observations.set(policyRowId, observation);
  }
  for (const observation of observations.values()) {
    const detailed = observation.failureDetails.reduce(
      (total, failure) => saturatingAdd(total, failure.failedSessions).value,
      0,
    );
    if (detailed > observation.failedSessions) {
      throw new Error("TLS policy failure detail exceeds its reported failure summary");
    }
  }
  return [...observations.values()];
}

interface MutableObservation {
  readonly reportId: number;
  readonly policyRowId: number;
  readonly reporter: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly policyType: string;
  readonly successfulSessions: number;
  readonly failedSessions: number;
  readonly failureDetails: TlsPolicyFailureObservation[];
}

function sameObservation(left: MutableObservation, right: MutableObservation): boolean {
  return (
    left.reportId === right.reportId &&
    left.policyRowId === right.policyRowId &&
    left.reporter === right.reporter &&
    left.periodStart === right.periodStart &&
    left.periodEnd === right.periodEnd &&
    left.policyType === right.policyType &&
    left.successfulSessions === right.successfulSessions &&
    left.failedSessions === right.failedSessions
  );
}

function failureFromRow(row: Record<string, unknown>): TlsPolicyFailureObservation {
  return {
    resultType: requiredValue(row.result_type, "result_type"),
    failedSessions: readSessionCount(row.detail_failed_sessions, "detail_failed_sessions"),
  };
}

function readSessionCount(value: unknown, field: string): number {
  return saturatingSessionCount(
    value,
    field,
    (name) => `TLS policy effectiveness ${name} is invalid`,
  ).value;
}

function tenantRow(value: unknown, tenantId: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("TLS policy effectiveness returned an invalid row");
  }
  const row = value as Record<string, unknown>;
  if (row.tenant_id !== tenantId) {
    throw new Error("TLS policy effectiveness query crossed its tenant boundary");
  }
  return row;
}

function requiredValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`TLS policy effectiveness ${field} is required`);
  }
  return value.trim();
}

function mode(value: unknown): MtaStsMode {
  if (value !== "none" && value !== "testing" && value !== "enforce") {
    throw new Error("TLS policy effectiveness mode is invalid");
  }
  return value;
}

function stringArray(value: unknown, field: string): readonly string[] {
  if (typeof value !== "string") throw new Error(`TLS policy effectiveness ${field} is invalid`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`TLS policy effectiveness ${field} is invalid`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item !== "")) {
    throw new Error(`TLS policy effectiveness ${field} is invalid`);
  }
  return parsed;
}

function timestamp(value: unknown, field: string): string {
  const result = requiredValue(value, field);
  const parsed = Date.parse(result);
  if (!Number.isFinite(parsed)) {
    throw new Error(`TLS policy effectiveness ${field} is invalid`);
  }
  return new Date(parsed).toISOString();
}

function positiveInteger(value: unknown, field: string): number {
  const result = nonnegativeInteger(value, field);
  if (result === 0) throw new Error(`TLS policy effectiveness ${field} is invalid`);
  return result;
}

function nonnegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`TLS policy effectiveness ${field} is invalid`);
  }
  return value;
}
