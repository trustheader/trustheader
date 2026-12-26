import { messageCountSql } from "../data/message-counts";
import { assertTenantScopedSql, prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import {
  createD1ReporterCoverageRepository,
  type ReporterCoverageRepository,
  type ReporterCoverageRow,
} from "../features/reporter-coverage/repository";
import type { FindingStatus, ReportType, RunOutcome } from "../shared/types";
import { createDeadLetterStore } from "../storage/triage";

export interface ReportListQuery {
  readonly policyDomain: string;
  readonly limit: number;
  readonly reportType?: ReportType;
  readonly liveInboundOnly?: boolean;
  readonly cursor?: {
    readonly receivedAt: string;
    readonly id: number;
  };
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

interface DmarcReportRow {
  readonly rowId: number;
  readonly sourceIp: string;
  readonly count: number;
  readonly disposition: string | null;
  readonly dkimEvaluated: string | null;
  readonly spfEvaluated: string | null;
  readonly headerFrom: string | null;
}

interface DmarcReportRowReader {
  listDmarcRows?(
    tenantId: string,
    reportId: number,
    limit: number,
    offset: number,
  ): Promise<readonly DmarcReportRow[]>;
  hasDmarcRows?(tenantId: string, reportId: number): Promise<boolean>;
}

export interface TenantReportStore extends DmarcReportRowReader {
  readonly deadLetters?: ReturnType<typeof createDeadLetterStore>;
  listReports(tenantId: string, query: ReportListQuery): Promise<readonly ApiReportSummary[]>;
  findReport(tenantId: string, reportId: number): Promise<ApiReportSummary | null>;
  listReporterCoverage?: ReporterCoverageRepository["listReporterCoverage"];
}

export interface ApiReportRepository extends DmarcReportRowReader {
  readonly deadLetters?: ReturnType<typeof createDeadLetterStore>;
  listReports(tenantId: string, query: ReportListQuery): Promise<readonly ApiReportSummary[]>;
  findReport(tenantId: string, reportId: number): Promise<ApiReportSummary | null>;
  listReporterCoverage?(
    tenantId: string,
    policyDomain: string,
    observedAt: Date,
  ): Promise<readonly ReporterCoverageRow[]>;
}

export interface AssessmentListQuery {
  readonly policyDomain: string;
  readonly limit: number;
  readonly cursor?: {
    readonly startedAt: string;
    readonly id: number;
  };
}

export interface ApiAssessmentRunSummary {
  readonly id: number;
  readonly policyDomain: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly score: number | null;
  readonly grade: string | null;
  readonly outcome: RunOutcome | "unknown";
  readonly errorCode: string | null;
}

export interface ApiAssessmentFinding {
  readonly checkId: string;
  readonly status: FindingStatus;
  readonly severity: "critical" | "warn" | "info";
  readonly observed: string | null;
  readonly expected: string | null;
  readonly detail: string | null;
}

export interface ApiAssessmentRun extends ApiAssessmentRunSummary {
  readonly findings: readonly ApiAssessmentFinding[];
}

export interface TenantAssessmentStore {
  listAssessmentRuns(
    tenantId: string,
    query: AssessmentListQuery,
  ): Promise<readonly ApiAssessmentRunSummary[]>;
  findAssessmentRun(tenantId: string, runId: number): Promise<ApiAssessmentRun | null>;
}

export type ApiAssessmentRepository = TenantAssessmentStore;

function listReportsSql(options: {
  readonly hasCursor: boolean;
  readonly hasReportType: boolean;
  readonly liveInboundOnly: boolean;
}): string {
  return `
  SELECT
    id, tenant_id, report_type, policy_domain, period_start, period_end,
    received_at, record_count
  FROM report
  WHERE tenant_id = ? AND policy_domain = ?
  ${options.hasReportType ? "AND report_type = ?" : ""}
  ${
    options.liveInboundOnly
      ? `AND (authenticity_provenance_source IS NULL OR authenticity_provenance_source <> 'operator-upload')
  AND (authenticity_effective_disposition IS NULL OR authenticity_effective_disposition = 'include')`
      : ""
  }
  ${
    options.hasCursor
      ? `AND (
    received_at < ? OR (received_at = ? AND id < ?)
  )`
      : ""
  }
  ORDER BY received_at DESC, id DESC
  LIMIT ?
`;
}

const findReportSql = `
  SELECT
    id, tenant_id, report_type, policy_domain, period_start, period_end,
    received_at, record_count
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

function listAssessmentRunsSql(hasCursor: boolean): string {
  return `
  SELECT
    id, tenant_id, domain, started_at, finished_at, score, grade,
    outcome, error_code
  FROM assessment_run
  WHERE tenant_id = ? AND domain = ?
  ${
    hasCursor
      ? `AND (
    started_at < ? OR (started_at = ? AND id < ?)
  )`
      : ""
  }
  ORDER BY started_at DESC, id DESC
  LIMIT ?
`;
}

const findAssessmentRunSql = `
  SELECT
    id, tenant_id, domain, started_at, finished_at, score, grade,
    outcome, error_code
  FROM assessment_run
  WHERE tenant_id = ? AND id = ?
`;

const assessmentFindingsSql = `
  SELECT
    tenant_id, assessment_run_id, check_id, status, severity,
    observed, expected, detail
  FROM assessment_finding
  WHERE tenant_id = ? AND assessment_run_id = ?
  ORDER BY check_id
`;

/** Read a bounded page of parsed DMARC records; the caller authorises the parent report. */
export async function readDmarcReportRows(
  database: TenantDatabase,
  tenantId: string,
  reportId: number,
  limit: number,
  offset: number,
): Promise<readonly DmarcReportRow[]> {
  if (
    !isPositiveInteger(reportId) ||
    !isPositiveInteger(limit) ||
    limit > 101 ||
    !isNonNegativeInteger(offset)
  ) {
    throw new Error("Report records query is invalid");
  }
  const { results } = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT tenant_id, id, source_ip, ${messageCountSql("count")} AS count,
            disposition, dkim_evaluated, spf_evaluated, header_from
     FROM dmarc_row
     WHERE tenant_id = ? AND report_id = ?
     ORDER BY dmarc_row.count DESC, dmarc_row.id ASC
     LIMIT ? OFFSET ?`,
    [reportId, limit, offset],
  ).all();
  return results.map((row) => {
    if (!isRecord(row) || row.tenant_id !== tenantId) {
      throw new Error("Report records query crossed its tenant boundary");
    }
    if (
      !isPositiveInteger(row.id) ||
      typeof row.source_ip !== "string" ||
      !isNonNegativeInteger(row.count) ||
      !isNullableString(row.disposition) ||
      !isNullableString(row.dkim_evaluated) ||
      !isNullableString(row.spf_evaluated) ||
      !isNullableString(row.header_from)
    ) {
      throw new Error("Report records query returned an invalid row");
    }
    return {
      rowId: row.id,
      sourceIp: row.source_ip,
      count: row.count,
      disposition: row.disposition,
      dkimEvaluated: row.dkim_evaluated,
      spfEvaluated: row.spf_evaluated,
      headerFrom: row.header_from,
    };
  });
}

async function hasDmarcReportRows(
  database: TenantDatabase,
  tenantId: string,
  reportId: number,
): Promise<boolean> {
  if (!isPositiveInteger(reportId)) {
    throw new Error("Report records query is invalid");
  }
  const row = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT tenant_id
     FROM dmarc_row
     WHERE tenant_id = ? AND report_id = ?
     LIMIT 1`,
    [reportId],
  ).first();
  if (row === null) return false;
  if (!isRecord(row) || row.tenant_id !== tenantId) {
    throw new Error("Report records query crossed its tenant boundary");
  }
  return true;
}

export function createD1TenantReportStore(database: TenantDatabase): TenantReportStore {
  const reporterCoverage = createD1ReporterCoverageRepository(database);
  return {
    deadLetters: createDeadLetterStore(database),
    async listReports(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      const cursor = query.cursor;
      const reportType = query.reportType;
      const liveInboundOnly = query.liveInboundOnly === true;
      const sql = listReportsSql({
        hasCursor: cursor !== undefined,
        hasReportType: reportType !== undefined,
        liveInboundOnly,
      });
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        sql,
        query.policyDomain,
        ...(reportType === undefined ? [] : [reportType]),
        ...(cursor === undefined ? [] : [cursor.receivedAt, cursor.receivedAt, cursor.id]),
        query.limit,
      ).all();
      return result.results.map((row) => reportSummaryFromRow(row, scopedTenantId));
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
    listDmarcRows: (tenantId, reportId, limit, offset) =>
      readDmarcReportRows(database, requiredTenantId(tenantId), reportId, limit, offset),
    hasDmarcRows: (tenantId, reportId) =>
      hasDmarcReportRows(database, requiredTenantId(tenantId), reportId),
    listReporterCoverage: reporterCoverage.listReporterCoverage,
  };
}

export function createApiReportRepository(store: TenantReportStore): ApiReportRepository {
  const listReporterCoverage = store.listReporterCoverage;
  return {
    ...(store.deadLetters === undefined ? {} : { deadLetters: store.deadLetters }),
    async listReports(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (
        query.policyDomain.trim().length === 0 ||
        !Number.isSafeInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 101 ||
        (query.reportType !== undefined && !isReportType(query.reportType)) ||
        (query.liveInboundOnly !== undefined && typeof query.liveInboundOnly !== "boolean") ||
        !validCursor(query.cursor)
      ) {
        throw new Error("Report list query is invalid");
      }
      return store.listReports(scopedTenantId, query);
    },
    async findReport(tenantId, reportId) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (!Number.isSafeInteger(reportId) || reportId < 1) {
        throw new Error("Report id is invalid");
      }
      return store.findReport(scopedTenantId, reportId);
    },
    ...(store.listDmarcRows === undefined ? {} : { listDmarcRows: store.listDmarcRows }),
    ...(store.hasDmarcRows === undefined ? {} : { hasDmarcRows: store.hasDmarcRows }),
    ...(listReporterCoverage === undefined
      ? {}
      : {
          async listReporterCoverage(tenantId: string, policyDomain: string, observedAt: Date) {
            const scopedTenantId = requiredTenantId(tenantId);
            if (
              policyDomain.trim().length === 0 ||
              !(observedAt instanceof Date) ||
              Number.isNaN(observedAt.valueOf())
            ) {
              throw new Error("Reporter coverage query is invalid");
            }
            return listReporterCoverage(scopedTenantId, policyDomain, observedAt);
          },
        }),
  };
}

export function createD1TenantAssessmentStore(database: TenantDatabase): TenantAssessmentStore {
  return {
    async listAssessmentRuns(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      const cursor = query.cursor;
      const sql = listAssessmentRunsSql(cursor !== undefined);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        sql,
        query.policyDomain,
        ...(cursor === undefined ? [] : [cursor.startedAt, cursor.startedAt, cursor.id]),
        query.limit,
      ).all();
      return result.results.map((row) => assessmentSummaryFromRow(row, scopedTenantId));
    },
    async findAssessmentRun(tenantId, runId) {
      const scopedTenantId = requiredTenantId(tenantId);
      const row = await prepareTenantQuery(
        database,
        scopedTenantId,
        findAssessmentRunSql,
        runId,
      ).first();
      if (row === null) return null;
      const summary = assessmentSummaryFromRow(row, scopedTenantId);
      const result = await prepareTenantQuery(
        database,
        scopedTenantId,
        assessmentFindingsSql,
        runId,
      ).all();
      return {
        ...summary,
        findings: result.results.map((finding) =>
          assessmentFindingFromRow(finding, scopedTenantId, runId),
        ),
      };
    },
  };
}

export function createApiAssessmentRepository(
  store: TenantAssessmentStore,
): ApiAssessmentRepository {
  return {
    async listAssessmentRuns(tenantId, query) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (
        query.policyDomain.trim().length === 0 ||
        !Number.isSafeInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 101 ||
        !validCursor(query.cursor)
      ) {
        throw new Error("Assessment list query is invalid");
      }
      return store.listAssessmentRuns(scopedTenantId, query);
    },
    async findAssessmentRun(tenantId, runId) {
      const scopedTenantId = requiredTenantId(tenantId);
      if (!Number.isSafeInteger(runId) || runId < 1) {
        throw new Error("Assessment run id is invalid");
      }
      return store.findAssessmentRun(scopedTenantId, runId);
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
    throw new Error("tenantId is required for every API query");
  }
  return normalized;
}

function validCursor(
  cursor: ReportListQuery["cursor"] | AssessmentListQuery["cursor"] | undefined,
): boolean {
  if (cursor === undefined) return true;
  const timestamp = "receivedAt" in cursor ? cursor.receivedAt : cursor.startedAt;
  return (
    typeof timestamp === "string" &&
    timestamp.length <= 64 &&
    canonicalInstant(timestamp) &&
    Number.isSafeInteger(cursor.id) &&
    cursor.id >= 1
  );
}

function canonicalInstant(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function reportSummaryFromRow(value: unknown, tenantId: string): ApiReportSummary {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("Report query crossed its tenant boundary");
  }
  if (
    !isPositiveInteger(value.id) ||
    !isReportType(value.report_type) ||
    typeof value.policy_domain !== "string" ||
    !isNonNegativeInteger(value.period_start) ||
    !isNonNegativeInteger(value.period_end) ||
    typeof value.received_at !== "string" ||
    !isNonNegativeInteger(value.record_count)
  ) {
    throw new Error("Report query returned an invalid row");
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

function assessmentSummaryFromRow(value: unknown, tenantId: string): ApiAssessmentRunSummary {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("Assessment query crossed its tenant boundary");
  }
  if (
    !isPositiveInteger(value.id) ||
    typeof value.domain !== "string" ||
    typeof value.started_at !== "string" ||
    !isNullableString(value.finished_at) ||
    !isNullableNumber(value.score) ||
    !isNullableString(value.grade) ||
    !isNullableRunOutcome(value.outcome) ||
    !isNullableString(value.error_code)
  ) {
    throw new Error("Assessment query returned an invalid row");
  }
  return {
    id: value.id,
    policyDomain: value.domain,
    startedAt: value.started_at,
    finishedAt: value.finished_at,
    score: value.score,
    grade: value.grade,
    outcome: value.outcome ?? "unknown",
    errorCode: value.error_code,
  };
}

function assessmentFindingFromRow(
  value: unknown,
  tenantId: string,
  runId: number,
): ApiAssessmentFinding {
  if (!isRecord(value) || value.tenant_id !== tenantId || value.assessment_run_id !== runId) {
    throw new Error("Assessment finding query crossed its tenant boundary");
  }
  if (
    typeof value.check_id !== "string" ||
    !isFindingStatus(value.status) ||
    !isFindingSeverity(value.severity) ||
    !isNullableString(value.observed) ||
    !isNullableString(value.expected) ||
    !isNullableString(value.detail)
  ) {
    throw new Error("Assessment finding query returned an invalid row");
  }
  return {
    checkId: value.check_id,
    status: value.status,
    severity: value.severity,
    observed: value.observed,
    expected: value.expected,
    detail: value.detail,
  };
}

function isReportType(value: unknown): value is ReportType {
  return (
    value === "dmarc-aggregate" ||
    value === "dmarc-failure" ||
    value === "tlsrpt" ||
    value === "unknown"
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isNullableRunOutcome(value: unknown): value is RunOutcome | null {
  return value === null || value === "complete" || value === "partial" || value === "failed";
}

function isFindingStatus(value: unknown): value is FindingStatus {
  return (
    value === "pass" ||
    value === "fail" ||
    value === "warn" ||
    value === "info" ||
    value === "skipped" ||
    value === "error"
  );
}

function isFindingSeverity(value: unknown): value is ApiAssessmentFinding["severity"] {
  return value === "critical" || value === "warn" || value === "info";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
