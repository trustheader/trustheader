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
const MAX_TLSRPT_SESSION_COUNT = 1_000_000_000;
const MAX_FUTURE_PERIOD_SKEW_SECONDS = 24 * 60 * 60;

const CONFLICTING_REPORT_IDENTITY_WARNING: TlsRptParseWarning = {
  code: "conflicting-report-identity",
  path: "/report-id",
  message:
    "Another TLS-RPT report with the same reporter, policy domain, report ID, and reporting period was already stored with different content or provenance; both reports were retained.",
};

const insertReportSql = `
  INSERT INTO report (
    id, tenant_id, report_type, reporter_org, reporter_email,
    external_report_id, policy_domain, period_start, period_end, r2_key,
    schema_generation, received_at, record_count, raw_size, sha256,
    authenticity_envelope_from, content_sha256
  ) VALUES (?, ?, 'tlsrpt', ?, ?, ?, ?, ?, ?, ?, 'rfc8460', ?, ?, ?, ?, ?, ?)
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
  const receivedAt = canonicalInstant(input.receivedAt);
  const fields = requiredReportFields(input.report, receivedAt.epochSeconds);
  const envelopeFrom = normalizeEnvelopeFrom(input.envelopeFrom);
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

  const contentSha256 = await canonicalTlsRptContentSha256(fields, input.report);
  const identityMatch = await findIdentityMatch(
    database,
    input.tenantId,
    fields,
    envelopeFrom,
    contentSha256,
    input.sha256,
  );
  if (identityMatch?.kind === "duplicate") {
    return duplicateResult(identityMatch.id, input.report);
  }

  const warnings: readonly TlsRptParseWarning[] =
    identityMatch?.kind === "conflict"
      ? [...input.warnings, CONFLICTING_REPORT_IDENTITY_WARNING]
      : input.warnings;

  const nextId = options.idGenerator ?? generateIntegerId;
  const reportId = nextId();
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const logicalRowCount =
    1 +
    warnings.length +
    input.report.policies.length +
    input.report.policies.reduce((total, policy) => total + policy.failureDetails.length, 0);

  const warningRows = warnings.map(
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
        receivedAt.iso,
        input.report.policies.length,
        input.rawSize,
        input.sha256,
        envelopeFrom,
        contentSha256,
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
    const concurrentMatch = await findIdentityMatch(
      database,
      input.tenantId,
      fields,
      envelopeFrom,
      contentSha256,
      input.sha256,
    );
    if (concurrentMatch?.kind === "duplicate") {
      return duplicateResult(concurrentMatch.id, input.report);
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

function requiredReportFields(
  report: ParsedTlsRptReport,
  receivedAtEpochSeconds: number,
): RequiredReportFields {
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
  if (periodStart < 0 || periodEnd < 0 || periodStart > periodEnd) return invalidParsedReport();
  if (periodEnd > receivedAtEpochSeconds + MAX_FUTURE_PERIOD_SKEW_SECONDS) {
    throw new MalformedInput(
      "TLS-RPT reporting period ends too far in the future relative to receipt time",
      "invalid-payload",
    );
  }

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
  if (
    value === null ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_TLSRPT_SESSION_COUNT
  ) {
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

type IdentityMatch =
  | { readonly kind: "duplicate"; readonly id: number }
  | { readonly kind: "conflict"; readonly id: number };

async function findIdentityMatch(
  database: ReportDatabase,
  tenantId: string,
  fields: RequiredReportFields,
  envelopeFrom: string,
  contentSha256: string,
  rawSha256: string,
): Promise<IdentityMatch | null> {
  const existing = await database.first<{
    readonly tenant_id: string;
    readonly id: number;
    readonly sha256: string | null;
    readonly content_sha256?: string | null;
    readonly authenticity_envelope_from: string | null;
  }>({
    sql: `SELECT tenant_id, id, sha256, content_sha256, authenticity_envelope_from FROM report
      WHERE tenant_id = ?
        AND report_type = 'tlsrpt'
        AND policy_domain = ?
        AND reporter_email = ?
        AND external_report_id = ?
        AND period_start = ?
        AND period_end = ?
      ORDER BY
        CASE
          WHEN (COALESCE(content_sha256, sha256) = ? OR sha256 = ?)
            AND lower(trim(trim(COALESCE(authenticity_envelope_from, '')), '<>')) = ?
          THEN 0
          ELSE 1
        END ASC,
        id ASC
      LIMIT 1`,
    params: [
      tenantId,
      fields.policyDomain,
      fields.reporterEmail,
      fields.externalReportId,
      fields.periodStart,
      fields.periodEnd,
      contentSha256,
      rawSha256,
      envelopeFrom,
    ],
  });
  if (existing === null) return null;
  if (existing.tenant_id !== tenantId) {
    throw new Error("TLS-RPT writer lookup crossed its tenant boundary");
  }
  const storedContentDigest = existing.content_sha256 ?? existing.sha256;
  const sameContent = storedContentDigest === contentSha256 || existing.sha256 === rawSha256;
  if (
    sameContent &&
    normalizeEnvelopeFrom(existing.authenticity_envelope_from ?? "") === envelopeFrom
  ) {
    return { kind: "duplicate", id: existing.id };
  }
  return { kind: "conflict", id: existing.id };
}

async function canonicalTlsRptContentSha256(
  fields: RequiredReportFields,
  report: ParsedTlsRptReport,
): Promise<string> {
  const canonical = JSON.stringify({
    organizationName: fields.reporterOrg,
    contactInfo: fields.reporterEmail,
    reportId: fields.externalReportId,
    policyDomain: fields.policyDomain,
    periodStart: fields.periodStart,
    periodEnd: fields.periodEnd,
    policies: report.policies.map((entry) => {
      const policyFields = requiredPolicyFields(entry, fields.policyDomain);
      return {
        policyType: policyFields.policyType,
        policyString: entry.policy.policyString,
        policyDomain: fields.policyDomain,
        mxHost: policyFields.mxHost,
        successCount: policyFields.successCount,
        failureCount: policyFields.failureCount,
        failureDetails: entry.failureDetails.map((failure) => {
          if (failure.resultType === null || failure.failedSessionCount === null) {
            invalidParsedReport();
          }
          return {
            resultType: failure.resultType,
            sendingMtaIp: failure.sendingMtaIp,
            receivingMxHostname: failure.receivingMxHostname,
            receivingMxHelo: failure.receivingMxHelo,
            receivingIp: failure.receivingIp,
            failedSessionCount: failure.failedSessionCount,
            additionalInformation: failure.additionalInformation,
            failureReasonCode: failure.failureReasonCode,
          };
        }),
      };
    }),
  });
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeEnvelopeFrom(value: string): string {
  let normalized = value.trim();
  if (normalized.startsWith("<") && normalized.endsWith(">")) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized.toLowerCase();
}

function canonicalInstant(value: string): {
  readonly iso: string;
  readonly epochSeconds: number;
} {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return invalidParsedReport();
  return {
    iso: new Date(timestamp).toISOString(),
    epochSeconds: Math.floor(timestamp / 1_000),
  };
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
