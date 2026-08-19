import type { ParsedAggregateReport } from '../ingest/parse';
import { MalformedInput } from '../shared/errors';
import type { ParseWarning, SchemaGeneration } from '../shared/types';
import type { RollupPoint } from './analytics';

export interface AggregateReportInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly receivedAt: string;
  readonly schemaGeneration: SchemaGeneration;
  readonly rawSize: number;
  readonly sha256: string;
  readonly envelopeFrom: string;
  readonly warnings: readonly ParseWarning[];
  readonly report: ParsedAggregateReport;
}

export interface ReportWriterOptions {
  readonly idGenerator?: () => number;
  readonly providerKeys?: ReadonlyMap<string, string>;
}

export interface SqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ReportDatabase {
  first<T>(command: SqlCommand): Promise<T | null>;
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
    async batch(commands: readonly SqlCommand[]): Promise<void> {
      await db.batch(
        commands.map((command) =>
          db.prepare(command.sql).bind(...command.params),
        ),
      );
    },
  };
}

export interface StoredAggregateReport {
  readonly status: 'stored';
  readonly reportId: number;
  readonly detailRowCount: number;
  readonly rollups: readonly RollupPoint[];
}

export interface UnmonitoredAggregateReport {
  readonly status: 'unmonitored';
  readonly policyDomain: string;
}

export interface DuplicateAggregateReport {
  readonly status: 'duplicate';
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
    authenticity_envelope_from
  ) VALUES (?, ?, 'dmarc-aggregate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const insertWarningSql = `
  INSERT INTO report_warning (
    tenant_id, report_id, warning_index, code, path, message
  ) VALUES (?, ?, ?, ?, ?, ?)
`;

const insertDmarcRowSql = `
  INSERT INTO dmarc_row (
    id, tenant_id, report_id, source_ip, count, disposition,
    dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const insertDkimSql = `
  INSERT INTO dmarc_auth_dkim (
    tenant_id, dmarc_row_id, domain, selector, result, human_result
  ) VALUES (?, ?, ?, ?, ?, ?)
`;

const insertSpfSql = `
  INSERT INTO dmarc_auth_spf (
    tenant_id, dmarc_row_id, domain, scope, result
  ) VALUES (?, ?, ?, ?, ?)
`;

const insertOverrideSql = `
  INSERT INTO dmarc_override (
    tenant_id, dmarc_row_id, reason_type, comment
  ) VALUES (?, ?, ?, ?)
`;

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
    return { status: 'unmonitored', policyDomain: fields.policyDomain };
  }

  const duplicate = await findDuplicate(db, input.tenantId, fields);
  if (duplicate !== null) {
    return {
      status: 'duplicate',
      reportId: duplicate.id,
      detailRowCount: input.report.records.length,
    };
  }

  const nextId = options.idGenerator ?? generateIntegerId;
  const reportId = nextId();
  const rollups: RollupPoint[] = [];
  const statements: SqlCommand[] = [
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
      ],
    },
  ];

  for (const [warningIndex, warning] of input.warnings.entries()) {
    statements.push({
      sql: insertWarningSql,
      params: [
        input.tenantId,
        reportId,
        warningIndex,
        warning.code,
        warning.path,
        warning.message,
      ],
    });
  }

  for (const record of input.report.records) {
    const row = requiredRowFields(record);
    rollups.push({
      tenantId: input.tenantId,
      reportType: 'dmarc-aggregate',
      policyDomain: fields.policyDomain,
      sourceIp: row.sourceIp,
      disposition: row.disposition,
      dkimEvaluated: row.dkimEvaluated,
      spfEvaluated: row.spfEvaluated,
      reporterOrg: fields.reporterOrg ?? '',
      providerKey: options.providerKeys?.get(row.sourceIp) ?? '',
      messageCount: row.count,
    });
    const rowId = nextId();
    statements.push({
      sql: insertDmarcRowSql,
      params: [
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
      ],
    });
    for (const dkim of record.authResults.dkim) {
      if (dkim.domain === null || dkim.result === null) invalidParsedReport();
      statements.push({
        sql: insertDkimSql,
        params: [
          input.tenantId,
          rowId,
          dkim.domain,
          dkim.selector,
          dkim.result,
          dkim.humanResult,
        ],
      });
    }
    for (const spf of record.authResults.spf) {
      if (spf.domain === null || spf.result === null) {
        invalidParsedReport();
      }
      statements.push({
        sql: insertSpfSql,
        params: [
          input.tenantId,
          rowId,
          spf.domain,
          spf.scope ?? 'mfrom',
          spf.result,
        ],
      });
    }
    for (const reason of record.row.policyEvaluated.reasons) {
      if (reason.type === null) invalidParsedReport();
      statements.push({
        sql: insertOverrideSql,
        params: [input.tenantId, rowId, reason.type, reason.comment],
      });
    }
  }

  try {
    await db.batch(statements);
  } catch (error: unknown) {
    const concurrentDuplicate = await findDuplicate(db, input.tenantId, fields);
    if (concurrentDuplicate !== null) {
      return {
        status: 'duplicate',
        reportId: concurrentDuplicate.id,
        detailRowCount: input.report.records.length,
      };
    }
    throw error;
  }
  return {
    status: 'stored',
    reportId,
    detailRowCount: input.report.records.length,
    rollups,
  };
}

function validateEvidenceInput(input: AggregateReportInput): void {
  if (
    !Number.isSafeInteger(input.rawSize) ||
    input.rawSize < 0 ||
    !/^[0-9a-f]{64}$/u.test(input.sha256)
  ) {
    throw new MalformedInput(
      'Aggregate report evidence is invalid',
      'invalid-payload',
    );
  }
}

async function findDuplicate(
  db: ReportDatabase,
  tenantId: string,
  fields: ReturnType<typeof requiredReportFields>,
): Promise<{ id: number } | null> {
  return db.first<{ id: number }>({
    sql: `SELECT id FROM report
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
    return invalidParsedReport();
  }
  return {
    reporterOrg: reportMetadata.orgName,
    reporterEmail: reportMetadata.email,
    externalReportId: reportMetadata.reportId,
    policyDomain: policyPublished.domain,
    discoveryMethod:
      policyPublished.discoveryMethod === 'psl' ||
      policyPublished.discoveryMethod === 'treewalk'
        ? policyPublished.discoveryMethod
        : null,
    periodStart: reportMetadata.dateRange.begin,
    periodEnd: reportMetadata.dateRange.end,
  };
}

function requiredRowFields(record: ParsedAggregateReport['records'][number]) {
  const { row, identifiers } = record;
  if (
    row.sourceIp === null ||
    row.count === null ||
    row.policyEvaluated.disposition === null ||
    row.policyEvaluated.dkim === null ||
    row.policyEvaluated.spf === null ||
    identifiers.headerFrom === null
  ) {
    return invalidParsedReport();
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

function invalidParsedReport(): never {
  throw new MalformedInput(
    'parsed aggregate report is missing a required storage field',
    'invalid-payload',
  );
}

function generateIntegerId(): number {
  const values = crypto.getRandomValues(new Uint32Array(2));
  const high = (values[0] ?? 0) & 0x1fffff;
  const low = values[1] ?? 0;
  const value = high * 0x1_0000_0000 + low;
  return value === 0 ? 1 : value;
}
