import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { FindingStatus, RunOutcome } from "../../shared/types";
import type {
  ComplianceEvidenceAssessment,
  ComplianceEvidenceFinding,
  ComplianceEvidenceSnapshot,
} from "./evidence";

export interface ComplianceEvidenceRepository {
  load(tenantId: string, chosenAt: Date): Promise<ComplianceEvidenceSnapshot>;
}

const snapshotSql = `
  WITH scoped_domains AS (
    SELECT tenant_id, domain
    FROM monitored_domain
    WHERE tenant_id = ? AND is_active = 1
  ), chosen_point AS (SELECT ? AS at)
  SELECT
    domain.tenant_id,
    domain.domain,
    run.id AS run_id,
    run.started_at,
    run.finished_at,
    run.score,
    run.grade,
    run.outcome,
    CASE WHEN attempt.outcome = 'failed' THEN attempt.finished_at ELSE NULL END AS latest_attempt_failed_at,
    finding.check_id,
    finding.status,
    finding.severity,
    finding.observed,
    finding.expected,
    finding.detail
  FROM scoped_domains AS domain
  CROSS JOIN chosen_point AS point
  LEFT JOIN assessment_run AS attempt
    ON attempt.id = (
      SELECT candidate.id
      FROM assessment_run AS candidate
      WHERE candidate.tenant_id = domain.tenant_id
        AND candidate.domain = domain.domain
        AND candidate.started_at <= point.at
        AND candidate.finished_at <= point.at
      ORDER BY candidate.started_at DESC, candidate.id DESC
      LIMIT 1
    )
    AND attempt.tenant_id = domain.tenant_id
  LEFT JOIN assessment_run AS run
    ON run.id = (
      SELECT candidate.id
      FROM assessment_run AS candidate
      WHERE candidate.tenant_id = domain.tenant_id
        AND candidate.domain = domain.domain
        AND candidate.started_at <= point.at
        AND candidate.finished_at <= point.at
        AND candidate.score IS NOT NULL
        AND (candidate.outcome IN ('complete', 'partial') OR candidate.outcome IS NULL)
      ORDER BY candidate.started_at DESC, candidate.id DESC
      LIMIT 1
    )
    AND run.tenant_id = domain.tenant_id
  LEFT JOIN assessment_finding AS finding
    ON finding.tenant_id = run.tenant_id
    AND finding.assessment_run_id = run.id
  ORDER BY domain.domain, finding.check_id
`;

export function createD1ComplianceEvidenceRepository(
  database: TenantDatabase,
): ComplianceEvidenceRepository {
  return {
    async load(tenantId, chosenAt) {
      if (!(chosenAt instanceof Date) || Number.isNaN(chosenAt.valueOf())) {
        throw new Error("Compliance evidence point is invalid.");
      }
      const result = await prepareTenantScoped(database, tenantId, snapshotSql, [
        chosenAt.toISOString(),
      ]).all();
      return snapshotFromRows(result.results, tenantId);
    },
  };
}

function snapshotFromRows(rows: readonly unknown[], tenantId: string): ComplianceEvidenceSnapshot {
  const domains = new Map<
    string,
    {
      policyDomain: string;
      assessment: MutableAssessment | null;
      latestAttemptFailedAt?: string;
    }
  >();
  for (const value of rows) {
    const row = requiredRow(value, tenantId);
    let domain = domains.get(row.domain);
    if (domain === undefined) {
      domain = {
        policyDomain: row.domain,
        assessment: row.run_id === null ? null : assessmentFromRow(row),
        ...(row.latest_attempt_failed_at === null
          ? {}
          : { latestAttemptFailedAt: row.latest_attempt_failed_at }),
      };
      domains.set(row.domain, domain);
    }
    if (row.run_id !== null && row.check_id !== null) {
      if (domain.assessment === null || domain.assessment.runId !== row.run_id) {
        throw new Error("Compliance evidence rows mixed assessment runs.");
      }
      domain.assessment.findings.push(findingFromRow(row));
    }
  }
  return {
    domains: [...domains.values()].map((domain) => ({
      ...domain,
      assessment:
        domain.assessment === null
          ? null
          : { ...domain.assessment, findings: [...domain.assessment.findings] },
    })),
  };
}

interface MutableAssessment extends Omit<ComplianceEvidenceAssessment, "findings"> {
  findings: ComplianceEvidenceFinding[];
}

interface SnapshotRow extends Record<string, unknown> {
  tenant_id: string;
  domain: string;
  run_id: number | null;
  started_at: string | null;
  finished_at: string | null;
  score: number | null;
  grade: string | null;
  outcome: RunOutcome | null;
  latest_attempt_failed_at: string | null;
  check_id: string | null;
  status: FindingStatus | null;
  severity: "critical" | "warn" | "info" | null;
  observed: string | null;
  expected: string | null;
  detail: string | null;
}

function requiredRow(value: unknown, tenantId: string): SnapshotRow {
  if (!isRecord(value) || value.tenant_id !== tenantId || typeof value.domain !== "string") {
    throw new Error("Compliance evidence query crossed its tenant boundary.");
  }
  if (
    !isNullablePositiveInteger(value.run_id) ||
    !isNullableString(value.started_at) ||
    !isNullableString(value.finished_at) ||
    !isNullableNumber(value.score) ||
    !isNullableString(value.grade) ||
    !isNullableRunOutcome(value.outcome) ||
    !isNullableString(value.latest_attempt_failed_at) ||
    !isNullableString(value.check_id) ||
    !isNullableFindingStatus(value.status) ||
    !isNullableSeverity(value.severity) ||
    !isNullableString(value.observed) ||
    !isNullableString(value.expected) ||
    !isNullableString(value.detail)
  ) {
    throw new Error("Compliance evidence query returned an invalid row.");
  }
  return value as SnapshotRow;
}

function assessmentFromRow(row: SnapshotRow): MutableAssessment {
  if (row.run_id === null || row.started_at === null || row.finished_at === null) {
    throw new Error("Compliance evidence assessment is incomplete.");
  }
  return {
    runId: row.run_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    score: row.score,
    grade: row.grade,
    outcome: row.outcome ?? "unknown",
    findings: [],
  };
}

function findingFromRow(row: SnapshotRow): ComplianceEvidenceFinding {
  if (row.check_id === null || row.status === null || row.severity === null) {
    throw new Error("Compliance evidence finding is incomplete.");
  }
  return {
    checkId: row.check_id,
    status: row.status,
    severity: row.severity,
    observed: row.observed,
    expected: row.expected,
    detail: row.detail,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isNullablePositiveInteger(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function isNullableRunOutcome(value: unknown): value is RunOutcome | null {
  return value === null || value === "complete" || value === "partial" || value === "failed";
}

function isNullableFindingStatus(value: unknown): value is FindingStatus | null {
  return (
    value === null ||
    value === "pass" ||
    value === "fail" ||
    value === "warn" ||
    value === "info" ||
    value === "skipped" ||
    value === "error"
  );
}

function isNullableSeverity(value: unknown): value is "critical" | "warn" | "info" | null {
  return value === null || value === "critical" || value === "warn" || value === "info";
}
