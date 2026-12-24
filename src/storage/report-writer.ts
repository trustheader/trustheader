import { bimiReportingEvidenceInsertCommand } from "../features/bimi-reporting";
import {
  assessReportAuthenticityFromHistory,
  type CurrentAuthenticityReport,
} from "../ingest/authenticity-history";
import type { TrustedAuthenticationEvidence } from "../ingest/authenticity-provenance";
import { ReceiptIngestBudget } from "../ingest/budget";
import type { ParsedAggregateReport, ParsedFailureReport } from "../ingest/parse";
import { InternalFailure, MalformedInput } from "../shared/errors";
import type { ParseWarning, SchemaGeneration } from "../shared/types";
import type { RollupPoint } from "./analytics";
import { loadAuthenticityBaseline } from "./report-authenticity";

export interface AggregateReportInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly receivedAt: string;
  readonly schemaGeneration: SchemaGeneration;
  readonly rawSize: number;
  readonly sha256: string;
  readonly envelopeFrom: string;
  readonly authenticationEvidence?: TrustedAuthenticationEvidence;
  readonly resolveAuthenticationEvidence?: () => Promise<TrustedAuthenticationEvidence>;
  readonly authenticityAssessedAt?: string;
  readonly warnings: readonly ParseWarning[];
  readonly report: ParsedAggregateReport;
}

export interface FailureReportInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly receivedAt: string;
  readonly rawSize: number;
  readonly sha256: string;
  readonly envelopeFrom: string;
  readonly warnings: readonly ParseWarning[];
  readonly report: ParsedFailureReport;
}

export interface ReportWriterOptions {
  readonly idGenerator?: () => number;
  readonly providerKeys?: ReadonlyMap<string, string>;
  readonly ingestBudget?: ReceiptIngestBudget;
}

export interface SqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ReportDatabase {
  first<T>(command: SqlCommand): Promise<T | null>;
  all?<T>(command: SqlCommand): Promise<readonly T[]>;
  batch(commands: readonly SqlCommand[]): Promise<void>;
}

export function createD1ReportDatabase(db: D1Database): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      return db
        .prepare(command.sql)
        .bind(...command.params)
        .first<T>();
    },
    async all<T>(command: SqlCommand): Promise<readonly T[]> {
      const result = await db
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async batch(commands: readonly SqlCommand[]): Promise<void> {
      await db.batch(commands.map((command) => db.prepare(command.sql).bind(...command.params)));
    },
  };
}

export interface StoredAggregateReport {
  readonly status: "stored";
  readonly reportId: number;
  readonly detailRowCount: number;
  readonly rollups: readonly RollupPoint[];
  readonly effectiveDisposition: "include" | "exclude";
  readonly includedInAnalytics: boolean;
}

export interface UnmonitoredAggregateReport {
  readonly status: "unmonitored";
  readonly policyDomain: string;
}

export interface DuplicateAggregateReport {
  readonly status: "duplicate";
  readonly reportId: number;
  readonly detailRowCount: number;
}

export type AggregateReportWriteResult =
  StoredAggregateReport | DuplicateAggregateReport | UnmonitoredAggregateReport;

const insertReportSql = `
  INSERT INTO report (
    id, tenant_id, report_type, reporter_org, reporter_email,
    external_report_id, policy_domain, discovery_method, period_start, period_end, r2_key,
    schema_generation, received_at, record_count, raw_size, sha256,
    authenticity_envelope_from, authenticity_spf_aligned,
    authenticity_dkim_aligned, authenticity_assessed_at, authenticity_detail,
    authenticity_provenance_source, authenticity_provenance_observed_at,
    authenticity_source_event_id, authenticity_confidence_score,
    authenticity_flagged, authenticity_excluded_by_default,
    authenticity_effective_disposition
  ) VALUES (
    ?, ?, 'dmarc-aggregate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  )
`;

const MAX_BATCH_INSERT_PARAMS = 98;

const insertAuthenticityReasonPrefixSql = `
  INSERT INTO report_authenticity_reason (
    tenant_id, report_id, reason_index, code, signal, detail
  )`;

const insertWarningPrefixSql = `
  INSERT INTO report_warning (
    tenant_id, report_id, warning_index, code, path, message
  )`;

const insertDmarcRowPrefixSql = `
  INSERT INTO dmarc_row (
    id, tenant_id, report_id, source_ip, count, disposition,
    dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
  )`;

const insertDkimPrefixSql = `
  INSERT INTO dmarc_auth_dkim (
    tenant_id, dmarc_row_id, domain, selector, result, human_result
  )`;

const insertSpfPrefixSql = `
  INSERT INTO dmarc_auth_spf (
    tenant_id, dmarc_row_id, domain, scope, result
  )`;

const insertOverridePrefixSql = `
  INSERT INTO dmarc_override (
    tenant_id, dmarc_row_id, reason_type, comment
  )`;

export function batchMultiRowInserts(
  insertPrefixSql: string,
  columnsPerRow: number,
  rows: readonly (readonly unknown[])[],
  maxParams = MAX_BATCH_INSERT_PARAMS,
): SqlCommand[] {
  if (rows.length === 0) return [];
  const rowsPerStatement = Math.max(1, Math.floor(maxParams / columnsPerRow));
  const rowPlaceholder = `(${Array.from({ length: columnsPerRow }, () => "?").join(", ")})`;
  const commands: SqlCommand[] = [];
  for (let offset = 0; offset < rows.length; offset += rowsPerStatement) {
    const slice = rows.slice(offset, offset + rowsPerStatement);
    const params: unknown[] = [];
    for (const row of slice) {
      params.push(...row);
    }
    commands.push({
      sql: `${insertPrefixSql} VALUES ${slice.map(() => rowPlaceholder).join(", ")}`,
      params,
    });
  }
  return commands;
}

const insertFailureReportSql = `
  INSERT INTO dmarc_failure_report (
    tenant_id, report_id, feedback_type, auth_failure, identity_alignment,
    delivery_result, reported_domain, source_ip, arrival_date,
    original_envelope_id, original_mail_from_domain,
    original_rcpt_to_domain, dkim_domain, dkim_selector,
    dkim_identity_domain, spf_dns, schema_generation
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export type FailureReportWriteResult =
  | { readonly status: "stored"; readonly reportId: number }
  | { readonly status: "duplicate"; readonly reportId: number }
  | { readonly status: "unmonitored"; readonly policyDomain: string };

export async function writeFailureReport(
  db: ReportDatabase,
  input: FailureReportInput,
  options: ReportWriterOptions = {},
): Promise<FailureReportWriteResult> {
  validateFailureInput(input);
  const fields = requiredFailureFields(input);
  const monitored = await db.first<{ is_active: number }>({
    sql: `SELECT is_active FROM monitored_domain
       WHERE tenant_id = ? AND lower(domain) = lower(?)
       LIMIT 1`,
    params: [input.tenantId, fields.policyDomain],
  });
  if (monitored?.is_active !== 1) {
    return { status: "unmonitored", policyDomain: fields.policyDomain };
  }

  const duplicate = await findFailureDuplicate(db, input.tenantId, fields);
  if (duplicate !== null) return { status: "duplicate", reportId: duplicate.id };

  const reportId = (options.idGenerator ?? generateIntegerId)();
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const warningRows = input.warnings.map((warningValue, warningIndex) => {
    const safe = safeFailureWarning(warningValue);
    return [input.tenantId, reportId, warningIndex, safe.code, safe.path, safe.message] as const;
  });
  const statements: SqlCommand[] = [
    {
      sql: `INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, discovery_method, period_start,
        period_end, r2_key, schema_generation, received_at, record_count,
        raw_size, sha256, authenticity_envelope_from
      ) VALUES (?, ?, 'dmarc-failure', NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        reportId,
        input.tenantId,
        fields.reporterDomain,
        fields.externalReportId,
        fields.policyDomain,
        fields.period,
        fields.period,
        input.r2Key,
        input.report.schemaGeneration,
        input.receivedAt,
        input.rawSize,
        input.sha256,
        fields.reporterDomain,
      ],
    },
    {
      sql: insertFailureReportSql,
      params: [
        input.tenantId,
        reportId,
        input.report.feedbackType,
        JSON.stringify(input.report.authFailure),
        input.report.identityAlignment,
        input.report.deliveryResult,
        fields.policyDomain,
        input.report.sourceIp,
        input.report.arrivalDate,
        input.report.originalEnvelopeId,
        fields.originalMailFromDomain,
        fields.originalRcptToDomain,
        fields.dkimDomain,
        input.report.dkimSelector,
        fields.dkimIdentityDomain,
        input.report.spfDns,
        input.report.schemaGeneration,
      ],
    },
    ...batchMultiRowInserts(insertWarningPrefixSql, 6, warningRows),
  ];
  const logicalRowCount = 2 + input.warnings.length;
  ingestBudget.charge("d1LogicalRows", logicalRowCount);
  ingestBudget.charge("d1Statements", statements.length);

  try {
    await db.batch(statements);
  } catch (error: unknown) {
    const concurrent = await findFailureDuplicate(db, input.tenantId, fields);
    if (concurrent !== null) {
      return { status: "duplicate", reportId: concurrent.id };
    }
    throw error;
  }
  return { status: "stored", reportId };
}

export async function writeAggregateReport(
  db: ReportDatabase,
  input: AggregateReportInput,
  options: ReportWriterOptions = {},
): Promise<AggregateReportWriteResult> {
  validateEvidenceInput(input);
  const fields = requiredReportFields(input.report);
  const monitored = await db.first<{ is_active: number }>({
    sql: `SELECT is_active FROM monitored_domain
       WHERE tenant_id = ? AND lower(domain) = lower(?)
       LIMIT 1`,
    params: [input.tenantId, fields.policyDomain],
  });
  if (monitored?.is_active !== 1) {
    return { status: "unmonitored", policyDomain: fields.policyDomain };
  }

  const existing = await findDuplicate(db, input.tenantId, fields);
  if (existing !== null && !canBeSuperseded(existing, input.r2Key)) {
    return duplicateAggregate(existing.id, input);
  }

  const nextId = options.idGenerator ?? generateIntegerId;
  const reportId = nextId();
  const rollups: RollupPoint[] = [];
  const authenticationEvidence =
    input.authenticationEvidence ??
    (await input.resolveAuthenticationEvidence?.()) ??
    unavailableAuthenticationEvidence();
  assertValidActivityProvenance(authenticationEvidence);
  const currentAuthenticity: CurrentAuthenticityReport = {
    reportType: "dmarc-aggregate",
    reporterEmail: fields.reporterEmail,
    externalReportId: fields.externalReportId,
    policyDomain: fields.policyDomain,
    envelopeFrom: input.envelopeFrom,
    periodStart: fields.periodStart,
    periodEnd: fields.periodEnd,
    receivedAt: input.receivedAt,
    volume: input.report.records.reduce((total, record) => total + (record.row.count ?? 0), 0),
    authenticationEvidence,
  };
  const history = await loadAuthenticityBaseline(db, input.tenantId, currentAuthenticity);
  const historyAssessment = assessReportAuthenticityFromHistory(currentAuthenticity, history);
  const assessment = assessmentWithProvenanceReason(
    historyAssessment.assessment,
    authenticationEvidence,
  );
  const excludedByDefault =
    assessment.excludeFromAnalyticsByDefault ||
    !authenticationEvidenceAllowsDefaultAnalytics(authenticationEvidence);
  if (existing !== null && excludedByDefault) return duplicateAggregate(existing.id, input);
  const effectiveDisposition = excludedByDefault ? "exclude" : "include";
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const logicalRowCount =
    1 +
    (existing === null ? 0 : 1) +
    (input.report.bimiReporting === undefined ? 0 : 1) +
    assessment.reasons.length +
    input.warnings.length +
    input.report.records.reduce(
      (total, record) =>
        total +
        1 +
        record.authResults.dkim.length +
        record.authResults.spf.length +
        record.row.policyEvaluated.reasons.length,
      0,
    );

  const reasonRows = assessment.reasons.map(
    (authenticityReason, reasonIndex) =>
      [
        input.tenantId,
        reportId,
        reasonIndex,
        authenticityReason.code,
        authenticityReason.signal,
        authenticityReason.detail,
      ] as const,
  );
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
  const dmarcRowRows: (readonly unknown[])[] = [];
  const dkimRows: (readonly unknown[])[] = [];
  const spfRows: (readonly unknown[])[] = [];
  const overrideRows: (readonly unknown[])[] = [];

  for (const record of input.report.records) {
    const row = requiredRowFields(record);
    rollups.push({
      tenantId: input.tenantId,
      reportType: "dmarc-aggregate",
      policyDomain: fields.policyDomain,
      sourceIp: row.sourceIp,
      disposition: row.disposition,
      dkimEvaluated: row.dkimEvaluated,
      spfEvaluated: row.spfEvaluated,
      reporterOrg: fields.reporterOrg ?? "",
      providerKey: options.providerKeys?.get(row.sourceIp) ?? "",
      messageCount: row.count,
    });
    const rowId = nextId();
    dmarcRowRows.push([
      rowId,
      input.tenantId,
      reportId,
      row.sourceIp,
      row.count,
      row.disposition,
      row.dkimEvaluated,
      row.spfEvaluated,
      row.headerFrom,
      record.identifiers.envelopeFrom,
      record.identifiers.envelopeTo,
    ]);
    for (const dkim of record.authResults.dkim) {
      if (dkim.domain === null || dkim.result === null) {
        invalidParsedReport(
          [
            dkim.domain === null ? "record.auth_results.dkim.domain" : null,
            dkim.result === null ? "record.auth_results.dkim.result" : null,
          ].filter((field): field is string => field !== null),
        );
      }
      dkimRows.push([
        input.tenantId,
        rowId,
        dkim.domain,
        dkim.selector,
        dkim.result,
        dkim.humanResult,
      ]);
    }
    for (const spf of record.authResults.spf) {
      if (spf.domain === null || spf.result === null) {
        invalidParsedReport(
          [
            spf.domain === null ? "record.auth_results.spf.domain" : null,
            spf.result === null ? "record.auth_results.spf.result" : null,
          ].filter((field): field is string => field !== null),
        );
      }
      spfRows.push([input.tenantId, rowId, spf.domain, spf.scope ?? "mfrom", spf.result]);
    }
    for (const reason of record.row.policyEvaluated.reasons) {
      if (reason.type === null) {
        invalidParsedReport(["record.row.policy_evaluated.reason.type"]);
      }
      overrideRows.push([input.tenantId, rowId, reason.type, reason.comment]);
    }
  }

  const statements: SqlCommand[] = [
    ...(existing === null ? [] : [supersedeCommand(input.tenantId, existing.id, reportId)]),
    {
      sql: insertReportSql,
      params: [
        reportId,
        input.tenantId,
        fields.reporterOrg,
        fields.reporterEmail,
        fields.externalReportId,
        fields.policyDomain,
        fields.discoveryMethod,
        fields.periodStart,
        fields.periodEnd,
        input.r2Key,
        input.schemaGeneration,
        input.receivedAt,
        input.report.records.length,
        input.rawSize,
        input.sha256,
        input.envelopeFrom,
        authenticationEvidence.spfAligned,
        authenticationEvidence.dkimAligned,
        input.authenticityAssessedAt ?? input.receivedAt,
        assessment.limitation,
        authenticationEvidence.provenance?.source ?? null,
        authenticationEvidence.provenance?.observedAt ?? null,
        authenticationEvidence.provenance?.sourceEventId ?? null,
        assessment.confidenceScore,
        assessment.flagged ? 1 : 0,
        excludedByDefault ? 1 : 0,
        effectiveDisposition,
      ],
    },
    ...(input.report.bimiReporting === undefined
      ? []
      : [
          bimiReportingEvidenceInsertCommand({
            tenantId: input.tenantId,
            reportId,
            policyDomain: fields.policyDomain,
            projection: input.report.bimiReporting,
            observedAt: input.receivedAt,
          }),
        ]),
    ...batchMultiRowInserts(insertAuthenticityReasonPrefixSql, 6, reasonRows),
    ...batchMultiRowInserts(insertWarningPrefixSql, 6, warningRows),
    ...batchMultiRowInserts(insertDmarcRowPrefixSql, 11, dmarcRowRows),
    ...batchMultiRowInserts(insertDkimPrefixSql, 6, dkimRows),
    ...batchMultiRowInserts(insertSpfPrefixSql, 5, spfRows),
    ...batchMultiRowInserts(insertOverridePrefixSql, 4, overrideRows),
  ];

  ingestBudget.charge("d1LogicalRows", logicalRowCount);
  ingestBudget.charge("d1Statements", statements.length);

  try {
    await db.batch(statements);
  } catch (error: unknown) {
    const concurrent = await findDuplicate(db, input.tenantId, fields);
    // An untrusted report that arrived during this write does not win: the retry supersedes it.
    if (concurrent !== null && (excludedByDefault || !canBeSuperseded(concurrent, input.r2Key))) {
      return duplicateAggregate(concurrent.id, input);
    }
    throw error;
  }
  const includedInAnalytics = effectiveDisposition === "include";
  return {
    status: "stored",
    reportId,
    detailRowCount: input.report.records.length,
    rollups: includedInAnalytics ? rollups : [],
    effectiveDisposition,
    includedInAnalytics,
  };
}

function authenticationEvidenceAllowsDefaultAnalytics(
  evidence: TrustedAuthenticationEvidence,
): boolean {
  if (evidence.provenance?.source === "operator-upload") return true;
  return (
    evidence.provenance?.source === "arc-sealed-receipt" &&
    evidence.provenance.sourceEventId !== null &&
    evidence.provenance.sourceEventId.trim() !== "" &&
    evidence.reasonCode === "arc-sealed-verdict" &&
    evidence.senderAuthentication === "pass"
  );
}

function assertValidActivityProvenance(evidence: TrustedAuthenticationEvidence): void {
  if (
    evidence.provenance?.source === "arc-sealed-receipt" &&
    (evidence.provenance.sourceEventId === null || evidence.provenance.sourceEventId.trim() === "")
  ) {
    throw new MalformedInput(
      "Aggregate report activity provenance requires a non-empty source event id",
      "invalid-payload",
    );
  }
}

function unavailableAuthenticationEvidence(): TrustedAuthenticationEvidence {
  return {
    provenance: null,
    senderAuthentication: "unknown",
    spfAligned: null,
    dkimAligned: null,
    reasonCode: "email-routing-receipt-unavailable",
  };
}

function assessmentWithProvenanceReason(
  assessment: ReturnType<typeof assessReportAuthenticityFromHistory>["assessment"],
  evidence: TrustedAuthenticationEvidence,
): ReturnType<typeof assessReportAuthenticityFromHistory>["assessment"] {
  if (evidence.senderAuthentication !== "unknown") {
    return assessment;
  }
  const [senderReason, ...remainingReasons] = assessment.reasons;
  if (senderReason === undefined) return assessment;
  return {
    ...assessment,
    reasons: [
      {
        ...senderReason,
        code: evidence.reasonCode,
        detail: provenanceReasonDetail(evidence.reasonCode),
      },
      ...remainingReasons,
    ],
  };
}

function provenanceReasonDetail(code: TrustedAuthenticationEvidence["reasonCode"]): string {
  switch (code) {
    case "email-routing-receipt":
      return "Email Routing supplied the trusted receipt envelope, but no per-mechanism authentication result.";
    case "email-routing-receipt-unavailable":
      return "Trusted receipt provenance was unavailable, so sender authentication remains unknown.";
    case "operator-upload":
      return "The report was uploaded by an operator, so message authentication is unavailable.";
    case "arc-sealed-verdict":
      return "A cryptographically verified receiving-platform ARC set supplied the sender-authentication result.";
  }
}

function validateEvidenceInput(input: AggregateReportInput): void {
  if (
    !Number.isSafeInteger(input.rawSize) ||
    input.rawSize < 0 ||
    !/^[0-9a-f]{64}$/u.test(input.sha256)
  ) {
    throw new MalformedInput("Aggregate report evidence is invalid", "invalid-payload");
  }
}

function validateFailureInput(input: FailureReportInput): void {
  if (
    !Number.isSafeInteger(input.rawSize) ||
    input.rawSize < 0 ||
    !/^[0-9a-f]{64}$/u.test(input.sha256) ||
    input.report.feedbackType.length === 0 ||
    input.report.authFailure.length === 0 ||
    input.report.authFailure.some((value) => value.length === 0)
  ) {
    invalidFailureReport();
  }
}

function requiredFailureFields(input: FailureReportInput) {
  const policyDomain = requiredDomain(input.report.reportedDomain);
  if (policyDomain === null) invalidFailureReport();
  const received = Date.parse(input.receivedAt);
  if (!Number.isFinite(received)) invalidFailureReport();
  const arrival =
    input.report.arrivalDate === null ? Number.NaN : Date.parse(input.report.arrivalDate);
  return {
    policyDomain,
    reporterDomain: addressDomainForStorage(input.envelopeFrom),
    externalReportId: input.report.originalEnvelopeId ?? `failure-sha256:${input.sha256}`,
    period: Math.floor((Number.isFinite(arrival) ? arrival : received) / 1000),
    originalMailFromDomain: optionalFailureDomain(input.report.originalMailFromDomain),
    originalRcptToDomain: optionalFailureDomain(input.report.originalRcptToDomain),
    dkimDomain: optionalFailureDomain(input.report.dkimDomain),
    dkimIdentityDomain: optionalFailureDomain(input.report.dkimIdentityDomain),
  };
}

async function findFailureDuplicate(
  db: ReportDatabase,
  tenantId: string,
  fields: ReturnType<typeof requiredFailureFields>,
): Promise<{ id: number } | null> {
  return db.first<{ id: number }>({
    sql: `SELECT id FROM report
       WHERE tenant_id = ?
         AND report_type = 'dmarc-failure'
         AND reporter_email = ?
         AND external_report_id = ?
         AND period_start = ?
         AND period_end = ?
       LIMIT 1`,
    params: [
      tenantId,
      fields.reporterDomain,
      fields.externalReportId,
      fields.period,
      fields.period,
    ],
  });
}

function addressDomainForStorage(value: string): string {
  let address = value.trim();
  if (address === "" || address === "<>") return "unknown.invalid";
  if (address.startsWith("<") && address.endsWith(">")) {
    address = address.slice(1, -1).trim();
  }
  const separator = address.lastIndexOf("@");
  const domain = requiredDomain(separator >= 0 ? address.slice(separator + 1) : address);
  if (domain === null) invalidFailureReport();
  return domain;
}

function optionalFailureDomain(value: string | null): string | null {
  const domain = requiredDomain(value);
  if (value !== null && domain === null) invalidFailureReport();
  return domain;
}

function requiredDomain(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    /[\s@<>]/u.test(normalized) ||
    !normalized
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  ) {
    return null;
  }
  return normalized;
}

function safeFailureWarning(warningValue: ParseWarning): ParseWarning {
  const code = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(warningValue.code)
    ? warningValue.code
    : "invalid-parser-warning";
  const path =
    warningValue.path !== null && /^message\/feedback-report\/[a-z0-9/-]+$/u.test(warningValue.path)
      ? warningValue.path
      : null;
  const message =
    code === "pre-rfc9991-field"
      ? "An RFC 9991 feedback field is absent; the pre-RFC-9991 report was retained."
      : code === "missing-required-field"
        ? "A required RFC 6591 feedback field is absent."
        : "The failure-report parser recorded a structural or field-level deviation.";
  return { code, path, message };
}

function invalidFailureReport(): never {
  throw new MalformedInput(
    "parsed failure report is missing a required safe storage field",
    "invalid-payload",
  );
}

interface ExistingAggregate {
  readonly id: number;
  readonly r2_key: string;
  readonly authenticity_provenance_source: string | null;
  readonly authenticity_excluded_by_default: number | null;
  readonly authenticity_effective_disposition: string | null;
}

/**
 * Anyone can send a report, so an untrusted one must not hold an identity against a trusted one.
 * A redelivery of the same receipt stays a duplicate: the authenticity refresh handles that.
 */
function canBeSuperseded(existing: ExistingAggregate, arrivingR2Key: string): boolean {
  return (
    existing.r2_key !== arrivingR2Key &&
    existing.authenticity_provenance_source !== "operator-upload" &&
    existing.authenticity_excluded_by_default === 1 &&
    existing.authenticity_effective_disposition === "exclude"
  );
}

const supersededSuffix = (reportId: number): string =>
  ` [superseded by report ${String(reportId)}]`;

/** True for a `report` row whose replacement is still stored. Mirrors `supersededSuffix`. */
export const reportIsSupersededSql = `EXISTS (
  SELECT 1 FROM report AS replacement
  WHERE replacement.tenant_id = report.tenant_id
    AND replacement.report_type = report.report_type
    AND replacement.reporter_email = report.reporter_email
    AND replacement.period_start = report.period_start
    AND replacement.period_end = report.period_end
    AND report.external_report_id =
      replacement.external_report_id || ' [superseded by report ' || replacement.id || ']'
)`;

/** Frees the identity and keeps the untrusted report, with its rows and raw message, to inspect. */
function supersedeCommand(tenantId: string, existingId: number, reportId: number): SqlCommand {
  return {
    sql: `UPDATE report
       SET external_report_id = external_report_id || ?
       WHERE tenant_id = ? AND id = ?
         AND authenticity_excluded_by_default = 1
         AND authenticity_effective_disposition = 'exclude'`,
    params: [supersededSuffix(reportId), tenantId, existingId],
  };
}

function duplicateAggregate(
  reportId: number,
  input: AggregateReportInput,
): AggregateReportWriteResult {
  return { status: "duplicate", reportId, detailRowCount: input.report.records.length };
}

async function findDuplicate(
  db: ReportDatabase,
  tenantId: string,
  fields: ReturnType<typeof requiredReportFields>,
): Promise<ExistingAggregate | null> {
  return db.first<ExistingAggregate>({
    sql: `SELECT id, r2_key, authenticity_provenance_source,
         authenticity_excluded_by_default, authenticity_effective_disposition
       FROM report
       WHERE tenant_id = ?
         AND report_type = 'dmarc-aggregate'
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
}

function requiredReportFields(report: ParsedAggregateReport) {
  const { reportMetadata, policyPublished } = report;
  if (
    reportMetadata.email === null ||
    reportMetadata.reportId === null ||
    reportMetadata.dateRange.begin === null ||
    reportMetadata.dateRange.end === null ||
    policyPublished.domain === null
  ) {
    invalidParsedReport(
      [
        reportMetadata.email === null ? "report_metadata.email" : null,
        reportMetadata.reportId === null ? "report_metadata.report_id" : null,
        reportMetadata.dateRange.begin === null ? "report_metadata.date_range.begin" : null,
        reportMetadata.dateRange.end === null ? "report_metadata.date_range.end" : null,
        policyPublished.domain === null ? "policy_published.domain" : null,
      ].filter((field): field is string => field !== null),
    );
  }
  const periodStart = reportMetadata.dateRange.begin;
  const periodEnd = reportMetadata.dateRange.end;
  if (
    !Number.isSafeInteger(periodStart) ||
    !Number.isSafeInteger(periodEnd) ||
    periodStart < 0 ||
    periodEnd < 0 ||
    periodStart > periodEnd
  ) {
    throw new MalformedInput("Aggregate report date range is invalid", "invalid-payload");
  }
  return {
    reporterOrg: reportMetadata.orgName,
    reporterEmail: reportMetadata.email,
    externalReportId: reportMetadata.reportId,
    policyDomain: policyPublished.domain,
    discoveryMethod:
      policyPublished.discoveryMethod === "psl" || policyPublished.discoveryMethod === "treewalk"
        ? policyPublished.discoveryMethod
        : null,
    periodStart,
    periodEnd,
  };
}

function requiredRowFields(record: ParsedAggregateReport["records"][number]) {
  const { row, identifiers } = record;
  if (
    row.sourceIp === null ||
    row.count === null ||
    row.policyEvaluated.disposition === null ||
    row.policyEvaluated.dkim === null ||
    row.policyEvaluated.spf === null ||
    identifiers.headerFrom === null
  ) {
    invalidParsedReport(
      [
        row.sourceIp === null ? "record.row.source_ip" : null,
        row.count === null ? "record.row.count" : null,
        row.policyEvaluated.disposition === null ? "record.row.policy_evaluated.disposition" : null,
        row.policyEvaluated.dkim === null ? "record.row.policy_evaluated.dkim" : null,
        row.policyEvaluated.spf === null ? "record.row.policy_evaluated.spf" : null,
        identifiers.headerFrom === null ? "record.identifiers.header_from" : null,
      ].filter((field): field is string => field !== null),
    );
  }
  if (!Number.isSafeInteger(row.count) || row.count < 0) {
    throw new MalformedInput("Aggregate report record count is invalid", "invalid-payload");
  }
  return {
    sourceIp: row.sourceIp,
    count: row.count,
    disposition: row.policyEvaluated.disposition,
    dkimEvaluated: row.policyEvaluated.dkim,
    spfEvaluated: row.policyEvaluated.spf,
    headerFrom: identifiers.headerFrom,
  };
}

function invalidParsedReport(missingFields: readonly string[]): never {
  throw new InternalFailure(
    `parsed aggregate report violates the storage contract: missing ${missingFields.join(", ")}`,
    "broken-invariant",
  );
}

function generateIntegerId(): number {
  const values = crypto.getRandomValues(new Uint32Array(2));
  const high = (values[0] ?? 0) & 0x1fffff;
  const low = values[1] ?? 0;
  const value = high * 0x1_0000_0000 + low;
  return value === 0 ? 1 : value;
}
