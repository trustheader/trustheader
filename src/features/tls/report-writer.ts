import { ReceiptIngestBudget } from "../../ingest/budget";
import type { ParsedTlsRptReport, TlsRptParseWarning } from "../../ingest/parse/tlsrpt";
import { MalformedInput } from "../../shared/errors";
import {
  batchMultiRowInserts,
  type ReportDatabase,
  type SqlCommand,
} from "../../storage/report-writer";

export interface TlsRptReportInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly receivedAt: string;
  readonly rawSize: number;
  readonly sha256: string;
  readonly envelopeFrom: string;
  readonly warnings: readonly TlsRptParseWarning[];
  readonly report: ParsedTlsRptReport;
}

export interface TlsRptReportWriterOptions {
  readonly idGenerator?: () => number;
  readonly ingestBudget?: ReceiptIngestBudget;
}

export interface StoredTlsRptReport {
  readonly status: "stored";
  readonly reportId: number;
  readonly policyCount: number;
  readonly failureDetailCount: number;
}

export interface DuplicateTlsRptReport {
  readonly status: "duplicate";
  readonly reportId: number;
  readonly policyCount: number;
  readonly failureDetailCount: number;
}

export interface UnmonitoredTlsRptReport {
  readonly status: "unmonitored";
  readonly policyDomain: string;
}

export type TlsRptReportWriteResult =
  StoredTlsRptReport | DuplicateTlsRptReport | UnmonitoredTlsRptReport;

const MAX_TLSRPT_POLICIES = 100;
const MAX_TLSRPT_FAILURE_DETAILS = 1_000;
const MAX_TLSRPT_SESSION_COUNT = Math.floor(Number.MAX_SAFE_INTEGER / MAX_TLSRPT_FAILURE_DETAILS);

const insertReportSql = `
  INSERT INTO report (
    id, tenant_id, report_type, reporter_org, reporter_email,
    external_report_id, policy_domain, period_start, period_end, r2_key,
    schema_generation, received_at, record_count, raw_size, sha256,
    authenticity_envelope_from
  ) VALUES (?, ?, 'tlsrpt', ?, ?, ?, ?, ?, ?, ?, 'rfc8460', ?, ?, ?, ?, ?)
`;

const insertWarningPrefixSql = `
  INSERT INTO report_warning (
    tenant_id, report_id, warning_index, code, path, message
  )`;

const insertPolicyPrefixSql = `
  INSERT INTO tlsrpt_policy (
    id, tenant_id, report_id, policy_type, policy_domain, mx_host,
    success_count, failure_count
  )`;

const insertFailurePrefixSql = `
  INSERT INTO tlsrpt_failure (
    tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip,
    receiving_mx_hostname, receiving_mx_helo, receiving_ip,
    failed_session_count, additional_information, failure_reason_code
  )`;

export async function writeTlsRptReport(
  database: ReportDatabase,
  input: TlsRptReportInput,
  options: TlsRptReportWriterOptions = {},
): Promise<TlsRptReportWriteResult> {
  validateEvidenceInput(input);
  const fields = requiredReportFields(input.report);
  const receivedAt = canonicalInstant(input.receivedAt);
  const monitored = await database.first<{
    readonly tenant_id: string;
    readonly is_active: number;
  }>({
    sql: `SELECT tenant_id, is_active FROM monitored_domain
      WHERE tenant_id = ? AND lower(domain) = lower(?)
      LIMIT 1`,
    params: [input.tenantId, fields.policyDomain],
  });
  if (monitored !== null && monitored.tenant_id !== input.tenantId) {
    throw new Error("TLS-RPT writer lookup crossed its tenant boundary");
  }
  if (monitored?.is_active !== 1) {
    return { status: "unmonitored", policyDomain: fields.policyDomain };
  }

  const duplicate = await findDuplicate(database, input.tenantId, fields);
  if (duplicate !== null) {
    return duplicateResult(duplicate.id, input.report);
  }

  const nextId = options.idGenerator ?? generateIntegerId;
  const reportId = nextId();
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const logicalRowCount =
    1 +
    input.warnings.length +
    input.report.policies.length +
    input.report.policies.reduce((total, policy) => total + policy.failureDetails.length, 0);

  const warningRows = input.warnings.map(
    (warning, warningIndex) =>
      [
        input.tenantId,
        reportId,
        warningIndex,
        warning.code,
        warning.path,
        warning.message,
      ] as const,
  );
  const policyRows: (readonly unknown[])[] = [];
  const failureRows: (readonly unknown[])[] = [];
  let failureDetailCount = 0;

  for (const policy of input.report.policies) {
    const policyFields = requiredPolicyFields(policy, fields.policyDomain);
    const policyId = nextId();
    policyRows.push([
      policyId,
      input.tenantId,
      reportId,
      policyFields.policyType,
      fields.policyDomain,
      policyFields.mxHost,
      policyFields.successCount,
      policyFields.failureCount,
    ]);
    for (const failure of policy.failureDetails) {
      if (failure.resultType === null || failure.failedSessionCount === null) {
        invalidParsedReport();
      }
      failureDetailCount += 1;
      failureRows.push([
        input.tenantId,
        policyId,
        failure.resultType,
        failure.sendingMtaIp,
        failure.receivingMxHostname,
        failure.receivingMxHelo,
        failure.receivingIp,
        failure.failedSessionCount,
        failure.additionalInformation,
        failure.failureReasonCode,
      ]);
    }
  }

  const commands: SqlCommand[] = [
    {
      sql: insertReportSql,
      params: [
        reportId,
        input.tenantId,
        fields.reporterOrg,
        fields.reporterEmail,
        fields.externalReportId,
        fields.policyDomain,
        fields.periodStart,
        fields.periodEnd,
        input.r2Key,
        receivedAt,
        input.report.policies.length,
        input.rawSize,
        input.sha256,
        input.envelopeFrom,
      ],
    },
    ...batchMultiRowInserts(insertWarningPrefixSql, 6, warningRows),
    ...batchMultiRowInserts(insertPolicyPrefixSql, 8, policyRows),
    ...batchMultiRowInserts(insertFailurePrefixSql, 10, failureRows),
  ];

  ingestBudget.charge("d1LogicalRows", logicalRowCount);
  ingestBudget.charge("d1Statements", commands.length);

  try {
    await database.batch(commands);
  } catch (error: unknown) {
    const concurrentDuplicate = await findDuplicate(database, input.tenantId, fields);
    if (concurrentDuplicate !== null) {
      return duplicateResult(concurrentDuplicate.id, input.report);
    }
    throw error;
  }

  return {
    status: "stored",
    reportId,
    policyCount: input.report.policies.length,
    failureDetailCount,
  };
}

function validateEvidenceInput(input: TlsRptReportInput): void {
  if (
    !Number.isSafeInteger(input.rawSize) ||
    input.rawSize < 0 ||
    !/^[0-9a-f]{64}$/u.test(input.sha256)
  ) {
    throw new MalformedInput("TLS-RPT evidence metadata is invalid", "invalid-payload");
  }
}

interface RequiredReportFields {
  readonly reporterOrg: string;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly policyDomain: string;
  readonly periodStart: number;
  readonly periodEnd: number;
}

function requiredReportFields(report: ParsedTlsRptReport): RequiredReportFields {
  if (report.policies.length > MAX_TLSRPT_POLICIES) {
    throw new MalformedInput(
      `TLS-RPT report exceeds the ${String(MAX_TLSRPT_POLICIES)} policy limit`,
      "invalid-payload",
    );
  }
  let failureDetailCount = 0;
  for (const policy of report.policies) {
    requireBoundedSessionCount(policy.summary.totalSuccessfulSessionCount);
    requireBoundedSessionCount(policy.summary.totalFailureSessionCount);
    failureDetailCount += policy.failureDetails.length;
    if (failureDetailCount > MAX_TLSRPT_FAILURE_DETAILS) {
      throw new MalformedInput(
        `TLS-RPT report exceeds the ${String(MAX_TLSRPT_FAILURE_DETAILS)} failure-detail limit`,
        "invalid-payload",
      );
    }
    for (const failure of policy.failureDetails) {
      requireBoundedSessionCount(failure.failedSessionCount);
    }
  }
  if (
    report.organizationName === null ||
    report.contactInfo === null ||
    report.reportId === null ||
    report.policies.length === 0
  ) {
    return invalidParsedReport();
  }
  const policyDomains = new Set(
    report.policies.map(({ policy }) => policy.policyDomain?.trim().toLowerCase()),
  );
  if (policyDomains.size !== 1 || policyDomains.has(undefined) || policyDomains.has("")) {
    return invalidParsedReport();
  }
  const policyDomain = [...policyDomains][0];
  if (policyDomain === undefined) return invalidParsedReport();

  const periodStart = epochSeconds(report.dateRange.startDatetime);
  const periodEnd = epochSeconds(report.dateRange.endDatetime);
  if (periodStart > periodEnd) return invalidParsedReport();

  return {
    reporterOrg: report.organizationName,
    reporterEmail: report.contactInfo,
    externalReportId: report.reportId,
    policyDomain,
    periodStart,
    periodEnd,
  };
}

function requireBoundedSessionCount(value: number | null): void {
  if (value === null || value > MAX_TLSRPT_SESSION_COUNT) {
    throw new MalformedInput(
      `TLS-RPT session count exceeds the ${String(MAX_TLSRPT_SESSION_COUNT)} per-field limit`,
      "invalid-payload",
    );
  }
}

function requiredPolicyFields(
  policy: ParsedTlsRptReport["policies"][number],
  policyDomain: string,
) {
  const normalizedPolicyDomain = policy.policy.policyDomain?.trim().toLowerCase();
  if (
    policy.policy.policyType === null ||
    normalizedPolicyDomain !== policyDomain ||
    policy.summary.totalSuccessfulSessionCount === null ||
    policy.summary.totalFailureSessionCount === null
  ) {
    return invalidParsedReport();
  }
  return {
    policyType: policy.policy.policyType,
    mxHost: mxHostForStorage(policy.policy.mxHost),
    successCount: policy.summary.totalSuccessfulSessionCount,
    failureCount: policy.summary.totalFailureSessionCount,
  };
}

function mxHostForStorage(value: string | readonly string[] | null): string | null {
  if (value === null) return null;
  if (typeof value === "string") return value;
  return value.length === 0 ? null : value.join(", ");
}

function epochSeconds(value: string): number {
  const timestamp = Date.parse(value.replace("t", "T").replace("z", "Z"));
  if (!Number.isFinite(timestamp)) return invalidParsedReport();
  return Math.floor(timestamp / 1_000);
}

async function findDuplicate(
  database: ReportDatabase,
  tenantId: string,
  fields: RequiredReportFields,
): Promise<{ readonly id: number } | null> {
  const existing = await database.first<{
    readonly tenant_id: string;
    readonly id: number;
    readonly report_type: string;
  }>({
    sql: `SELECT tenant_id, id, report_type FROM report
      WHERE tenant_id = ?
        AND reporter_email = ?
        AND external_report_id = ?
        AND period_start = ?
        AND period_end = ?
      LIMIT 1`,
    params: [
      tenantId,
      fields.reporterEmail,
      fields.externalReportId,
      fields.periodStart,
      fields.periodEnd,
    ],
  });
  if (existing === null) return null;
  if (existing.tenant_id !== tenantId) {
    throw new Error("TLS-RPT writer lookup crossed its tenant boundary");
  }
  if (existing.report_type !== "tlsrpt") {
    throw new MalformedInput(
      "TLS-RPT dedupe tuple is already owned by a different report type",
      "invalid-payload",
    );
  }
  return { id: existing.id };
}

function canonicalInstant(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return invalidParsedReport();
  return new Date(timestamp).toISOString();
}

function duplicateResult(reportId: number, report: ParsedTlsRptReport): DuplicateTlsRptReport {
  return {
    status: "duplicate",
    reportId,
    policyCount: report.policies.length,
    failureDetailCount: report.policies.reduce(
      (count, policy) => count + policy.failureDetails.length,
      0,
    ),
  };
}

function invalidParsedReport(): never {
  throw new MalformedInput(
    "parsed TLS-RPT report is missing or conflicts on a required storage field",
    "invalid-payload",
  );
}

function generateIntegerId(): number {
  const values = crypto.getRandomValues(new Uint32Array(2));
  const high = (values[0] ?? 0) & 0x1fffff;
  const low = values[1] ?? 0;
  const value = high * 0x1_0000_0000 + low;
  return value === 0 ? 1 : value;
}
