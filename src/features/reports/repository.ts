import { assertTenantScopedSql, type TenantDatabase } from '../../data/tenant';
import type { ReportType } from '../../shared/types';
import type {
  AlignmentObservation,
  FailureReportInput,
  FailureReportProjection,
  FailureReportsRepository,
  RawDkimResult,
  RawSpfResult,
  ReportArchiveReference,
  ReportBrowserItem,
  ReportBrowserQuery,
  ReportEvidence,
  ReportEvidenceRepository,
  ReportsFeatureRepository,
  SourceVolumeProjection,
  TriageBrowserItem,
} from './models';
import { projectFailureReport } from './projections';

const sourceVolumeSql = `
  WITH source_totals AS (
    SELECT
      d.tenant_id,
      d.source_ip,
      MAX(COALESCE(s.as_org, s.provider_key)) AS provider_name,
      SUM(d.count) AS total_messages,
      SUM(CASE
        WHEN lower(d.dkim_evaluated) = 'pass'
          OR lower(d.spf_evaluated) = 'pass'
        THEN d.count ELSE 0 END) AS pass_messages,
      SUM(CASE
        WHEN lower(d.dkim_evaluated) = 'fail'
          AND lower(d.spf_evaluated) = 'fail'
        THEN d.count ELSE 0 END) AS fail_messages,
      SUM(CASE
        WHEN lower(d.dkim_evaluated) != 'pass'
          AND lower(d.spf_evaluated) != 'pass'
          AND NOT (
            lower(d.dkim_evaluated) = 'fail'
            AND lower(d.spf_evaluated) = 'fail'
          )
        THEN d.count ELSE 0 END) AS unknown_messages
    FROM dmarc_row d
    INNER JOIN report r
      ON r.tenant_id = d.tenant_id AND r.id = d.report_id
    LEFT JOIN source s
      ON s.tenant_id = d.tenant_id AND s.ip = d.source_ip
    WHERE d.tenant_id = ? AND r.tenant_id = ? AND r.policy_domain = ?
    GROUP BY d.tenant_id, d.source_ip
  ), ranked AS (
    SELECT
      *,
      ROW_NUMBER() OVER (
        ORDER BY total_messages DESC, source_ip ASC
      ) AS source_rank,
      COUNT(*) OVER () AS source_count,
      SUM(total_messages) OVER () AS all_messages,
      SUM(pass_messages) OVER () AS all_pass_messages,
      SUM(fail_messages) OVER () AS all_fail_messages,
      SUM(unknown_messages) OVER () AS all_unknown_messages
    FROM source_totals
  )
  SELECT * FROM ranked
  WHERE source_rank <= ?
  ORDER BY source_rank
`;

const alignmentRowsSql = `
  SELECT
    d.tenant_id, d.id, d.source_ip, d.count, d.header_from,
    d.dkim_evaluated, d.spf_evaluated
  FROM dmarc_row d
  INNER JOIN report r
    ON r.tenant_id = d.tenant_id AND r.id = d.report_id
  WHERE d.tenant_id = ? AND r.tenant_id = ? AND r.policy_domain = ?
  ORDER BY r.period_end DESC, d.count DESC, d.id DESC
  LIMIT ?
`;

const triageBrowserSql = `
  SELECT
    tenant_id, id, r2_key, report_type_hint, detected_report_type, kind,
    received_at, error_code, error_detail, reprocess_status
  FROM ingest_triage
  WHERE tenant_id = ? AND reprocess_status != 'resolved'
  ORDER BY last_seen_at DESC, id DESC
  LIMIT ?
`;

const reportArchiveSql = `
  SELECT tenant_id, id, report_type, r2_key
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

const reportEvidenceSql = `
  SELECT
    tenant_id, id, report_type, r2_key, received_at, schema_generation,
    raw_size, sha256, authenticity_envelope_from,
    authenticity_spf_aligned, authenticity_dkim_aligned,
    authenticity_assessed_at, authenticity_detail
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

function failureReportSelect(options: {
  readonly targetCteSql?: string;
  readonly aggregateJoinSql?: string;
  readonly aggregateScopeSql?: string;
}): string {
  return `
  WITH ${options.targetCteSql ?? ''}aggregate_report_sources AS (
    SELECT
      d.tenant_id,
      lower(r.policy_domain) AS policy_domain,
      d.source_ip,
      r.id AS aggregate_report_id,
      r.received_at,
      SUM(d.count) AS aggregate_message_count
    FROM dmarc_row d
    INNER JOIN report r
      ON r.tenant_id = d.tenant_id AND r.id = d.report_id
    ${options.aggregateJoinSql ?? ''}
    WHERE d.tenant_id = ? AND r.tenant_id = ?
      AND r.report_type = 'dmarc-aggregate'
      ${options.aggregateScopeSql ?? ''}
    GROUP BY
      d.tenant_id, lower(r.policy_domain), d.source_ip, r.id, r.received_at
  ), aggregate_sources AS (
    SELECT
      tenant_id, policy_domain, source_ip,
      aggregate_report_id, aggregate_message_count
    FROM (
      SELECT
        aggregate_report_sources.*,
        ROW_NUMBER() OVER (
          PARTITION BY tenant_id, policy_domain, source_ip
          ORDER BY received_at DESC, aggregate_report_id DESC
        ) AS report_rank
      FROM aggregate_report_sources
    ) ranked_aggregate_sources
    WHERE report_rank = 1
  )
  SELECT
    f.tenant_id, f.report_id, r.received_at, f.feedback_type,
    f.auth_failure, f.identity_alignment, f.delivery_result,
    f.reported_domain, f.source_ip, f.arrival_date,
    f.original_envelope_id, f.original_mail_from_domain,
    f.original_rcpt_to_domain, f.dkim_domain, f.dkim_selector,
    f.dkim_identity_domain, f.spf_dns, f.schema_generation,
    a.aggregate_report_id, a.aggregate_message_count
  FROM dmarc_failure_report f
  INNER JOIN report r
    ON r.tenant_id = f.tenant_id AND r.id = f.report_id
  LEFT JOIN aggregate_sources a
    ON a.tenant_id = f.tenant_id
    AND a.policy_domain = lower(COALESCE(f.reported_domain, r.policy_domain))
    AND a.source_ip = f.source_ip
`;
}

export function createD1ReportsFeatureRepository(
  database: TenantDatabase,
): ReportsFeatureRepository &
  ReportEvidenceRepository &
  FailureReportsRepository {
  return {
    async getSourceVolume(tenantId, policyDomain, maxRows) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const limit = requiredLimit(maxRows);
      const result = await query(
        database,
        tenant,
        sourceVolumeSql,
        tenant,
        domain,
        limit,
      );
      return sourceVolumeFromRows(result.results, tenant);
    },

    async listAlignmentObservations(tenantId, policyDomain, limit) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const pageSize = requiredLimit(limit);
      const result = await query(
        database,
        tenant,
        alignmentRowsSql,
        tenant,
        domain,
        pageSize,
      );
      const baseRows = result.results.map((row) =>
        alignmentBaseFromRow(row, tenant),
      );
      if (baseRows.length === 0) return [];

      const ids = baseRows.map(({ id }) => id);
      const placeholders = ids.map(() => '?').join(', ');
      const dkimResult = await query(
        database,
        tenant,
        `SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
         FROM dmarc_auth_dkim
         WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
         ORDER BY dmarc_row_id, domain, selector`,
        ...ids,
      );
      const spfResult = await query(
        database,
        tenant,
        `SELECT tenant_id, dmarc_row_id, domain, scope, result
         FROM dmarc_auth_spf
         WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
         ORDER BY dmarc_row_id, domain, scope`,
        ...ids,
      );
      const dkimByRow = collectDkim(dkimResult.results, tenant, ids);
      const spfByRow = collectSpf(spfResult.results, tenant, ids);
      return baseRows.map((row) => ({
        ...row,
        rawDkim: dkimByRow.get(row.id) ?? [],
        rawSpf: spfByRow.get(row.id) ?? [],
      }));
    },

    async listReportBrowserItems(tenantId, filters) {
      const tenant = requiredTenantId(tenantId);
      const browserQuery = buildReportBrowserQuery(filters);
      const result = await query(
        database,
        tenant,
        browserQuery.sql,
        ...browserQuery.values,
      );
      const baseRows = result.results.map((row) =>
        reportBrowserBaseFromRow(row, tenant),
      );
      if (baseRows.length === 0) return [];
      const warnings = await listWarnings(
        database,
        tenant,
        baseRows.map(({ item }) => item.id),
      );
      return baseRows.map(({ item, evidenceRecorded }) => ({
        ...item,
        warnings: warningState(warnings.get(item.id) ?? [], evidenceRecorded),
      }));
    },

    async listTriageBrowserItems(tenantId, limit) {
      const tenant = requiredTenantId(tenantId);
      const result = await query(
        database,
        tenant,
        triageBrowserSql,
        requiredLimit(limit),
      );
      return result.results.map((row) => triageBrowserFromRow(row, tenant));
    },

    async findReportArchiveReference(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      if (!Number.isSafeInteger(reportId) || reportId < 1) {
        throw new Error('reportId must be a positive safe integer');
      }
      assertTenantScopedSql(reportArchiveSql);
      const row = await database
        .prepare(reportArchiveSql)
        .bind(tenant, reportId)
        .first();
      return row === null ? null : archiveReferenceFromRow(row, tenant);
    },

    async findReportEvidence(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      requiredReportId(reportId);
      assertTenantScopedSql(reportEvidenceSql);
      const row = await database
        .prepare(reportEvidenceSql)
        .bind(tenant, reportId)
        .first();
      if (row === null) return null;
      const evidence = evidenceFromRow(row, tenant);
      if (evidence === null) return null;
      const warnings = await listWarnings(database, tenant, [reportId]);
      return { ...evidence, warnings: warnings.get(reportId) ?? [] };
    },

    async listFailureReports(tenantId, policyDomain, limit) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const sql = `${failureReportSelect({
        aggregateScopeSql: 'AND lower(r.policy_domain) = ?',
      })}
         WHERE f.tenant_id = ?
           AND lower(COALESCE(f.reported_domain, r.policy_domain)) = ?
         ORDER BY r.received_at DESC, f.report_id DESC
         LIMIT ?`;
      assertFailureReportOuterTenantScoped(sql);
      const result = await query(
        database,
        tenant,
        sql,
        tenant,
        domain,
        tenant,
        domain,
        requiredLimit(limit),
      );
      return result.results.map((row) => failureReportFromRow(row, tenant));
    },

    async findFailureReport(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      const id = requiredReportId(reportId);
      const sql = `${failureReportSelect({
        targetCteSql: `target_failure AS (
          SELECT
            f.tenant_id,
            lower(COALESCE(f.reported_domain, r.policy_domain)) AS policy_domain,
            f.source_ip
          FROM dmarc_failure_report f
          INNER JOIN report r
            ON r.tenant_id = f.tenant_id AND r.id = f.report_id
          WHERE f.tenant_id = ? AND f.report_id = ?
        ), `,
        aggregateJoinSql: `INNER JOIN target_failure target
          ON target.tenant_id = d.tenant_id
          AND target.policy_domain = lower(r.policy_domain)
          AND target.source_ip = d.source_ip`,
      })}
         WHERE f.tenant_id = ? AND f.report_id = ?
         LIMIT 1`;
      assertFailureReportOuterTenantScoped(sql);
      const result = await query(
        database,
        tenant,
        sql,
        id,
        tenant,
        tenant,
        tenant,
        id,
      );
      const row = result.results[0];
      return row === undefined ? null : failureReportFromRow(row, tenant);
    },
  };
}

function assertFailureReportOuterTenantScoped(sql: string): void {
  const outerFrom = sql
    .toLowerCase()
    .lastIndexOf('from dmarc_failure_report f');
  if (outerFrom < 0) {
    throw new Error('Failure report query is missing its outer report source');
  }
  assertTenantScopedSql(sql.slice(outerFrom));
}

function buildReportBrowserQuery(filters: ReportBrowserQuery): {
  readonly sql: string;
  readonly values: readonly unknown[];
} {
  const predicates = ['tenant_id = ?', 'policy_domain = ?'];
  const values: unknown[] = [requiredPolicyDomain(filters.policyDomain)];
  const reporter = filters.reporter?.trim().toLowerCase();
  if (reporter !== undefined && reporter.length > 0) {
    predicates.push("lower(COALESCE(reporter_org, '')) LIKE ? ESCAPE '~'");
    values.push(`%${escapeLike(reporter)}%`);
  }
  if (filters.reportType !== undefined) {
    if (!isReportType(filters.reportType)) {
      throw new Error('reportType is invalid');
    }
    predicates.push('report_type = ?');
    values.push(filters.reportType);
  }
  const periodStart = optionalEpoch(filters.periodStart, 'periodStart');
  const periodEnd = optionalEpoch(filters.periodEnd, 'periodEnd');
  if (
    periodStart !== undefined &&
    periodEnd !== undefined &&
    periodStart > periodEnd
  ) {
    throw new Error('periodStart must not be after periodEnd');
  }
  if (periodStart !== undefined) {
    predicates.push('period_end >= ?');
    values.push(periodStart);
  }
  if (periodEnd !== undefined) {
    predicates.push('period_start <= ?');
    values.push(periodEnd);
  }
  values.push(requiredLimit(filters.limit));
  return {
    sql: `
      SELECT
        tenant_id, id, report_type, reporter_org, policy_domain,
        period_start, period_end, received_at, record_count, r2_key,
        schema_generation, raw_size, sha256, authenticity_envelope_from,
        authenticity_spf_aligned, authenticity_dkim_aligned,
        authenticity_assessed_at, authenticity_detail
      FROM report
      WHERE ${predicates.join(' AND ')}
      ORDER BY received_at DESC, id DESC
      LIMIT ?
    `,
    values,
  };
}

function optionalEpoch(value: number | undefined, field: string) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function failureReportFromRow(
  value: unknown,
  tenantId: string,
): FailureReportProjection {
  const row = tenantRow(value, tenantId, 'Failure report');
  const sourceIp = nullableStringField(row, 'source_ip');
  const aggregateReportId = nullablePositiveInteger(row, 'aggregate_report_id');
  const aggregateMessageCount = nullableNonNegativeInteger(
    row,
    'aggregate_message_count',
  );
  if ((aggregateReportId === null) !== (aggregateMessageCount === null)) {
    throw new Error('Failure report correlation was partially populated');
  }
  if (aggregateReportId !== null && sourceIp === null) {
    throw new Error('Failure report correlation has no source address');
  }
  const input: FailureReportInput = {
    id: positiveInteger(row, 'report_id'),
    receivedAt: stringField(row, 'received_at'),
    feedbackType: stringField(row, 'feedback_type'),
    authFailure: jsonStringArray(row, 'auth_failure'),
    identityAlignment: nullableStringField(row, 'identity_alignment'),
    deliveryResult: nullableStringField(row, 'delivery_result'),
    reportedDomain: safeNullableDomain(row, 'reported_domain'),
    sourceIp,
    arrivalDate: nullableStringField(row, 'arrival_date'),
    originalEnvelopeId: nullableStringField(row, 'original_envelope_id'),
    originalMailFromDomain: safeNullableDomain(
      row,
      'original_mail_from_domain',
    ),
    originalRcptToDomain: safeNullableDomain(row, 'original_rcpt_to_domain'),
    dkimDomain: safeNullableDomain(row, 'dkim_domain'),
    dkimSelector: nullableStringField(row, 'dkim_selector'),
    dkimIdentityDomain: safeNullableDomain(row, 'dkim_identity_domain'),
    spfDns: nullableStringField(row, 'spf_dns'),
    schemaGeneration: stringField(row, 'schema_generation'),
    aggregateCorrelation:
      aggregateReportId === null || aggregateMessageCount === null
        ? {
            state: 'not-found',
            detail: 'No aggregate report matched this source and domain.',
          }
        : {
            state: 'matched',
            reportId: aggregateReportId,
            sourceIp: sourceIp ?? '',
            messageCount: aggregateMessageCount,
          },
  };
  return projectFailureReport(input);
}

function jsonStringArray(
  row: Record<string, unknown>,
  field: string,
): readonly string[] {
  const encoded = stringField(row, field);
  let value: unknown;
  try {
    value = JSON.parse(encoded) as unknown;
  } catch {
    throw new Error(`Invalid ${field}`);
  }
  if (!isStringArray(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown): item is string =>
        typeof item === 'string' && item.length > 0,
    )
  );
}

function safeNullableDomain(
  row: Record<string, unknown>,
  field: string,
): string | null {
  const value = nullableStringField(row, field);
  if (value !== null && /[\s@<>]/u.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function escapeLike(value: string): string {
  return value.replace(/[~%_]/gu, (character) => `~${character}`);
}

function sourceVolumeFromRows(
  values: readonly unknown[],
  tenantId: string,
): SourceVolumeProjection {
  const rows = values.map((value) => sourceVolumeRow(value, tenantId));
  if (rows.length === 0) return { rows: [], longTail: null };
  const first = rows[0];
  if (first === undefined) return { rows: [], longTail: null };
  const visibleMessages = rows.reduce(
    (total, row) => total + row.view.totalMessages,
    0,
  );
  const visiblePass = rows.reduce(
    (total, row) => total + row.view.passMessages,
    0,
  );
  const visibleFail = rows.reduce(
    (total, row) => total + row.view.failMessages,
    0,
  );
  const visibleUnknown = rows.reduce(
    (total, row) => total + row.view.unknownMessages,
    0,
  );
  const hiddenSourceCount = first.sourceCount - rows.length;
  if (
    hiddenSourceCount < 0 ||
    first.allPassMessages + first.allFailMessages + first.allUnknownMessages !==
      first.allMessages ||
    visibleMessages > first.allMessages ||
    visiblePass > first.allPassMessages ||
    visibleFail > first.allFailMessages ||
    visibleUnknown > first.allUnknownMessages ||
    rows.some(
      (row) =>
        row.sourceCount !== first.sourceCount ||
        row.allMessages !== first.allMessages ||
        row.allPassMessages !== first.allPassMessages ||
        row.allFailMessages !== first.allFailMessages ||
        row.allUnknownMessages !== first.allUnknownMessages,
    )
  ) {
    throw new Error('Source volume query returned inconsistent window totals');
  }
  return {
    rows: rows.map(({ view }) => view),
    longTail:
      hiddenSourceCount <= 0
        ? null
        : {
            sourceCount: hiddenSourceCount,
            totalMessages: first.allMessages - visibleMessages,
            passMessages: first.allPassMessages - visiblePass,
            failMessages: first.allFailMessages - visibleFail,
            unknownMessages: first.allUnknownMessages - visibleUnknown,
          },
  };
}

function sourceVolumeRow(value: unknown, tenantId: string) {
  const row = tenantRow(value, tenantId, 'Source volume');
  const sourceIp = stringField(row, 'source_ip');
  const providerName = nullableStringField(row, 'provider_name');
  const totalMessages = nonNegativeInteger(row, 'total_messages');
  const passMessages = nonNegativeInteger(row, 'pass_messages');
  const failMessages = nonNegativeInteger(row, 'fail_messages');
  const unknownMessages = nonNegativeInteger(row, 'unknown_messages');
  const sourceCount = nonNegativeInteger(row, 'source_count');
  const allMessages = nonNegativeInteger(row, 'all_messages');
  const allPassMessages = nonNegativeInteger(row, 'all_pass_messages');
  const allFailMessages = nonNegativeInteger(row, 'all_fail_messages');
  const allUnknownMessages = nonNegativeInteger(row, 'all_unknown_messages');
  nonNegativeInteger(row, 'source_rank');
  if (passMessages + failMessages + unknownMessages !== totalMessages) {
    throw new Error('Source volume query returned inconsistent totals');
  }
  return {
    view: {
      sourceIp,
      providerName,
      totalMessages,
      passMessages,
      failMessages,
      unknownMessages,
      alignedPassRate:
        passMessages + failMessages === 0
          ? null
          : (passMessages / (passMessages + failMessages)) * 100,
      sourceHref: null,
    },
    sourceCount,
    allMessages,
    allPassMessages,
    allFailMessages,
    allUnknownMessages,
  };
}

function alignmentBaseFromRow(
  value: unknown,
  tenantId: string,
): Omit<AlignmentObservation, 'rawDkim' | 'rawSpf'> {
  const row = tenantRow(value, tenantId, 'Alignment');
  return {
    id: positiveInteger(row, 'id'),
    sourceIp: stringField(row, 'source_ip'),
    count: nonNegativeInteger(row, 'count'),
    headerFrom: stringField(row, 'header_from'),
    dkimEvaluated: stringField(row, 'dkim_evaluated'),
    spfEvaluated: stringField(row, 'spf_evaluated'),
  };
}

function collectDkim(
  values: readonly unknown[],
  tenantId: string,
  allowedIds: readonly number[],
): ReadonlyMap<number, readonly RawDkimResult[]> {
  const result = new Map<number, RawDkimResult[]>();
  for (const value of values) {
    const row = tenantRow(value, tenantId, 'DKIM authentication');
    const id = positiveInteger(row, 'dmarc_row_id');
    if (!allowedIds.includes(id))
      throw new Error('DKIM row crossed its parent boundary');
    const current = result.get(id) ?? [];
    current.push({
      domain: nullableStringField(row, 'domain'),
      selector: nullableStringField(row, 'selector'),
      result: stringField(row, 'result'),
      humanResult: nullableStringField(row, 'human_result'),
    });
    result.set(id, current);
  }
  return result;
}

function collectSpf(
  values: readonly unknown[],
  tenantId: string,
  allowedIds: readonly number[],
): ReadonlyMap<number, readonly RawSpfResult[]> {
  const result = new Map<number, RawSpfResult[]>();
  for (const value of values) {
    const row = tenantRow(value, tenantId, 'SPF authentication');
    const id = positiveInteger(row, 'dmarc_row_id');
    if (!allowedIds.includes(id))
      throw new Error('SPF row crossed its parent boundary');
    const current = result.get(id) ?? [];
    current.push({
      domain: nullableStringField(row, 'domain'),
      scope: stringField(row, 'scope'),
      result: stringField(row, 'result'),
    });
    result.set(id, current);
  }
  return result;
}

function reportBrowserBaseFromRow(
  value: unknown,
  tenantId: string,
): { readonly item: ReportBrowserItem; readonly evidenceRecorded: boolean } {
  const row = tenantRow(value, tenantId, 'Report browser');
  const reportType = reportTypeField(row, 'report_type');
  const id = positiveInteger(row, 'id');
  const rawSize = nullableNonNegativeInteger(row, 'raw_size');
  const evidenceRecorded = rawSize !== null;
  const authenticity = authenticityViewFromRow(row, evidenceRecorded);
  return {
    item: {
      id,
      reportType,
      reporterName: nullableStringField(row, 'reporter_org'),
      policyDomain: stringField(row, 'policy_domain'),
      periodStart: nonNegativeInteger(row, 'period_start'),
      periodEnd: nonNegativeInteger(row, 'period_end'),
      receivedAt: stringField(row, 'received_at'),
      recordCount: nonNegativeInteger(row, 'record_count'),
      warnings: warningState([], evidenceRecorded),
      authenticity,
      archive: {
        state: 'available',
        objectKey: stringField(row, 'r2_key'),
        downloadHref: `/api/v1/reports/${String(id)}/raw`,
        detail:
          'Archived bytes are available through the authenticated download.',
      },
    },
    evidenceRecorded,
  };
}

async function listWarnings(
  database: TenantDatabase,
  tenantId: string,
  reportIds: readonly number[],
): Promise<
  ReadonlyMap<
    number,
    readonly { code: string; path: string | null; message: string }[]
  >
> {
  if (reportIds.length === 0) return new Map();
  const placeholders = reportIds.map(() => '?').join(', ');
  const result = await query(
    database,
    tenantId,
    `SELECT tenant_id, report_id, warning_index, code, path, message
     FROM report_warning
     WHERE tenant_id = ? AND report_id IN (${placeholders})
     ORDER BY report_id, warning_index`,
    ...reportIds,
  );
  const byReport = new Map<
    number,
    { code: string; path: string | null; message: string }[]
  >();
  for (const value of result.results) {
    const row = tenantRow(value, tenantId, 'Report warning');
    const reportId = positiveInteger(row, 'report_id');
    if (!reportIds.includes(reportId)) {
      throw new Error('Report warning crossed its parent boundary');
    }
    nonNegativeInteger(row, 'warning_index');
    const current = byReport.get(reportId) ?? [];
    current.push({
      code: stringField(row, 'code'),
      path: nullableStringField(row, 'path'),
      message: stringField(row, 'message'),
    });
    byReport.set(reportId, current);
  }
  return byReport;
}

function warningState(
  warnings: readonly { code: string; path: string | null; message: string }[],
  evidenceRecorded: boolean,
): ReportBrowserItem['warnings'] {
  if (!evidenceRecorded) {
    return {
      state: 'unavailable',
      items: [],
      detail:
        'This report predates stored parser evidence, so an empty warning set is unknown.',
    };
  }
  return warnings.length === 0
    ? { state: 'none', items: [] }
    : { state: 'recorded', items: warnings };
}

function authenticityViewFromRow(
  row: Record<string, unknown>,
  evidenceRecorded: boolean,
): ReportBrowserItem['authenticity'] {
  if (!evidenceRecorded) {
    return {
      state: 'unknown',
      label: 'Not recorded',
      detail: 'This report predates stored receipt-time authenticity evidence.',
    };
  }
  const spfAligned = nullableBooleanInteger(row, 'authenticity_spf_aligned');
  const dkimAligned = nullableBooleanInteger(row, 'authenticity_dkim_aligned');
  const assessedAt = nullableStringField(row, 'authenticity_assessed_at');
  const detail = nullableStringField(row, 'authenticity_detail');
  if (spfAligned === null && dkimAligned === null && assessedAt === null) {
    return {
      state: 'unknown',
      label: 'Not evaluated at receipt',
      detail:
        detail ??
        'SPF and DKIM alignment were not evaluated when this report arrived.',
    };
  }
  return {
    state: 'unknown',
    label: 'Observed at receipt',
    detail:
      detail ??
      `Receipt-time alignment: SPF ${alignmentWord(spfAligned)}, DKIM ${alignmentWord(dkimAligned)}.`,
  };
}

function evidenceFromRow(
  value: unknown,
  tenantId: string,
): Omit<ReportEvidence, 'warnings'> | null {
  const row = tenantRow(value, tenantId, 'Report evidence');
  const rawSize = nullableNonNegativeInteger(row, 'raw_size');
  const sha256 = nullableStringField(row, 'sha256');
  const envelopeFrom = nullableStringField(row, 'authenticity_envelope_from');
  if (rawSize === null || sha256 === null || envelopeFrom === null) return null;
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error('Invalid sha256');
  return {
    reportId: positiveInteger(row, 'id'),
    objectKey: stringField(row, 'r2_key'),
    receivedAt: stringField(row, 'received_at'),
    rawSize,
    sha256,
    detectedFormat: reportTypeField(row, 'report_type'),
    schemaGeneration: stringField(row, 'schema_generation'),
    authenticity: {
      envelopeFrom,
      spfAligned: nullableBooleanInteger(row, 'authenticity_spf_aligned'),
      dkimAligned: nullableBooleanInteger(row, 'authenticity_dkim_aligned'),
      assessedAt: nullableStringField(row, 'authenticity_assessed_at'),
      detail: nullableStringField(row, 'authenticity_detail'),
    },
  };
}

function alignmentWord(value: boolean | null): string {
  return value === null ? 'not evaluated' : value ? 'aligned' : 'not aligned';
}

function triageBrowserFromRow(
  value: unknown,
  tenantId: string,
): TriageBrowserItem {
  const row = tenantRow(value, tenantId, 'Triage browser');
  const kind = stringField(row, 'kind');
  const reprocessStatus = stringField(row, 'reprocess_status');
  if (!isTriageKind(kind) || !isReprocessStatus(reprocessStatus)) {
    throw new Error('Triage browser query returned an invalid row');
  }
  return {
    id: positiveInteger(row, 'id'),
    objectKey: stringField(row, 'r2_key'),
    reportTypeHint: reportTypeField(row, 'report_type_hint'),
    detectedReportType: nullableReportTypeField(row, 'detected_report_type'),
    kind,
    receivedAt: stringField(row, 'received_at'),
    errorCode: stringField(row, 'error_code'),
    errorDetail: stringField(row, 'error_detail'),
    reprocessStatus,
  };
}

function archiveReferenceFromRow(
  value: unknown,
  tenantId: string,
): ReportArchiveReference {
  const row = tenantRow(value, tenantId, 'Report archive');
  return {
    reportId: positiveInteger(row, 'id'),
    reportType: reportTypeField(row, 'report_type'),
    r2Key: stringField(row, 'r2_key'),
  };
}

async function query(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  ...values: unknown[]
): Promise<{ results: unknown[] }> {
  assertTenantScopedSql(sql);
  return database
    .prepare(sql)
    .bind(tenantId, ...values)
    .all();
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId.length === 0) throw new Error('tenantId is required');
  return tenantId;
}

function requiredPolicyDomain(value: string): string {
  const policyDomain = value.trim().toLowerCase();
  if (policyDomain.length === 0) throw new Error('policyDomain is required');
  return policyDomain;
}

function requiredLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error('limit must be a safe integer from 1 through 100');
  }
  return value;
}

function tenantRow(
  value: unknown,
  tenantId: string,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error(`${label} query crossed its tenant boundary`);
  }
  return value;
}

function stringField(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') throw new Error(`Invalid ${field}`);
  return value;
}

function nullableStringField(
  row: Record<string, unknown>,
  field: string,
): string | null {
  const value = row[field];
  if (value !== null && typeof value !== 'string') {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function positiveInteger(row: Record<string, unknown>, field: string): number {
  const value = nonNegativeInteger(row, field);
  if (value < 1) throw new Error(`Invalid ${field}`);
  return value;
}

function nullablePositiveInteger(
  row: Record<string, unknown>,
  field: string,
): number | null {
  return row[field] === null ? null : positiveInteger(row, field);
}

function requiredReportId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('reportId must be a positive safe integer');
  }
  return value;
}

function nullableNonNegativeInteger(
  row: Record<string, unknown>,
  field: string,
): number | null {
  return row[field] === null ? null : nonNegativeInteger(row, field);
}

function nullableBooleanInteger(
  row: Record<string, unknown>,
  field: string,
): boolean | null {
  const value = row[field];
  if (value === null) return null;
  if (value !== 0 && value !== 1) throw new Error(`Invalid ${field}`);
  return value === 1;
}

function nonNegativeInteger(
  row: Record<string, unknown>,
  field: string,
): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function reportTypeField(
  row: Record<string, unknown>,
  field: string,
): ReportType {
  const value = row[field];
  if (!isReportType(value)) throw new Error(`Invalid ${field}`);
  return value;
}

function nullableReportTypeField(
  row: Record<string, unknown>,
  field: string,
): ReportType | null {
  const value = row[field];
  if (value !== null && !isReportType(value))
    throw new Error(`Invalid ${field}`);
  return value;
}

function isReportType(value: unknown): value is ReportType {
  return (
    value === 'dmarc-aggregate' ||
    value === 'dmarc-failure' ||
    value === 'tlsrpt' ||
    value === 'unknown'
  );
}

function isTriageKind(value: string): value is TriageBrowserItem['kind'] {
  return (
    value === 'unknown' ||
    value === 'malformed' ||
    value === 'unmonitored' ||
    value === 'unsupported' ||
    value === 'archive-missing' ||
    value === 'rollup-overflow' ||
    value === 'rollup-failed' ||
    value === 'dead-letter'
  );
}

function isReprocessStatus(
  value: string,
): value is TriageBrowserItem['reprocessStatus'] {
  return (
    value === 'pending' ||
    value === 'requested' ||
    value === 'processing' ||
    value === 'resolved'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
