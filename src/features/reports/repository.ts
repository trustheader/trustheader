import { chunkArray } from "../../api/d1-chunks";
import type { ReportAuthenticityOverrideStore } from "../../api/report-authenticity";
import { latestReportOverrideCte } from "../../data/latest-report-override";
import {
  addMessages,
  boundedMessageCount,
  messageCountSql,
  messageTotalSql,
} from "../../data/message-counts";
import { assertTenantScopedSql, type TenantDatabase } from "../../data/tenant";
import type {
  ReportAuthenticationProvenance,
  ReportAuthenticityOverride,
  ReportAuthenticityReason,
  ReportInclusionMessageCounts,
  ReportInclusionOrigin,
  ReportType,
} from "../../shared/types";
import { createD1ReportAuthenticityOverrideStore } from "../../storage/report-authenticity";
import type {
  AlignmentObservation,
  EvidenceAvailability,
  FailureReportInput,
  FailureReportProjection,
  FailureReportsRepository,
  RawDkimResult,
  RawSpfResult,
  ReportArchiveReference,
  ReportBrowserItem,
  ReportBrowserQuery,
  ReportEvidence,
  ReportEvidenceFilters,
  ReportEvidenceRepository,
  ReportImportStatus,
  ReportImportStatusReceipt,
  ReportImportStatusReport,
  ReportImportStatusTriageItem,
  ReportsFeatureRepository,
  SourceVolumeProjection,
  TriageBrowserItem,
} from "./models";
import { projectFailureReport } from "./projections";

function buildSourceVolumeSql(extraPredicates: readonly string[]): string {
  const filterSql =
    extraPredicates.length === 0 ? "" : `\n      AND ${extraPredicates.join("\n      AND ")}`;
  return `
  WITH ${latestReportOverrideCte}, included_rows AS (
    SELECT
      d.tenant_id,
      d.source_ip,
      d.count,
      d.dkim_evaluated,
      d.spf_evaluated,
      COALESCE(s.as_org, s.provider_key) AS provider_name,
      CASE
        WHEN r.authenticity_effective_disposition IS NULL THEN 'unassessed'
        WHEN latest_override.decision = 'include' THEN 'operator-included'
        ELSE 'authentically-included'
      END AS inclusion_origin
    FROM report r
    CROSS JOIN dmarc_row d
      ON d.tenant_id = r.tenant_id AND d.report_id = r.id
    LEFT JOIN latest_override
      ON latest_override.tenant_id = r.tenant_id
     AND latest_override.report_id = r.id
    LEFT JOIN source s
      ON s.tenant_id = d.tenant_id AND s.ip = d.source_ip
    WHERE r.tenant_id = ?1 AND r.policy_domain = ?
      AND (r.authenticity_effective_disposition IS NULL
        OR r.authenticity_effective_disposition = 'include')${filterSql}
  ), source_totals AS (
    SELECT
      tenant_id,
      source_ip,
      MAX(provider_name) AS provider_name,
      TOTAL(count) AS total_messages,
      TOTAL(CASE
        WHEN lower(dkim_evaluated) = 'pass'
          OR lower(spf_evaluated) = 'pass'
        THEN count ELSE 0 END) AS pass_messages,
      TOTAL(CASE
        WHEN lower(dkim_evaluated) = 'fail'
          AND lower(spf_evaluated) = 'fail'
        THEN count ELSE 0 END) AS fail_messages,
      ${messageTotalSql(`CASE
        WHEN lower(dkim_evaluated) != 'pass'
          AND lower(spf_evaluated) != 'pass'
          AND NOT (
            lower(dkim_evaluated) = 'fail'
            AND lower(spf_evaluated) = 'fail'
          )
        THEN count ELSE 0 END`)} AS unknown_messages,
      ${messageTotalSql("CASE WHEN inclusion_origin = 'authentically-included' THEN count ELSE 0 END")}
        AS authentically_included_messages,
      ${messageTotalSql("CASE WHEN inclusion_origin = 'operator-included' THEN count ELSE 0 END")}
        AS operator_included_messages,
      ${messageTotalSql("CASE WHEN inclusion_origin = 'unassessed' THEN count ELSE 0 END")}
        AS unassessed_messages
    FROM included_rows
    GROUP BY tenant_id, source_ip
  ), ranked AS (
    SELECT
      *,
      ROW_NUMBER() OVER (
        ORDER BY total_messages DESC, source_ip ASC
      ) AS source_rank,
      COUNT(*) OVER () AS source_count, ? AS visible_limit
    FROM source_totals
  ), tail AS (
    SELECT
      ${messageTotalSql("total_messages")} AS tail_messages,
      ${messageTotalSql("pass_messages")} AS tail_pass_messages,
      ${messageTotalSql("fail_messages")} AS tail_fail_messages,
      ${messageTotalSql("unknown_messages")} AS tail_unknown_messages,
      ${messageTotalSql("authentically_included_messages")} AS tail_authentically_included_messages,
      ${messageTotalSql("operator_included_messages")} AS tail_operator_included_messages,
      ${messageTotalSql("unassessed_messages")} AS tail_unassessed_messages
    FROM ranked WHERE source_rank > visible_limit
  )
  SELECT * FROM ranked CROSS JOIN tail
  WHERE source_rank <= visible_limit
  ORDER BY source_rank
`;
}

function buildEvidenceAvailabilitySql(extraPredicates: readonly string[]): string {
  const filterSql =
    extraPredicates.length === 0 ? "" : `\n      AND ${extraPredicates.join("\n      AND ")}`;
  return `
  WITH included_reports AS NOT MATERIALIZED (
    SELECT tenant_id, id, record_count
    FROM report
    WHERE tenant_id = ?1 AND policy_domain = ?
      AND report_type = 'dmarc-aggregate'
      AND (authenticity_effective_disposition IS NULL
        OR authenticity_effective_disposition = 'include')${filterSql}
  )
  SELECT ?1 AS tenant_id, CASE
    WHEN EXISTS (
      SELECT 1 FROM included_reports AS r
      CROSS JOIN dmarc_row AS d INDEXED BY dmarc_row_by_tenant_report
        ON d.tenant_id = r.tenant_id AND d.report_id = r.id
    ) THEN 'available'
    WHEN EXISTS (SELECT 1 FROM included_reports WHERE record_count > 0) THEN 'retention-expired'
    WHEN EXISTS (SELECT 1 FROM included_reports) THEN 'available'
    ELSE 'never-received'
  END AS availability
`;
}

function buildAlignmentRowsSql(extraPredicates: readonly string[]): string {
  const filterSql =
    extraPredicates.length === 0 ? "" : `\n    AND ${extraPredicates.join("\n    AND ")}`;
  return `
  SELECT
    d.tenant_id, d.id, d.source_ip, ${messageCountSql("d.count")} AS count, d.header_from,
    d.dkim_evaluated, d.spf_evaluated,
    CASE
      WHEN r.authenticity_effective_disposition IS NULL THEN 'unassessed'
      WHEN (
        SELECT override.decision
        FROM report_authenticity_override AS override
        WHERE override.tenant_id = r.tenant_id
          AND override.report_id = r.id
        ORDER BY override.commit_order DESC
        LIMIT 1
      ) = 'include' THEN 'operator-included'
      ELSE 'authentically-included'
    END AS inclusion_origin
  FROM dmarc_row d
  INNER JOIN report r
    ON r.tenant_id = d.tenant_id AND r.id = d.report_id
  WHERE d.tenant_id = ? AND r.tenant_id = ? AND r.policy_domain = ?
    AND (r.authenticity_effective_disposition IS NULL
      OR r.authenticity_effective_disposition = 'include')${filterSql}
  ORDER BY r.period_end DESC, d.count DESC, d.id DESC
  LIMIT ?
`;
}

const triageBrowserSql = `
  SELECT
    tenant_id, id, r2_key, report_type_hint, detected_report_type, kind,
    received_at, error_code, error_detail, reprocess_status
  FROM ingest_triage
  WHERE tenant_id = ? AND policy_domain = ? AND reprocess_status != 'resolved'
  ORDER BY last_seen_at DESC, id DESC
  LIMIT ?
`;

const reportArchiveSql = `
  SELECT
    tenant_id, id, report_type, r2_key, raw_deleted_at,
    (
      EXISTS (
        SELECT 1 FROM report AS sibling
        WHERE sibling.tenant_id = report.tenant_id
          AND sibling.r2_key = report.r2_key
          AND sibling.report_type = 'dmarc-failure'
      )
      OR EXISTS (
        SELECT 1 FROM ingest_triage AS triage
        WHERE triage.tenant_id = report.tenant_id
          AND triage.r2_key = report.r2_key
          AND 'dmarc-failure' IN (
            triage.report_type_hint,
            COALESCE(triage.detected_report_type, ''),
            COALESCE(triage.requested_report_type, '')
          )
      )
    ) AS holds_failure_report
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

const reportEvidenceSql = `
  SELECT
    tenant_id, id, report_type, r2_key, received_at, schema_generation,
    raw_size, sha256, authenticity_envelope_from,
    authenticity_spf_aligned, authenticity_dkim_aligned,
    authenticity_assessed_at, authenticity_detail,
    authenticity_provenance_source, authenticity_provenance_observed_at,
    authenticity_source_event_id, authenticity_confidence_score,
    authenticity_flagged, authenticity_excluded_by_default,
    authenticity_effective_disposition
  FROM report
  WHERE tenant_id = ? AND id = ?
`;

const importStatusReportsSql = `
  SELECT
    tenant_id, id, report_type, policy_domain, reporter_org, received_at, record_count
  FROM report
  WHERE tenant_id = ? AND r2_key = ?
  ORDER BY policy_domain ASC, report_type ASC, id ASC
`;

const importStatusTriageSql = `
  SELECT
    tenant_id, id, kind, policy_domain, report_type_hint, detected_report_type,
    error_code, error_detail, reprocess_status
  FROM ingest_triage
  WHERE tenant_id = ? AND r2_key = ?
  ORDER BY id ASC
`;

const importStatusReceiptSql = `
  SELECT
    tenant_id, received_at, parsed_at, completed_at, external_dependency_failed_at, dead_lettered_at
  FROM ingest_receipt_event
  WHERE tenant_id = ? AND r2_key = ?
  LIMIT 1
`;

// Choose the page first, then resolve each tenant/domain/source key once,
// including misses. Keep the legacy case-insensitive domain match and pin the
// detail seeks to the report index so each probe stays within one report.
const failureReportDomainFilterSql = "lower(COALESCE(f.reported_domain, r.policy_domain)) = ?";

const failureReportCountSql = `
  SELECT ?1 AS tenant_id, COUNT(*) AS failure_count
  FROM dmarc_failure_report f
  CROSS JOIN report r ON r.tenant_id = f.tenant_id AND r.id = f.report_id
  WHERE f.tenant_id = ?1 AND ${failureReportDomainFilterSql}
`;

function failureReportSelect(filterSql: string): string {
  return `
  WITH target_failure AS MATERIALIZED (
    SELECT
      f.tenant_id, f.report_id, r.received_at, f.feedback_type,
      f.auth_failure, f.identity_alignment, f.delivery_result,
      f.reported_domain, f.source_ip, f.arrival_date,
      f.original_envelope_id, f.original_mail_from_domain,
      f.original_rcpt_to_domain, f.dkim_domain, f.dkim_selector,
      f.dkim_identity_domain, f.spf_dns, f.schema_generation,
      lower(COALESCE(f.reported_domain, r.policy_domain)) AS policy_domain
    FROM dmarc_failure_report f
    CROSS JOIN report r ON r.tenant_id = f.tenant_id AND r.id = f.report_id
    WHERE f.tenant_id = ? ${filterSql}
    ORDER BY r.received_at DESC, f.report_id DESC
    LIMIT ?
  ), correlation_keys AS (
    SELECT DISTINCT tenant_id, policy_domain, source_ip
    FROM target_failure WHERE source_ip IS NOT NULL
  ), matched_reports AS MATERIALIZED (
    SELECT k.*, (
      SELECT r.id FROM report r
      WHERE r.tenant_id = k.tenant_id
        AND lower(r.policy_domain) = k.policy_domain
        AND r.report_type = 'dmarc-aggregate'
        AND (r.authenticity_effective_disposition IS NULL
          OR r.authenticity_effective_disposition = 'include')
        AND EXISTS (
          SELECT 1 FROM dmarc_row d INDEXED BY dmarc_row_by_tenant_report
          WHERE d.tenant_id = r.tenant_id AND d.report_id = r.id AND d.source_ip = k.source_ip
        )
      ORDER BY r.received_at DESC, r.id DESC
      LIMIT 1
    ) AS aggregate_report_id
    FROM correlation_keys k
  ), correlations AS MATERIALIZED (
    SELECT m.*, CASE WHEN m.aggregate_report_id IS NOT NULL THEN (
      SELECT ${messageTotalSql("d.count")}
      FROM dmarc_row d INDEXED BY dmarc_row_by_tenant_report
      WHERE d.tenant_id = m.tenant_id AND d.report_id = m.aggregate_report_id AND d.source_ip = m.source_ip
    ) END AS aggregate_message_count
    FROM matched_reports m
  )
  SELECT f.*, c.aggregate_report_id, c.aggregate_message_count
  FROM target_failure f
  LEFT JOIN correlations c
    ON c.tenant_id = f.tenant_id AND c.policy_domain = f.policy_domain AND c.source_ip = f.source_ip
  ORDER BY f.received_at DESC, f.report_id DESC
`;
}

export function createD1ReportsFeatureRepository(
  database: TenantDatabase,
): ReportsFeatureRepository & {
  getEvidenceAvailability(
    tenantId: string,
    policyDomain: string,
    filters?: ReportEvidenceFilters,
  ): Promise<EvidenceAvailability>;
} & ReportEvidenceRepository &
  FailureReportsRepository &
  ReportAuthenticityOverrideStore {
  const authenticityOverrides = createD1ReportAuthenticityOverrideStore(database);
  return {
    ...authenticityOverrides,
    async getEvidenceAvailability(tenantId, policyDomain, filters) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const extra = reportEvidenceFilterPredicates(filters);
      const result = await query(
        database,
        tenant,
        buildEvidenceAvailabilitySql(extra.predicates),
        domain,
        ...extra.values,
      );
      return evidenceAvailabilityFromRows(result.results, tenant);
    },

    async getSourceVolume(tenantId, policyDomain, maxRows, filters) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const limit = requiredLimit(maxRows);
      const extra = reportEvidenceFilterPredicates(filters, "r");
      const result = await query(
        database,
        tenant,
        buildSourceVolumeSql(extra.predicates),
        domain,
        ...extra.values,
        limit,
      );
      return sourceVolumeFromRows(result.results, tenant);
    },

    async listAlignmentObservations(tenantId, policyDomain, limit, filters) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const pageSize = requiredLimit(limit);
      const extra = reportEvidenceFilterPredicates(filters, "r");
      const result = await query(
        database,
        tenant,
        buildAlignmentRowsSql(extra.predicates),
        tenant,
        domain,
        ...extra.values,
        pageSize,
      );
      const baseRows = result.results.map((row) => alignmentBaseFromRow(row, tenant));
      if (baseRows.length === 0) return [];

      const ids = baseRows.map(({ id }) => id);
      const dkimRows: unknown[] = [];
      const spfRows: unknown[] = [];
      for (const chunk of chunkArray(ids)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const dkimResult = await query(
          database,
          tenant,
          `SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
           FROM dmarc_auth_dkim
           WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
           ORDER BY dmarc_row_id, domain, selector`,
          ...chunk,
        );
        const spfResult = await query(
          database,
          tenant,
          `SELECT tenant_id, dmarc_row_id, domain, scope, result
           FROM dmarc_auth_spf
           WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
           ORDER BY dmarc_row_id, domain, scope`,
          ...chunk,
        );
        dkimRows.push(...dkimResult.results);
        spfRows.push(...spfResult.results);
      }
      const dkimByRow = collectDkim(dkimRows, tenant, ids);
      const spfByRow = collectSpf(spfRows, tenant, ids);
      return baseRows.map((row) => ({
        ...row,
        rawDkim: dkimByRow.get(row.id) ?? [],
        rawSpf: spfByRow.get(row.id) ?? [],
      }));
    },

    async listReportBrowserItems(tenantId, filters) {
      const tenant = requiredTenantId(tenantId);
      const browserQuery = buildReportBrowserQuery(filters);
      const result = await query(database, tenant, browserQuery.sql, ...browserQuery.values);
      const baseRows = result.results.map((row) => reportBrowserBaseFromRow(row, tenant));
      if (baseRows.length === 0) return [];
      const warnings = await listWarnings(
        database,
        tenant,
        baseRows.map(({ item }) => item.id),
      );
      const authenticity = await listAuthenticityDetails(
        database,
        tenant,
        baseRows.map(({ item }) => item.id),
      );
      return baseRows.map(({ item, evidenceRecorded, sourceRow }) => ({
        ...item,
        warnings: warningState(warnings.get(item.id) ?? [], evidenceRecorded),
        authenticity: authenticityViewFromRow(
          sourceRow,
          evidenceRecorded,
          authenticity.get(item.id) ?? emptyAuthenticityDetails(),
        ),
      }));
    },

    async listTriageBrowserItems(tenantId, policyDomain, limit) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const result = await query(database, tenant, triageBrowserSql, domain, requiredLimit(limit));
      return result.results.map((row) => triageBrowserFromRow(row, tenant));
    },

    async findReportArchiveReference(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      if (!Number.isSafeInteger(reportId) || reportId < 1) {
        throw new Error("reportId must be a positive safe integer");
      }
      assertTenantScopedSql(reportArchiveSql);
      const row = await database.prepare(reportArchiveSql).bind(tenant, reportId).first();
      return row === null ? null : archiveReferenceFromRow(row, tenant);
    },

    async findImportStatus(tenantId, objectKey) {
      const tenant = requiredTenantId(tenantId);
      const key = requiredObjectKey(objectKey);
      // Read the receipt event before child rows so a multi-child payload cannot
      // observe partial writes alongside a completion marker set moments later.
      assertTenantScopedSql(importStatusReceiptSql);
      const receiptRow = await database.prepare(importStatusReceiptSql).bind(tenant, key).first();
      const receipt = receiptRow === null ? null : importStatusReceiptFromRow(receiptRow, tenant);
      if (!isImportReceiptTerminal(receipt)) {
        return {
          objectKey: key,
          state: "pending",
          reports: [],
          triageItems: [],
          receipt,
        };
      }
      const reportResult = await query(database, tenant, importStatusReportsSql, key);
      const triageResult = await query(database, tenant, importStatusTriageSql, key);
      const reports = reportResult.results.map((row) => importStatusReportFromRow(row, tenant));
      const triageItems = triageResult.results.map((row) => importStatusTriageFromRow(row, tenant));
      const state = deriveImportStatusState(reports, triageItems, receipt);
      return {
        objectKey: key,
        state,
        reports,
        triageItems,
        receipt,
      };
    },

    async findReportEvidence(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      requiredReportId(reportId);
      assertTenantScopedSql(reportEvidenceSql);
      const row = await database.prepare(reportEvidenceSql).bind(tenant, reportId).first();
      if (row === null) return null;
      const warnings = await listWarnings(database, tenant, [reportId]);
      const authenticity = await listAuthenticityDetails(database, tenant, [reportId]);
      return evidenceFromRow(
        row,
        tenant,
        warnings.get(reportId) ?? [],
        authenticity.get(reportId) ?? emptyAuthenticityDetails(),
      );
    },

    async listFailureReports(tenantId, policyDomain, limit) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const sql = failureReportSelect(`AND ${failureReportDomainFilterSql}`);
      const result = await query(database, tenant, sql, domain, requiredLimit(limit));
      return result.results.map((row) => failureReportFromRow(row, tenant));
    },

    async countFailureReports(tenantId, policyDomain) {
      const tenant = requiredTenantId(tenantId);
      const domain = requiredPolicyDomain(policyDomain);
      const result = await query(database, tenant, failureReportCountSql, domain);
      return failureReportCountFromRows(result.results, tenant);
    },

    async findFailureReport(tenantId, reportId) {
      const tenant = requiredTenantId(tenantId);
      const id = requiredReportId(reportId);
      const sql = failureReportSelect("AND f.report_id = ?");
      const result = await query(database, tenant, sql, id, 1);
      const row = result.results[0];
      return row === undefined ? null : failureReportFromRow(row, tenant);
    },
  };
}

function failureReportCountFromRows(values: readonly unknown[], tenantId: string): number {
  if (values.length !== 1) {
    throw new Error("Failure report count query did not return one tenant row");
  }
  const row = tenantRow(values[0], tenantId, "Failure report count");
  return nonNegativeInteger(row, "failure_count");
}

function evidenceAvailabilityFromRows(
  values: readonly unknown[],
  tenantId: string,
): "available" | "retention-expired" | "never-received" {
  if (values.length !== 1) throw new Error("Report evidence query did not return one tenant row");
  const { availability } = tenantRow(values[0], tenantId, "Report evidence");
  if (
    availability === "available" ||
    availability === "retention-expired" ||
    availability === "never-received"
  ) {
    return availability;
  }
  throw new Error("Report evidence availability is invalid");
}

function reportEvidenceFilterPredicates(
  filters: ReportEvidenceFilters | undefined,
  alias = "",
): {
  readonly predicates: readonly string[];
  readonly values: readonly unknown[];
} {
  if (filters === undefined) {
    return { predicates: [], values: [] };
  }
  const column = (name: string) => (alias === "" ? name : `${alias}.${name}`);
  const predicates: string[] = [];
  const values: unknown[] = [];
  const reporter = filters.reporter?.trim().toLowerCase();
  if (reporter !== undefined && reporter.length > 0) {
    predicates.push(`lower(COALESCE(${column("reporter_org")}, '')) LIKE ? ESCAPE '~'`);
    values.push(`%${escapeLike(reporter)}%`);
  }
  const periodStart = optionalEpoch(filters.periodStart, "periodStart");
  const periodEnd = optionalEpoch(filters.periodEnd, "periodEnd");
  if (periodStart !== undefined && periodEnd !== undefined && periodStart > periodEnd) {
    throw new Error("periodStart must not be after periodEnd");
  }
  if (periodStart !== undefined) {
    predicates.push(`${column("period_end")} >= ?`);
    values.push(periodStart);
  }
  if (periodEnd !== undefined) {
    predicates.push(`${column("period_start")} <= ?`);
    values.push(periodEnd);
  }
  return { predicates, values };
}

function buildReportBrowserQuery(filters: ReportBrowserQuery): {
  readonly sql: string;
  readonly values: readonly unknown[];
} {
  const predicates = ["tenant_id = ?", "policy_domain = ?"];
  const values: unknown[] = [requiredPolicyDomain(filters.policyDomain)];
  if (filters.reportType !== undefined) {
    if (!isReportType(filters.reportType)) {
      throw new Error("reportType is invalid");
    }
    predicates.push("report_type = ?");
    values.push(filters.reportType);
  }
  const shared = reportEvidenceFilterPredicates(filters);
  predicates.push(...shared.predicates);
  values.push(...shared.values);
  values.push(requiredLimit(filters.limit));
  return {
    sql: `
      SELECT
        tenant_id, id, report_type, reporter_org, policy_domain,
        period_start, period_end, received_at, record_count, r2_key, raw_deleted_at,
        schema_generation, raw_size, sha256, authenticity_envelope_from,
        authenticity_spf_aligned, authenticity_dkim_aligned,
        authenticity_assessed_at, authenticity_detail,
        authenticity_provenance_source, authenticity_provenance_observed_at,
        authenticity_source_event_id, authenticity_confidence_score,
        authenticity_flagged, authenticity_excluded_by_default,
        authenticity_effective_disposition
      FROM report
      WHERE ${predicates.join(" AND ")}
      ORDER BY period_end DESC, period_start DESC, id DESC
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

function failureReportFromRow(value: unknown, tenantId: string): FailureReportProjection {
  const row = tenantRow(value, tenantId, "Failure report");
  const sourceIp = nullableStringField(row, "source_ip");
  const aggregateReportId = nullablePositiveInteger(row, "aggregate_report_id");
  const aggregateMessageCount = nullableNonNegativeInteger(row, "aggregate_message_count");
  if ((aggregateReportId === null) !== (aggregateMessageCount === null)) {
    throw new Error("Failure report correlation was partially populated");
  }
  if (aggregateReportId !== null && sourceIp === null) {
    throw new Error("Failure report correlation has no source address");
  }
  const input: FailureReportInput = {
    id: positiveInteger(row, "report_id"),
    receivedAt: stringField(row, "received_at"),
    feedbackType: stringField(row, "feedback_type"),
    authFailure: jsonStringArray(row, "auth_failure"),
    identityAlignment: nullableStringField(row, "identity_alignment"),
    deliveryResult: nullableStringField(row, "delivery_result"),
    reportedDomain: safeNullableDomain(row, "reported_domain"),
    sourceIp,
    arrivalDate: nullableStringField(row, "arrival_date"),
    originalEnvelopeId: nullableStringField(row, "original_envelope_id"),
    originalMailFromDomain: safeNullableDomain(row, "original_mail_from_domain"),
    originalRcptToDomain: safeNullableDomain(row, "original_rcpt_to_domain"),
    dkimDomain: safeNullableDomain(row, "dkim_domain"),
    dkimSelector: nullableStringField(row, "dkim_selector"),
    dkimIdentityDomain: safeNullableDomain(row, "dkim_identity_domain"),
    spfDns: nullableStringField(row, "spf_dns"),
    schemaGeneration: stringField(row, "schema_generation"),
    aggregateCorrelation:
      aggregateReportId === null || aggregateMessageCount === null
        ? {
            state: "not-found",
            detail: "No aggregate report matched this source and domain.",
          }
        : {
            state: "matched",
            reportId: aggregateReportId,
            sourceIp: sourceIp ?? "",
            messageCount: aggregateMessageCount,
          },
  };
  return projectFailureReport(input);
}

function jsonStringArray(row: Record<string, unknown>, field: string): readonly string[] {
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
    value.every((item: unknown): item is string => typeof item === "string" && item.length > 0)
  );
}

function safeNullableDomain(row: Record<string, unknown>, field: string): string | null {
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
  const hiddenSourceCount = first.sourceCount - rows.length;
  if (
    hiddenSourceCount < 0 ||
    addMessages(first.tailPassMessages + first.tailFailMessages, first.tailUnknownMessages) !==
      first.tailMessages ||
    (hiddenSourceCount === 0 && first.tailMessages !== 0) ||
    rows.some(
      (row) =>
        row.sourceCount !== first.sourceCount ||
        row.tailMessages !== first.tailMessages ||
        row.tailPassMessages !== first.tailPassMessages ||
        row.tailFailMessages !== first.tailFailMessages ||
        row.tailUnknownMessages !== first.tailUnknownMessages ||
        (row.tailOrigins !== undefined &&
          first.tailOrigins !== undefined &&
          !sameOriginCounts(row.tailOrigins, first.tailOrigins)),
    )
  ) {
    throw new Error("Source volume query returned inconsistent window totals");
  }
  return {
    rows: rows.map(({ view }) => view),
    longTail:
      hiddenSourceCount <= 0
        ? null
        : {
            sourceCount: hiddenSourceCount,
            totalMessages: first.tailMessages,
            passMessages: first.tailPassMessages,
            failMessages: first.tailFailMessages,
            unknownMessages: first.tailUnknownMessages,
            ...(first.tailOrigins === undefined ? {} : { authenticityOrigins: first.tailOrigins }),
          },
  };
}

function messageWeight(row: Record<string, unknown>, field: string): number {
  const value = row[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new Error(`Invalid ${field}`);
  return value;
}

function sourceVolumeRow(value: unknown, tenantId: string) {
  const row = tenantRow(value, tenantId, "Source volume");
  const sourceIp = stringField(row, "source_ip");
  const providerName = nullableStringField(row, "provider_name");
  const totalMessages = boundedMessageCount(messageWeight(row, "total_messages"));
  const passWeight = messageWeight(row, "pass_messages");
  const failWeight = messageWeight(row, "fail_messages");
  const passMessages = boundedMessageCount(passWeight);
  const failMessages = boundedMessageCount(failWeight);
  const unknownMessages = nonNegativeInteger(row, "unknown_messages");
  const sourceCount = nonNegativeInteger(row, "source_count");
  const tailMessages = nonNegativeInteger(row, "tail_messages");
  const tailPassMessages = nonNegativeInteger(row, "tail_pass_messages");
  const tailFailMessages = nonNegativeInteger(row, "tail_fail_messages");
  const tailUnknownMessages = nonNegativeInteger(row, "tail_unknown_messages");
  nonNegativeInteger(row, "source_rank");
  if (addMessages(passMessages + failMessages, unknownMessages) !== totalMessages) {
    throw new Error("Source volume query returned inconsistent totals");
  }
  const authenticityOrigins = originCountsFromRow(row);
  const tailOrigins = originCountsFromRow(row, "tail_");
  return {
    view: {
      sourceIp,
      providerName,
      totalMessages,
      passMessages,
      failMessages,
      unknownMessages,
      alignedPassRate:
        passWeight + failWeight === 0 ? null : (passWeight / (passWeight + failWeight)) * 100,
      sourceHref: null,
      ...(authenticityOrigins === undefined ? {} : { authenticityOrigins }),
    },
    sourceCount,
    tailMessages,
    tailPassMessages,
    tailFailMessages,
    tailUnknownMessages,
    tailOrigins,
  };
}

function alignmentBaseFromRow(
  value: unknown,
  tenantId: string,
): Omit<AlignmentObservation, "rawDkim" | "rawSpf"> {
  const row = tenantRow(value, tenantId, "Alignment");
  return {
    id: positiveInteger(row, "id"),
    sourceIp: stringField(row, "source_ip"),
    count: nonNegativeInteger(row, "count"),
    headerFrom: stringField(row, "header_from"),
    dkimEvaluated: stringField(row, "dkim_evaluated"),
    spfEvaluated: stringField(row, "spf_evaluated"),
    ...(row.inclusion_origin === undefined
      ? {}
      : { inclusionOrigin: inclusionOriginFromValue(row.inclusion_origin) }),
  };
}

function inclusionOriginFromValue(value: unknown): ReportInclusionOrigin {
  if (
    value === "authentically-included" ||
    value === "operator-included" ||
    value === "unassessed"
  ) {
    return value;
  }
  throw new Error("Report inclusion origin is invalid");
}

function originCountsFromRow(
  row: Record<string, unknown>,
  prefix = "",
): ReportInclusionMessageCounts | undefined {
  if (
    row[`${prefix}authentically_included_messages`] === undefined &&
    row[`${prefix}operator_included_messages`] === undefined &&
    row[`${prefix}unassessed_messages`] === undefined
  ) {
    return undefined;
  }
  return {
    authenticallyIncluded: nonNegativeIntegerValue(
      row[`${prefix}authentically_included_messages`],
      "authentically included message count",
    ),
    operatorIncluded: nonNegativeIntegerValue(
      row[`${prefix}operator_included_messages`],
      "operator included message count",
    ),
    unassessed: nonNegativeIntegerValue(
      row[`${prefix}unassessed_messages`],
      "unassessed message count",
    ),
  };
}

function nonNegativeIntegerValue(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function sameOriginCounts(
  left: ReportInclusionMessageCounts,
  right: ReportInclusionMessageCounts,
): boolean {
  return (
    left.authenticallyIncluded === right.authenticallyIncluded &&
    left.operatorIncluded === right.operatorIncluded &&
    left.unassessed === right.unassessed
  );
}

function collectDkim(
  values: readonly unknown[],
  tenantId: string,
  allowedIds: readonly number[],
): ReadonlyMap<number, readonly RawDkimResult[]> {
  const result = new Map<number, RawDkimResult[]>();
  for (const value of values) {
    const row = tenantRow(value, tenantId, "DKIM authentication");
    const id = positiveInteger(row, "dmarc_row_id");
    if (!allowedIds.includes(id)) throw new Error("DKIM row crossed its parent boundary");
    const current = result.get(id) ?? [];
    current.push({
      domain: nullableStringField(row, "domain"),
      selector: nullableStringField(row, "selector"),
      result: stringField(row, "result"),
      humanResult: nullableStringField(row, "human_result"),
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
    const row = tenantRow(value, tenantId, "SPF authentication");
    const id = positiveInteger(row, "dmarc_row_id");
    if (!allowedIds.includes(id)) throw new Error("SPF row crossed its parent boundary");
    const current = result.get(id) ?? [];
    current.push({
      domain: nullableStringField(row, "domain"),
      scope: stringField(row, "scope"),
      result: stringField(row, "result"),
    });
    result.set(id, current);
  }
  return result;
}

function reportBrowserBaseFromRow(
  value: unknown,
  tenantId: string,
): {
  readonly item: ReportBrowserItem;
  readonly evidenceRecorded: boolean;
  readonly sourceRow: Record<string, unknown>;
} {
  const row = tenantRow(value, tenantId, "Report browser");
  const reportType = reportTypeField(row, "report_type");
  const id = positiveInteger(row, "id");
  const rawSize = nullableNonNegativeInteger(row, "raw_size");
  const evidenceRecorded = rawSize !== null;
  const rawDeletedAt =
    row.raw_deleted_at === undefined ? null : nullableStringField(row, "raw_deleted_at");
  const authenticity = authenticityViewFromRow(row, evidenceRecorded);
  return {
    item: {
      id,
      reportType,
      reporterName: nullableStringField(row, "reporter_org"),
      policyDomain: stringField(row, "policy_domain"),
      periodStart: nonNegativeInteger(row, "period_start"),
      periodEnd: nonNegativeInteger(row, "period_end"),
      receivedAt: stringField(row, "received_at"),
      recordCount: nonNegativeInteger(row, "record_count"),
      warnings: warningState([], evidenceRecorded),
      authenticity,
      archive:
        rawDeletedAt === null
          ? {
              state: "available",
              objectKey: stringField(row, "r2_key"),
              downloadHref: `/api/v1/reports/${String(id)}/raw`,
              detail: "Archived bytes are available through the authenticated download.",
            }
          : {
              state: "retention-expired",
              objectKey: null,
              downloadHref: null,
              detail: "Retention expired for this window",
            },
    },
    evidenceRecorded,
    sourceRow: row,
  };
}

async function listWarnings(
  database: TenantDatabase,
  tenantId: string,
  reportIds: readonly number[],
): Promise<ReadonlyMap<number, readonly { code: string; path: string | null; message: string }[]>> {
  if (reportIds.length === 0) return new Map();
  const allowedIds = new Set(reportIds);
  const byReport = new Map<number, { code: string; path: string | null; message: string }[]>();
  for (const chunk of chunkArray(reportIds)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const result = await query(
      database,
      tenantId,
      `SELECT tenant_id, report_id, warning_index, code, path, message
       FROM report_warning
       WHERE tenant_id = ? AND report_id IN (${placeholders})
       ORDER BY report_id, warning_index`,
      ...chunk,
    );
    for (const value of result.results) {
      const row = tenantRow(value, tenantId, "Report warning");
      const reportId = positiveInteger(row, "report_id");
      if (!allowedIds.has(reportId)) {
        throw new Error("Report warning crossed its parent boundary");
      }
      nonNegativeInteger(row, "warning_index");
      const current = byReport.get(reportId) ?? [];
      current.push({
        code: stringField(row, "code"),
        path: nullableStringField(row, "path"),
        message: stringField(row, "message"),
      });
      byReport.set(reportId, current);
    }
  }
  return byReport;
}

interface StoredAuthenticityDetails {
  readonly reasons: readonly ReportAuthenticityReason[];
  readonly override: ReportAuthenticityOverride | null;
}

function emptyAuthenticityDetails(): StoredAuthenticityDetails {
  return { reasons: [], override: null };
}

async function listAuthenticityDetails(
  database: TenantDatabase,
  tenantId: string,
  reportIds: readonly number[],
): Promise<ReadonlyMap<number, StoredAuthenticityDetails>> {
  if (reportIds.length === 0) return new Map();
  const allowedIds = new Set(reportIds);
  const reasonsRows: unknown[] = [];
  const overrideRows: unknown[] = [];
  for (const chunk of chunkArray(reportIds)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const reasonsResult = await query(
      database,
      tenantId,
      `SELECT tenant_id, report_id, reason_index, code, signal, detail
       FROM report_authenticity_reason
       WHERE tenant_id = ? AND report_id IN (${placeholders})
       ORDER BY report_id, reason_index`,
      ...chunk,
    );
    const overrideResult = await query(
      database,
      tenantId,
      `SELECT
         override.tenant_id, override.report_id, override.override_id,
         override.decision, override.reason, override.actor, override.at,
         override.commit_order,
         replay.state AS replay_state
       FROM report_authenticity_override AS override
       LEFT JOIN report_authenticity_replay AS replay
         ON replay.tenant_id = override.tenant_id
        AND replay.report_id = override.report_id
       WHERE override.tenant_id = ?
         AND override.report_id IN (${placeholders})
       ORDER BY override.report_id, override.commit_order DESC`,
      ...chunk,
    );
    reasonsRows.push(...reasonsResult.results);
    overrideRows.push(...overrideResult.results);
  }
  const reasons = new Map<number, ReportAuthenticityReason[]>();
  for (const value of reasonsRows) {
    const row = tenantRow(value, tenantId, "Report authenticity reason");
    const reportId = positiveInteger(row, "report_id");
    if (!allowedIds.has(reportId)) {
      throw new Error("Report authenticity reason crossed its parent boundary");
    }
    nonNegativeInteger(row, "reason_index");
    const signal = stringField(row, "signal");
    if (signal !== "supporting" && signal !== "concerning" && signal !== "unknown") {
      throw new Error("Report authenticity reason signal is invalid");
    }
    const current = reasons.get(reportId) ?? [];
    current.push({
      code: stringField(row, "code"),
      signal,
      detail: stringField(row, "detail"),
    });
    reasons.set(reportId, current);
  }
  const overrides = new Map<number, ReportAuthenticityOverride | null>();
  for (const value of overrideRows) {
    const row = tenantRow(value, tenantId, "Report authenticity override");
    const reportId = positiveInteger(row, "report_id");
    if (!allowedIds.has(reportId) || overrides.has(reportId)) continue;
    const decision = stringField(row, "decision");
    if (decision === "clear") {
      overrides.set(reportId, null);
      continue;
    }
    if (decision !== "include" && decision !== "exclude") {
      throw new Error("Report authenticity override decision is invalid");
    }
    const replayStateValue = nullableStringField(row, "replay_state");
    const storedReplayState =
      decision === "exclude" || replayStateValue === null ? "not-required" : replayStateValue;
    const replayState = storedReplayState === "in-flight" ? "pending" : storedReplayState;
    if (
      replayState !== "not-required" &&
      replayState !== "pending" &&
      replayState !== "completed" &&
      replayState !== "failed"
    ) {
      throw new Error("Report authenticity replay state is invalid");
    }
    overrides.set(reportId, {
      decision,
      reason: stringField(row, "reason"),
      actor: stringField(row, "actor"),
      at: stringField(row, "at"),
      replayState,
    });
  }
  return new Map(
    reportIds.map((reportId) => [
      reportId,
      {
        reasons: reasons.get(reportId) ?? [],
        override: overrides.get(reportId) ?? null,
      },
    ]),
  );
}

function warningState(
  warnings: readonly { code: string; path: string | null; message: string }[],
  evidenceRecorded: boolean,
): ReportBrowserItem["warnings"] {
  if (!evidenceRecorded) {
    return {
      state: "unavailable",
      items: [],
      detail: "This report predates stored parser evidence, so an empty warning set is unknown.",
    };
  }
  return warnings.length === 0
    ? { state: "none", items: [] }
    : { state: "recorded", items: warnings };
}

export function reportConfidenceState(
  score: number | null,
): ReportBrowserItem["authenticity"]["state"] {
  if (score === null) return "unknown";
  if (score >= 80) return "high";
  return score >= 60 ? "medium" : "low";
}

function authenticityViewFromRow(
  row: Record<string, unknown>,
  evidenceRecorded: boolean,
  details: StoredAuthenticityDetails = emptyAuthenticityDetails(),
): ReportBrowserItem["authenticity"] {
  if (!evidenceRecorded) {
    return {
      state: "unknown",
      label: "Not recorded",
      detail: "This report predates stored receipt-time authenticity evidence.",
      evidenceRecorded: false,
      provenanceAvailable: false,
      reasons: [],
      override: null,
      excludedFromAnalyticsByDefault: null,
      effectiveDisposition: null,
    };
  }
  const spfAligned = nullableBooleanInteger(row, "authenticity_spf_aligned");
  const dkimAligned = nullableBooleanInteger(row, "authenticity_dkim_aligned");
  const assessedAt = nullableStringField(row, "authenticity_assessed_at");
  const detail = nullableStringField(row, "authenticity_detail");
  const confidenceScore = optionalNullableNonNegativeInteger(row, "authenticity_confidence_score");
  if (confidenceScore !== null && confidenceScore > 100) {
    throw new Error("Authenticity confidence score is invalid");
  }
  const excludedFromAnalyticsByDefault = optionalNullableBooleanInteger(
    row,
    "authenticity_excluded_by_default",
  );
  const provenanceAvailable =
    optionalNullableStringField(row, "authenticity_provenance_source") !== null;
  const effectiveDispositionValue = optionalNullableStringField(
    row,
    "authenticity_effective_disposition",
  );
  const effectiveDisposition =
    effectiveDispositionValue === "include" || effectiveDispositionValue === "exclude"
      ? effectiveDispositionValue
      : null;
  if (spfAligned === null && dkimAligned === null && assessedAt === null) {
    return {
      state: "unknown",
      label: "Not evaluated at receipt",
      detail: detail ?? "SPF and DKIM alignment were not evaluated when this report arrived.",
      evidenceRecorded: true,
      provenanceAvailable,
      reasons: confidenceScore === null ? [] : details.reasons,
      override: details.override,
      excludedFromAnalyticsByDefault,
      effectiveDisposition,
    };
  }
  return {
    state: reportConfidenceState(confidenceScore),
    label: confidenceScore === null ? "Observed at receipt" : `${String(confidenceScore)} of 100`,
    detail:
      detail ??
      `Receipt-time alignment: SPF ${alignmentWord(spfAligned)}, DKIM ${alignmentWord(dkimAligned)}.`,
    evidenceRecorded: true,
    provenanceAvailable,
    reasons: confidenceScore === null ? [] : details.reasons,
    override: details.override,
    excludedFromAnalyticsByDefault,
    effectiveDisposition,
  };
}

function evidenceFromRow(
  value: unknown,
  tenantId: string,
  warnings: readonly { code: string; path: string | null; message: string }[],
  details: StoredAuthenticityDetails,
): ReportEvidence {
  const row = tenantRow(value, tenantId, "Report evidence");
  const rawSize = nullableNonNegativeInteger(row, "raw_size");
  const sha256 = nullableStringField(row, "sha256");
  const envelopeFrom = nullableStringField(row, "authenticity_envelope_from");
  const reportId = positiveInteger(row, "id");
  const objectKey = stringField(row, "r2_key");
  const receivedAt = stringField(row, "received_at");
  const detectedFormat = reportTypeField(row, "report_type");
  const schemaGeneration = stringField(row, "schema_generation");
  if (rawSize === null) {
    if (sha256 !== null || envelopeFrom !== null) {
      throw new Error("Report evidence is partially populated");
    }
    return {
      evidenceRecorded: false,
      reportId,
      objectKey,
      receivedAt,
      detectedFormat,
      schemaGeneration,
      reason: "predates-evidence-capture",
      rawSize: null,
      sha256: null,
      warnings: null,
      authenticity: null,
    };
  }
  if (sha256 === null || envelopeFrom === null) {
    throw new Error("Report evidence is partially populated");
  }
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error("Invalid sha256");
  const provenance = provenanceFromRow(row);
  const confidenceScore = optionalNullableNonNegativeInteger(row, "authenticity_confidence_score");
  if (confidenceScore !== null && confidenceScore > 100) {
    throw new Error("Authenticity confidence score is invalid");
  }
  return {
    evidenceRecorded: true,
    reportId,
    objectKey,
    receivedAt,
    rawSize,
    sha256,
    detectedFormat,
    schemaGeneration,
    warnings,
    authenticity: {
      envelopeFrom,
      spfAligned: nullableBooleanInteger(row, "authenticity_spf_aligned"),
      dkimAligned: nullableBooleanInteger(row, "authenticity_dkim_aligned"),
      assessedAt: nullableStringField(row, "authenticity_assessed_at"),
      detail: nullableStringField(row, "authenticity_detail"),
      provenance,
      confidenceScore,
      flagged: optionalNullableBooleanInteger(row, "authenticity_flagged"),
      excludedFromAnalyticsByDefault: optionalNullableBooleanInteger(
        row,
        "authenticity_excluded_by_default",
      ),
      reasons: confidenceScore === null ? null : details.reasons,
      override: details.override,
    },
  };
}

function provenanceFromRow(row: Record<string, unknown>): ReportAuthenticationProvenance | null {
  const source = optionalNullableStringField(row, "authenticity_provenance_source");
  const observedAt = optionalNullableStringField(row, "authenticity_provenance_observed_at");
  const sourceEventId = optionalNullableStringField(row, "authenticity_source_event_id");
  if (source === null && observedAt === null && sourceEventId === null) return null;
  if (
    observedAt === null ||
    (source !== "arc-sealed-receipt" && source !== "operator-upload") ||
    (source === "arc-sealed-receipt" && (sourceEventId === null || sourceEventId.trim() === "")) ||
    (source === "operator-upload" && sourceEventId !== null)
  ) {
    throw new Error("Report authenticity provenance is partially populated");
  }
  return { source, observedAt, sourceEventId };
}

function alignmentWord(value: boolean | null): string {
  return value === null ? "not evaluated" : value ? "aligned" : "not aligned";
}

function triageBrowserFromRow(value: unknown, tenantId: string): TriageBrowserItem {
  const row = tenantRow(value, tenantId, "Triage browser");
  const kind = stringField(row, "kind");
  const reprocessStatus = stringField(row, "reprocess_status");
  if (!isTriageKind(kind) || !isReprocessStatus(reprocessStatus)) {
    throw new Error("Triage browser query returned an invalid row");
  }
  return {
    id: positiveInteger(row, "id"),
    objectKey: stringField(row, "r2_key"),
    reportTypeHint: reportTypeField(row, "report_type_hint"),
    detectedReportType: nullableReportTypeField(row, "detected_report_type"),
    kind,
    receivedAt: stringField(row, "received_at"),
    errorCode: stringField(row, "error_code"),
    errorDetail: stringField(row, "error_detail"),
    reprocessStatus,
  };
}

function archiveReferenceFromRow(value: unknown, tenantId: string): ReportArchiveReference {
  const row = tenantRow(value, tenantId, "Report archive");
  return {
    reportId: positiveInteger(row, "id"),
    reportType: reportTypeField(row, "report_type"),
    r2Key: stringField(row, "r2_key"),
    // Only an explicit 0 opens the archive to roles below admin.
    holdsFailureReport: row.holds_failure_report !== 0,
    rawDeletedAt:
      row.raw_deleted_at === undefined ? null : nullableStringField(row, "raw_deleted_at"),
  };
}

function importStatusReportFromRow(value: unknown, tenantId: string): ReportImportStatusReport {
  const row = tenantRow(value, tenantId, "Import status report");
  return {
    id: positiveInteger(row, "id"),
    reportType: reportTypeField(row, "report_type"),
    policyDomain: stringField(row, "policy_domain"),
    reporterName: nullableStringField(row, "reporter_org"),
    receivedAt: stringField(row, "received_at"),
    recordCount: nonNegativeInteger(row, "record_count"),
  };
}

function importStatusTriageFromRow(value: unknown, tenantId: string): ReportImportStatusTriageItem {
  const row = tenantRow(value, tenantId, "Import status triage");
  const kind = stringField(row, "kind");
  const reprocessStatus = stringField(row, "reprocess_status");
  if ((!isTriageKind(kind) && kind !== "duplicate") || !isReprocessStatus(reprocessStatus)) {
    throw new Error("Import status triage query returned an invalid row");
  }
  return {
    id: positiveInteger(row, "id"),
    kind,
    policyDomain: nullableStringField(row, "policy_domain"),
    reportTypeHint: reportTypeField(row, "report_type_hint"),
    detectedReportType: nullableReportTypeField(row, "detected_report_type"),
    errorCode: stringField(row, "error_code"),
    errorDetail: stringField(row, "error_detail"),
    reprocessStatus,
  };
}

function importStatusReceiptFromRow(value: unknown, tenantId: string): ReportImportStatusReceipt {
  const row = tenantRow(value, tenantId, "Import status receipt");
  return {
    receivedAt: stringField(row, "received_at"),
    parsedAt: nullableStringField(row, "parsed_at"),
    completedAt: optionalNullableStringField(row, "completed_at"),
    externalDependencyFailedAt: nullableStringField(row, "external_dependency_failed_at"),
    deadLetteredAt: nullableStringField(row, "dead_lettered_at"),
  };
}

function isImportReceiptTerminal(receipt: ReportImportStatusReceipt | null): boolean {
  return (
    receipt !== null &&
    (receipt.completedAt !== null || receipt.parsedAt !== null || receipt.deadLetteredAt !== null)
  );
}

function deriveImportStatusState(
  reports: readonly ReportImportStatusReport[],
  triageItems: readonly ReportImportStatusTriageItem[],
  receipt: ReportImportStatusReceipt | null,
): ReportImportStatus["state"] {
  if (!isImportReceiptTerminal(receipt)) return "pending";
  if (reports.length > 0) return "stored";
  if (triageItems.length > 0) {
    return triageItems.every((item) => item.kind === "duplicate") ? "duplicate" : "triage";
  }
  return "failed";
}

function requiredObjectKey(value: string): string {
  const key = value.trim();
  if (key.length === 0) throw new Error("objectKey is required");
  return key;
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
  if (tenantId.length === 0) throw new Error("tenantId is required");
  return tenantId;
}

function requiredPolicyDomain(value: string): string {
  const policyDomain = value.trim().toLowerCase();
  if (policyDomain.length === 0) throw new Error("policyDomain is required");
  return policyDomain;
}

function requiredLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("limit must be a safe integer from 1 through 100");
  }
  return value;
}

function tenantRow(value: unknown, tenantId: string, label: string): Record<string, unknown> {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error(`${label} query crossed its tenant boundary`);
  }
  return value;
}

function stringField(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== "string") throw new Error(`Invalid ${field}`);
  return value;
}

function nullableStringField(row: Record<string, unknown>, field: string): string | null {
  const value = row[field];
  if (value !== null && typeof value !== "string") {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function positiveInteger(row: Record<string, unknown>, field: string): number {
  const value = nonNegativeInteger(row, field);
  if (value < 1) throw new Error(`Invalid ${field}`);
  return value;
}

function nullablePositiveInteger(row: Record<string, unknown>, field: string): number | null {
  return row[field] === null ? null : positiveInteger(row, field);
}

function requiredReportId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("reportId must be a positive safe integer");
  }
  return value;
}

function nullableNonNegativeInteger(row: Record<string, unknown>, field: string): number | null {
  return row[field] === null ? null : nonNegativeInteger(row, field);
}

function optionalNullableStringField(row: Record<string, unknown>, field: string): string | null {
  return row[field] === undefined ? null : nullableStringField(row, field);
}

function optionalNullableNonNegativeInteger(
  row: Record<string, unknown>,
  field: string,
): number | null {
  return row[field] === undefined ? null : nullableNonNegativeInteger(row, field);
}

function optionalNullableBooleanInteger(
  row: Record<string, unknown>,
  field: string,
): boolean | null {
  return row[field] === undefined ? null : nullableBooleanInteger(row, field);
}

function nullableBooleanInteger(row: Record<string, unknown>, field: string): boolean | null {
  const value = row[field];
  if (value === null) return null;
  if (value !== 0 && value !== 1) throw new Error(`Invalid ${field}`);
  return value === 1;
}

function nonNegativeInteger(row: Record<string, unknown>, field: string): number {
  const value = row[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function reportTypeField(row: Record<string, unknown>, field: string): ReportType {
  const value = row[field];
  if (!isReportType(value)) throw new Error(`Invalid ${field}`);
  return value;
}

function nullableReportTypeField(row: Record<string, unknown>, field: string): ReportType | null {
  const value = row[field];
  if (value !== null && !isReportType(value)) throw new Error(`Invalid ${field}`);
  return value;
}

function isReportType(value: unknown): value is ReportType {
  return (
    value === "dmarc-aggregate" ||
    value === "dmarc-failure" ||
    value === "tlsrpt" ||
    value === "unknown"
  );
}

function isTriageKind(value: string): value is TriageBrowserItem["kind"] {
  return (
    value === "unknown" ||
    value === "malformed" ||
    value === "processing-failure" ||
    value === "unmonitored" ||
    value === "unsupported" ||
    value === "archive-missing" ||
    value === "rollup-overflow" ||
    value === "rollup-failed" ||
    value === "dead-letter"
  );
}

function isReprocessStatus(value: string): value is TriageBrowserItem["reprocessStatus"] {
  return (
    value === "pending" || value === "requested" || value === "processing" || value === "resolved"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
