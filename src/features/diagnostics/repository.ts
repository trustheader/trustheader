import type { TenantDatabase, TenantStatement } from "../../data/tenant";
import {
  DIAGNOSTICS_COUNTER_COLUMNS,
  type DiagnosticsCounterValues,
  type RebuildResult,
  rebuildDiagnosticsCounters,
} from "../../storage/diagnostics-counters";

const MAX_THROUGHPUT_ROWS = 500;
const MAX_PIPELINE_ALERT_HISTORY_ROWS = 100;
const MAX_DIAGNOSTICS_PROJECTION_DAYS = 60;

/**
 * Release A retains the incumbent result while returning its signed difference from the daily
 * projection. Release B changes this one value, which is also the complete read-path rollback.
 */
type DiagnosticsTotalsSource = "dual-read" | "projection";
export const DIAGNOSTICS_TOTALS_SOURCE = "projection" as const;

export interface DiagnosticsWindow {
  readonly from: string;
  readonly to: string;
  readonly previousFrom: string;
}

export interface DiagnosticsSnapshot {
  readonly totals: {
    readonly tenantAttributedReceivedPayloads: number;
    readonly payloadsWithAcceptedReportChildren: number;
    readonly payloadAcceptanceRate: number;
    readonly activeUnresolvedPayloads: {
      readonly currentWindow: number;
      readonly previousWindow: number;
    };
    readonly acceptedReportChildren: number;
    readonly resolvedClassificationRecords: number;
  };
  readonly activeUnresolvedByProvenance: {
    readonly "campaign-operator": number;
    readonly "structurally-invalid-non-report": number;
    readonly "standards-shaped-parser-routing-gap": number;
    readonly unavailable: number;
  };
  readonly lifecycleAnnotations: {
    readonly deduplicatedPayloads: number;
    readonly deadLetteredPayloads: number;
    readonly externalDependencyFailurePayloads: number;
  };
  /**
   * The projection is observed alongside the incumbent totals until root switches the served
   * value. Differences are incumbent minus projection, so a non-zero value is evidence of drift.
   */
  readonly dualRead: DiagnosticsDualRead;
  readonly retainedPayloadClasses: {
    readonly standardsShapedNoStoredChild: number;
    readonly acceptedChildLifecycleHistory: number;
    readonly explicitHardeningRejections: number;
    readonly attachmentFreeOrNonReport: number;
    readonly opaqueRetryOrUnavailable: number;
  };
  readonly pipelineAlertHistory: readonly DiagnosticsPipelineAlertDelivery[];
  readonly throughput: {
    readonly byReporter: readonly DiagnosticsThroughputRow[];
    readonly byDomain: readonly DiagnosticsThroughputRow[];
  };
  readonly unavailable: Readonly<Record<string, string>>;
}

export type DiagnosticsDualRead =
  | {
      readonly served: "incumbent";
      readonly projected: {
        readonly currentWindow: DiagnosticsCounterValues;
        readonly previousWindow: DiagnosticsCounterValues;
      };
      readonly differences: {
        readonly currentWindow: DiagnosticsCounterValues;
        readonly previousWindow: DiagnosticsCounterValues;
      };
    }
  | { readonly served: "projection" };

export interface DiagnosticsThroughputRow {
  readonly key: string;
  readonly label: string;
  readonly state: "observed" | "expected-empty" | "unknown";
  readonly received: number | null;
  readonly parsed: number;
  readonly deduped: number | null;
  readonly failed: number | null;
  readonly unknown: number | null;
  readonly detail: string | null;
}

export interface DiagnosticsPipelineAlertDelivery {
  readonly eventId: number;
  readonly eventType: string;
  readonly severity: "critical" | "warn" | "info";
  readonly detail: string | null;
  readonly createdAt: string;
  readonly deliveryState: "pending" | "delivered" | "digested" | "failed";
}

export interface DiagnosticsRepository {
  load(tenantId: string, window: DiagnosticsWindow): Promise<DiagnosticsSnapshot>;
  rebuild(tenantId: string, fromDay: string, toDay: string): Promise<RebuildResult>;
}

/**
 * Reads only applied D1 records. Figures which are not retained remain explicit rather than inferred.
 */
export function createD1DiagnosticsRepository(database: TenantDatabase): DiagnosticsRepository {
  return {
    async load(tenantId, window) {
      const tenant = requiredTenant(tenantId);
      validateWindow(window);

      const previousFromDay = windowDay(window.previousFrom);
      const fromDay = windowDay(window.from);
      const toDay = windowDay(window.to);

      // D1 shares the Worker's six-connection cap with every other binding. Keep these independent
      // reads sequential: none benefits from concurrency, and a diagnostics page must not consume it.
      const incumbentRow =
        selectedTotalsSource() === "dual-read"
          ? await prepareDiagnosticsScoped(database, tenant, totalsSql, [
              window.previousFrom,
              window.from,
              window.to,
            ]).first()
          : null;
      const projectionRows = await prepareDiagnosticsScoped(database, tenant, projectionTotalsSql, [
        previousFromDay,
        fromDay,
        toDay,
      ]).all();
      const provenanceRow = await prepareDiagnosticsScoped(database, tenant, provenanceSql, [
        window.from,
        window.to,
      ]).first();
      const retainedPayloadClassesRow = await prepareDiagnosticsScoped(
        database,
        tenant,
        retainedPayloadClassesSql,
        [window.from, window.to],
      ).first();
      const reporterRows = await prepareDiagnosticsScoped(database, tenant, reporterThroughputSql, [
        window.from,
        window.to,
        MAX_THROUGHPUT_ROWS + 1,
      ]).all();
      const domainRows = await prepareDiagnosticsScoped(database, tenant, domainThroughputSql, [
        window.from,
        window.to,
        MAX_THROUGHPUT_ROWS + 1,
      ]).all();
      const pipelineAlertHistoryRows = await prepareDiagnosticsScoped(
        database,
        tenant,
        pipelineAlertHistorySql,
        [window.from, window.to, MAX_PIPELINE_ALERT_HISTORY_ROWS + 1],
      ).all();

      const projection = projectionFromRows(projectionRows.results, tenant, previousFromDay, toDay);
      const incumbent = incumbentRow === null ? null : incumbentFromRow(incumbentRow);
      const servedCounters =
        selectedTotalsSource() === "projection"
          ? projection.currentWindow
          : requiredIncumbent(incumbent).currentWindow;
      const previousActiveUnresolved =
        selectedTotalsSource() === "projection"
          ? projection.previousWindow.active_unresolved
          : requiredIncumbent(incumbent).previousWindow.active_unresolved;
      return {
        totals: totalsFromCounters(servedCounters, previousActiveUnresolved),
        activeUnresolvedByProvenance: provenanceFromRow(provenanceRow),
        lifecycleAnnotations: annotationsFromCounters(servedCounters),
        dualRead: dualReadFrom(incumbent, projection),
        retainedPayloadClasses: retainedPayloadClassesFromRow(retainedPayloadClassesRow),
        pipelineAlertHistory: pipelineAlertHistoryFromRows(
          pipelineAlertHistoryRows.results,
          tenant,
        ),
        throughput: {
          byReporter: throughputRows(reporterRows.results, tenant, "reporter"),
          byDomain: throughputRows(domainRows.results, tenant, "domain"),
        },
        unavailable: {
          preTenantDependencyFailures:
            "Dependency failures before recipient resolution cannot be attributed to a tenant and are excluded.",
          throughputFailures:
            "Per-domain receipt attribution and per-reporter lifecycle annotations are not retained.",
        },
      };
    },
    async rebuild(tenantId, fromDay, toDay) {
      return rebuildDiagnosticsCounters(
        database as D1Database,
        requiredTenant(tenantId),
        fromDay,
        toDay,
      );
    },
  };
}

export const totalsSql = `
  WITH window (tenant_id, previous_from_at, from_at, to_at) AS (VALUES (?, ?, ?, ?)),
  duplicates AS (
    SELECT r2_key, MIN(first_seen_at) AS first_seen_at
    FROM ingest_triage INDEXED BY ingest_triage_by_tenant_kind
    WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'duplicate'
    GROUP BY r2_key
    HAVING MIN(first_seen_at) >= (SELECT previous_from_at FROM window)
      AND MIN(first_seen_at) < (SELECT to_at FROM window)
  ),
  receipt_totals AS (
    SELECT
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) THEN 1 END) AS current_received,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) THEN 1 END) AS previous_received,
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) AND dead_lettered_at IS NOT NULL THEN 1 END) AS current_dead_lettered,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) AND dead_lettered_at IS NOT NULL THEN 1 END) AS previous_dead_lettered,
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) AND external_dependency_failed_at IS NOT NULL THEN 1 END) AS current_external_failure,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) AND external_dependency_failed_at IS NOT NULL THEN 1 END) AS previous_external_failure
    FROM ingest_receipt_event
    WHERE tenant_id = (SELECT tenant_id FROM window)
      AND received_at >= (SELECT previous_from_at FROM window)
      AND received_at < (SELECT to_at FROM window)
  ),
  accepted_report_children AS (
    SELECT report.r2_key, receipt.received_at, COUNT(*) AS child_count
    FROM report
    INNER JOIN ingest_receipt_event AS receipt
      ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
    WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
      AND receipt.received_at >= (SELECT previous_from_at FROM window)
      AND receipt.received_at < (SELECT to_at FROM window)
    GROUP BY report.r2_key, receipt.received_at
  ),
  triage_totals AS (
    SELECT
      COUNT(CASE WHEN resolved_at IS NOT NULL AND resolved_at >= (SELECT from_at FROM window)
        AND resolved_at < (SELECT to_at FROM window) THEN 1 END) AS current_resolved,
      COUNT(CASE WHEN resolved_at IS NOT NULL AND resolved_at >= (SELECT previous_from_at FROM window)
        AND resolved_at < (SELECT from_at FROM window) THEN 1 END) AS previous_resolved
    FROM ingest_triage
    WHERE tenant_id = (SELECT tenant_id FROM window)
      AND resolved_at >= (SELECT previous_from_at FROM window)
      AND resolved_at < (SELECT to_at FROM window)
  )
  SELECT
    (SELECT current_received FROM receipt_totals) AS current_tenant_attributed_received_payloads,
    (SELECT previous_received FROM receipt_totals) AS previous_tenant_attributed_received_payloads,
    (SELECT COUNT(*) FROM accepted_report_children WHERE received_at >= (SELECT from_at FROM window)) AS current_payloads_with_accepted_report_children,
    (SELECT COUNT(*) FROM accepted_report_children WHERE received_at < (SELECT from_at FROM window)) AS previous_payloads_with_accepted_report_children,
    (SELECT COALESCE(SUM(child_count), 0) FROM accepted_report_children WHERE received_at >= (SELECT from_at FROM window)) AS current_accepted_report_children,
    (SELECT COALESCE(SUM(child_count), 0) FROM accepted_report_children WHERE received_at < (SELECT from_at FROM window)) AS previous_accepted_report_children,
    (SELECT current_resolved FROM triage_totals) AS current_resolved_classification_records,
    (SELECT previous_resolved FROM triage_totals) AS previous_resolved_classification_records,
    (SELECT COUNT(DISTINCT receipt.r2_key) FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window) AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window) AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved')) AS current_active_unresolved,
    (SELECT COUNT(DISTINCT receipt.r2_key) FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window) AND receipt.received_at >= (SELECT previous_from_at FROM window)
        AND receipt.received_at < (SELECT from_at FROM window) AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved')) AS previous_active_unresolved,
    (SELECT COUNT(*) FROM duplicates WHERE first_seen_at >= (SELECT from_at FROM window)
      AND first_seen_at < (SELECT to_at FROM window)) AS current_deduplicated_payloads,
    (SELECT COUNT(*) FROM duplicates WHERE first_seen_at >= (SELECT previous_from_at FROM window)
      AND first_seen_at < (SELECT from_at FROM window)) AS previous_deduplicated_payloads,
    (SELECT current_dead_lettered FROM receipt_totals) AS current_dead_lettered_payloads,
    (SELECT previous_dead_lettered FROM receipt_totals) AS previous_dead_lettered_payloads,
    (SELECT current_external_failure FROM receipt_totals) AS current_external_dependency_failure_payloads,
    (SELECT previous_external_failure FROM receipt_totals) AS previous_external_dependency_failure_payloads
`;

/**
 * Daily rows are bounded by the two adjacent 30-day windows. Keep the limit as a defensive
 * measured-row ceiling even though the tenant/day primary key makes a valid request at most 60
 * rows. The incumbent totalsSql above remains intact for rollback and is still the served source.
 */
export const projectionTotalsSql = `
  WITH bounds (tenant_id, previous_from_day, from_day, to_day) AS (VALUES (?, ?, ?, ?))
  SELECT
    tenant_id,
    CASE WHEN day < (SELECT from_day FROM bounds) THEN 'previous' ELSE 'current' END AS window,
    COALESCE(SUM(tenant_attributed_received_payloads), 0) AS tenant_attributed_received_payloads,
    COALESCE(SUM(payloads_with_accepted_report_children), 0) AS payloads_with_accepted_report_children,
    COALESCE(SUM(accepted_report_children), 0) AS accepted_report_children,
    COALESCE(SUM(resolved_classification_records), 0) AS resolved_classification_records,
    COALESCE(SUM(active_unresolved), 0) AS active_unresolved,
    COALESCE(SUM(deduplicated_payloads), 0) AS deduplicated_payloads,
    COALESCE(SUM(dead_lettered_payloads), 0) AS dead_lettered_payloads,
    COALESCE(SUM(external_dependency_failure_payloads), 0) AS external_dependency_failure_payloads
  FROM diagnostics_daily_counters
  WHERE tenant_id = (SELECT tenant_id FROM bounds)
    AND day >= (SELECT previous_from_day FROM bounds)
    AND day < (SELECT to_day FROM bounds)
  GROUP BY tenant_id,
    CASE WHEN day < (SELECT from_day FROM bounds) THEN 'previous' ELSE 'current' END
  LIMIT 2
`;

const provenanceSql = `
  WITH window (tenant_id, from_at, to_at) AS (VALUES (?, ?, ?))
  SELECT
    SUM(CASE WHEN receipt.diagnostics_provenance_category = 'campaign-operator' THEN 1 ELSE 0 END)
      AS campaign_operator,
    SUM(CASE WHEN receipt.diagnostics_provenance_category = 'structurally-invalid-non-report' THEN 1 ELSE 0 END)
      AS structurally_invalid_non_report,
    SUM(CASE WHEN receipt.diagnostics_provenance_category = 'standards-shaped-parser-routing-gap' THEN 1 ELSE 0 END)
      AS standards_shaped_parser_routing_gap,
    SUM(CASE WHEN receipt.diagnostics_provenance_category = 'unavailable' THEN 1 ELSE 0 END)
      AS unavailable
  FROM ingest_receipt_event AS receipt
  WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
    AND receipt.received_at >= (SELECT from_at FROM window)
    AND receipt.received_at < (SELECT to_at FROM window)
    AND EXISTS (SELECT 1 FROM ingest_triage AS triage
      WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
        AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved')
`;

const retainedPayloadClassesSql = `
  WITH window (tenant_id, from_at, to_at) AS (VALUES (?, ?, ?)),
  triage_row AS (
    SELECT
      triage.tenant_id,
      triage.r2_key,
      triage.sha256,
      triage.kind,
      triage.attachment_index,
      triage.attachment_content_type,
      triage.error_code,
      triage.reconciliation_target_type,
      CASE WHEN EXISTS (
        SELECT 1 FROM report AS child
        WHERE child.tenant_id = triage.tenant_id AND child.r2_key = triage.r2_key
      ) THEN 1 ELSE 0 END AS has_accepted_child
    FROM ingest_triage AS triage
    WHERE triage.tenant_id = (SELECT tenant_id FROM window)
      AND triage.received_at >= (SELECT from_at FROM window)
      AND triage.received_at < (SELECT to_at FROM window)
      AND (
        triage.kind = 'unknown'
        OR triage.kind IN ('malformed', 'dead-letter')
        OR triage.error_code IN ('malformed-input', 'dead-letter')
      )
  ),
  payload AS (
    SELECT
      triage.sha256,
      MAX(triage.has_accepted_child) AS has_accepted_child,
      MAX(CASE WHEN triage.error_code IN (
        'doctype-or-entity', 'decompressed-size-exceeded', 'container-depth-exceeded'
      ) THEN 1 ELSE 0 END) AS hardened_rejection,
      MAX(CASE WHEN triage.reconciliation_target_type = 'tlsrpt' THEN 1 ELSE 0 END)
        AS tlsrpt_candidate,
      MAX(CASE WHEN triage.reconciliation_target_type = 'dmarc-failure'
        OR triage.attachment_content_type IN ('message/feedback-report', 'text/rfc822-headers')
        THEN 1 ELSE 0 END) AS failure_candidate,
      MAX(CASE WHEN triage.kind = 'unknown'
        AND (
          (triage.attachment_content_type IS NULL AND triage.attachment_index = 0)
          OR triage.attachment_content_type = 'application/gzip'
        )
        THEN 1 ELSE 0 END) AS attachment_free_unknown
    FROM triage_row AS triage
    GROUP BY triage.sha256
  )
  SELECT
    SUM(CASE WHEN has_accepted_child = 0
      AND hardened_rejection = 0
      AND (tlsrpt_candidate = 1 OR failure_candidate = 1)
      THEN 1 ELSE 0 END) AS standards_shaped_no_stored_child,
    SUM(CASE WHEN has_accepted_child = 1 THEN 1 ELSE 0 END)
      AS accepted_child_lifecycle_history,
    SUM(CASE WHEN has_accepted_child = 0 AND hardened_rejection = 1 THEN 1 ELSE 0 END)
      AS explicit_hardening_rejections,
    SUM(CASE WHEN has_accepted_child = 0
      AND hardened_rejection = 0
      AND tlsrpt_candidate = 0
      AND failure_candidate = 0
      AND attachment_free_unknown = 1
      THEN 1 ELSE 0 END) AS attachment_free_or_non_report,
    SUM(CASE WHEN has_accepted_child = 0
      AND hardened_rejection = 0
      AND tlsrpt_candidate = 0
      AND failure_candidate = 0
      AND attachment_free_unknown = 0
      THEN 1 ELSE 0 END) AS opaque_retry_or_unavailable
  FROM payload
`;

const reporterThroughputSql = `
  SELECT
    tenant_id,
    reporter_domain AS label,
    COUNT(*) AS received,
    SUM(CASE WHEN parsed_at IS NOT NULL THEN 1 ELSE 0 END) AS parsed
  FROM ingest_receipt_event
  WHERE tenant_id = ? AND received_at >= ? AND received_at < ?
  GROUP BY tenant_id, reporter_domain
  ORDER BY received DESC, label ASC
  LIMIT ?
`;

const domainThroughputSql = `
  WITH window (tenant_id, from_at, to_at) AS (VALUES (?, ?, ?))
  SELECT
    domain.tenant_id,
    domain.domain AS label,
    domain.is_active,
    COUNT(report.id) AS parsed
  FROM monitored_domain AS domain
  LEFT JOIN report
    ON report.tenant_id = domain.tenant_id
   AND report.policy_domain = domain.domain
   AND report.received_at >= (SELECT from_at FROM window)
   AND report.received_at < (SELECT to_at FROM window)
  WHERE domain.tenant_id = (SELECT tenant_id FROM window)
  GROUP BY domain.tenant_id, domain.domain, domain.is_active
  ORDER BY parsed DESC, label ASC
  LIMIT ?
`;

const pipelineAlertHistorySql = `
  SELECT
    event.tenant_id,
    event.id,
    event.event_type,
    event.severity,
    event.detail,
    event.created_at,
    CASE
      WHEN event.delivery_state = 'digested' THEN 'digested'
      WHEN EXISTS (
        SELECT 1 FROM alert_event_channel AS delivered
        WHERE delivered.tenant_id = event.tenant_id
          AND delivered.event_id = event.id
          AND delivered.state = 'delivered'
      ) THEN 'delivered'
      WHEN EXISTS (
        SELECT 1 FROM alert_event_channel AS pending
        WHERE pending.tenant_id = event.tenant_id
          AND pending.event_id = event.id
          AND pending.state = 'pending'
      ) THEN 'pending'
      WHEN EXISTS (
        SELECT 1 FROM alert_event_channel AS terminal
        WHERE terminal.tenant_id = event.tenant_id
          AND terminal.event_id = event.id
      ) THEN 'failed'
      WHEN event.delivery_state IS NULL AND event.delivered_at IS NULL THEN 'pending'
      WHEN event.delivery_state IS NULL THEN 'delivered'
      ELSE event.delivery_state
    END AS delivery_state
  FROM alert_event AS event
  INNER JOIN alert_rule AS rule
    ON rule.tenant_id = event.tenant_id
   AND rule.id = event.alert_rule_id
  WHERE event.tenant_id = ?
    AND rule.rule_type = 'ingest-pipeline-health'
    AND event.created_at >= ?
    AND event.created_at < ?
  ORDER BY event.created_at DESC, event.id DESC
  LIMIT ?
`;

function totalsFromCounters(
  counters: DiagnosticsCounterValues,
  previousActiveUnresolved: number,
): DiagnosticsSnapshot["totals"] {
  const received = counters.tenant_attributed_received_payloads;
  const acceptedPayloads = nonnegativeInteger(
    counters.payloads_with_accepted_report_children,
    "payloads with accepted report children count",
  );
  return {
    tenantAttributedReceivedPayloads: received,
    payloadsWithAcceptedReportChildren: acceptedPayloads,
    payloadAcceptanceRate: received === 0 ? 0 : (acceptedPayloads / received) * 100,
    activeUnresolvedPayloads: {
      currentWindow: counters.active_unresolved,
      previousWindow: previousActiveUnresolved,
    },
    acceptedReportChildren: counters.accepted_report_children,
    resolvedClassificationRecords: counters.resolved_classification_records,
  };
}

interface IncumbentCounters {
  readonly currentWindow: DiagnosticsCounterValues;
  readonly previousWindow: DiagnosticsCounterValues;
}

function incumbentFromRow(value: unknown): IncumbentCounters {
  const row = objectRow(value, "diagnostics totals");
  return {
    currentWindow: counterValuesFromRow(row, "current_", "current diagnostics total"),
    previousWindow: counterValuesFromRow(row, "previous_", "previous diagnostics total"),
  };
}

function counterValuesFromRow(
  row: Record<string, unknown>,
  prefix: string,
  label: string,
): DiagnosticsCounterValues {
  const values = {} as DiagnosticsCounterValues;
  for (const column of DIAGNOSTICS_COUNTER_COLUMNS) {
    values[column] = nonnegativeInteger(row[`${prefix}${column}`], `${label} ${column}`);
  }
  return values;
}

function projectionFromRows(
  values: readonly unknown[],
  tenantId: string,
  previousFromDay: string,
  toDay: string,
): {
  readonly currentWindow: DiagnosticsCounterValues;
  readonly previousWindow: DiagnosticsCounterValues;
} {
  if (values.length > 2) {
    throw new Error("diagnostics daily counter projection aggregate row limit exceeded");
  }
  if (daysBetween(previousFromDay, toDay) > MAX_DIAGNOSTICS_PROJECTION_DAYS) {
    throw new Error("diagnostics daily counter projection exceeded two windows");
  }

  const currentWindow = emptyCounterValues();
  const previousWindow = emptyCounterValues();
  for (const value of values) {
    const row = objectRow(value, "diagnostics daily counter projection");
    if (row.tenant_id !== tenantId || (row.window !== "current" && row.window !== "previous")) {
      throw new Error("diagnostics daily counter projection row is invalid");
    }
    const target = row.window === "current" ? currentWindow : previousWindow;
    for (const column of DIAGNOSTICS_COUNTER_COLUMNS) {
      target[column] = nonnegativeInteger(row[column], `diagnostics ${column} projection`);
    }
  }
  return { currentWindow, previousWindow };
}

function dualReadFrom(
  incumbent: IncumbentCounters | null,
  projection: {
    readonly currentWindow: DiagnosticsCounterValues;
    readonly previousWindow: DiagnosticsCounterValues;
  },
): DiagnosticsDualRead {
  if (selectedTotalsSource() === "projection") {
    return { served: "projection" };
  }
  const source = requiredIncumbent(incumbent);
  return {
    served: "incumbent",
    projected: projection,
    differences: {
      currentWindow: counterDifferences(source.currentWindow, projection.currentWindow),
      previousWindow: counterDifferences(source.previousWindow, projection.previousWindow),
    },
  };
}

function selectedTotalsSource(): DiagnosticsTotalsSource {
  return DIAGNOSTICS_TOTALS_SOURCE;
}

function requiredIncumbent(value: IncumbentCounters | null): IncumbentCounters {
  if (value === null) throw new Error("incumbent diagnostics totals are missing");
  return value;
}

function emptyCounterValues(): DiagnosticsCounterValues {
  return {
    tenant_attributed_received_payloads: 0,
    payloads_with_accepted_report_children: 0,
    accepted_report_children: 0,
    resolved_classification_records: 0,
    active_unresolved: 0,
    deduplicated_payloads: 0,
    dead_lettered_payloads: 0,
    external_dependency_failure_payloads: 0,
  };
}

function counterDifferences(
  incumbent: DiagnosticsCounterValues,
  projection: DiagnosticsCounterValues,
): DiagnosticsCounterValues {
  const differences = emptyCounterValues();
  for (const column of DIAGNOSTICS_COUNTER_COLUMNS) {
    differences[column] = signedDifference(incumbent[column], projection[column]);
  }
  return differences;
}

function signedDifference(incumbent: number, projection: number): number {
  const difference = incumbent - projection;
  if (!Number.isSafeInteger(difference)) {
    throw new Error("diagnostics counter difference is not an exact integer");
  }
  return difference;
}

function provenanceFromRow(value: unknown): DiagnosticsSnapshot["activeUnresolvedByProvenance"] {
  const row = objectRow(value, "diagnostics active unresolved provenance");
  return {
    "campaign-operator": nonnegativeInteger(row.campaign_operator ?? 0, "campaign/operator count"),
    "structurally-invalid-non-report": nonnegativeInteger(
      row.structurally_invalid_non_report ?? 0,
      "structurally invalid/non-report count",
    ),
    "standards-shaped-parser-routing-gap": nonnegativeInteger(
      row.standards_shaped_parser_routing_gap ?? 0,
      "standards-shaped parser/routing gap count",
    ),
    unavailable: nonnegativeInteger(row.unavailable ?? 0, "unavailable provenance count"),
  };
}

function annotationsFromCounters(
  counters: DiagnosticsCounterValues,
): DiagnosticsSnapshot["lifecycleAnnotations"] {
  return {
    deduplicatedPayloads: counters.deduplicated_payloads,
    deadLetteredPayloads: counters.dead_lettered_payloads,
    externalDependencyFailurePayloads: counters.external_dependency_failure_payloads,
  };
}

function retainedPayloadClassesFromRow(
  value: unknown,
): DiagnosticsSnapshot["retainedPayloadClasses"] {
  const row = objectRow(value, "diagnostics retained payload classes");
  return {
    standardsShapedNoStoredChild: nonnegativeInteger(
      row.standards_shaped_no_stored_child ?? 0,
      "standards-shaped no-stored-child count",
    ),
    acceptedChildLifecycleHistory: nonnegativeInteger(
      row.accepted_child_lifecycle_history ?? 0,
      "accepted-child lifecycle history count",
    ),
    explicitHardeningRejections: nonnegativeInteger(
      row.explicit_hardening_rejections ?? 0,
      "explicit hardening rejection count",
    ),
    attachmentFreeOrNonReport: nonnegativeInteger(
      row.attachment_free_or_non_report ?? 0,
      "attachment-free/non-report count",
    ),
    opaqueRetryOrUnavailable: nonnegativeInteger(
      row.opaque_retry_or_unavailable ?? 0,
      "opaque retry/unavailable count",
    ),
  };
}

function pipelineAlertHistoryFromRows(
  rows: readonly unknown[],
  tenantId: string,
): readonly DiagnosticsPipelineAlertDelivery[] {
  if (rows.length > MAX_PIPELINE_ALERT_HISTORY_ROWS) {
    throw new Error("diagnostics pipeline alert history row limit exceeded");
  }
  return rows.map((value) => {
    const row = objectRow(value, "diagnostics pipeline alert delivery");
    if (
      row.tenant_id !== tenantId ||
      !positiveInteger(row.id) ||
      !isNonemptyString(row.event_type) ||
      !alertSeverity(row.severity) ||
      !nullableString(row.detail) ||
      !canonicalTimestamp(row.created_at) ||
      !deliveryState(row.delivery_state)
    ) {
      throw new Error("diagnostics pipeline alert delivery is invalid");
    }
    return {
      eventId: row.id,
      eventType: row.event_type,
      severity: row.severity,
      detail: row.detail,
      createdAt: row.created_at,
      deliveryState: row.delivery_state,
    };
  });
}

function throughputRows(
  rows: readonly unknown[],
  tenantId: string,
  kind: "reporter" | "domain",
): readonly DiagnosticsThroughputRow[] {
  if (rows.length > MAX_THROUGHPUT_ROWS) {
    throw new Error(`diagnostics ${kind} throughput row limit exceeded`);
  }
  return rows.map((value) => {
    const row = objectRow(value, `diagnostics ${kind} throughput`);
    if (row.tenant_id !== tenantId) {
      throw new Error(`diagnostics ${kind} throughput crossed its tenant boundary`);
    }
    const label = nonemptyString(row.label, `${kind} label`);
    const parsed = nonnegativeInteger(row.parsed, `${kind} parsed count`);
    const received =
      kind === "reporter" ? nonnegativeInteger(row.received, "reporter received count") : null;
    if (kind === "domain" && row.is_active !== 0 && row.is_active !== 1) {
      throw new Error("diagnostics domain active state is invalid");
    }
    const state = throughputState(kind, row.is_active, parsed);
    return {
      key: `${kind}:${label}`,
      label,
      state,
      received,
      parsed,
      deduped: null,
      failed: null,
      unknown: null,
      detail: throughputDetail(kind, state),
    };
  });
}

function throughputState(
  kind: "reporter" | "domain",
  isActive: unknown,
  parsed: number,
): DiagnosticsThroughputRow["state"] {
  if (kind === "reporter") return "observed";
  if (isActive === 0) return "expected-empty";
  return parsed > 0 ? "observed" : "unknown";
}

function throughputDetail(
  kind: "reporter" | "domain",
  state: DiagnosticsThroughputRow["state"],
): string {
  if (kind === "reporter") {
    return "Received and parsed payloads are measured at the retained receipt boundary; other outcomes remain unavailable per reporter.";
  }
  if (state === "expected-empty") {
    return "This monitored domain is inactive, so zero parsed reports are expected. Receipt totals are unavailable.";
  }
  if (state === "observed") {
    return "Parsed reports are counted from stored reports in this window. Receipt and triage totals are unavailable per domain.";
  }
  return "No parsed reports were stored for this active domain in this window. Receipt and triage totals are unavailable per domain; check Reports → Needs triage for domain-attributed triage rows.";
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("diagnostics tenant ID is required");
  return tenant;
}

function prepareDiagnosticsScoped(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: readonly unknown[] = [],
): TenantStatement {
  return database.prepare(sql).bind(requiredTenant(tenantId), ...values);
}

function validateWindow(window: DiagnosticsWindow): void {
  for (const [name, value] of Object.entries(window)) {
    if (
      typeof value !== "string" ||
      !Number.isFinite(Date.parse(value)) ||
      windowDay(value) === ""
    ) {
      throw new Error(`diagnostics ${name} is invalid`);
    }
  }
  if (
    Date.parse(window.previousFrom) > Date.parse(window.from) ||
    Date.parse(window.from) >= Date.parse(window.to)
  ) {
    throw new Error("diagnostics window is invalid");
  }
}

function windowDay(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/u.test(value)) return "";
  return value.slice(0, 10);
}

function daysBetween(fromDay: string, toDay: string): number {
  const difference = Date.parse(`${toDay}T00:00:00.000Z`) - Date.parse(`${fromDay}T00:00:00.000Z`);
  if (!Number.isSafeInteger(difference) || difference < 0 || difference % 86_400_000 !== 0) {
    throw new Error("diagnostics daily counter projection window is invalid");
  }
  return difference / 86_400_000;
}

function objectRow(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value as Record<string, unknown>;
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value as number;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function canonicalTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function alertSeverity(value: unknown): value is DiagnosticsPipelineAlertDelivery["severity"] {
  return value === "critical" || value === "warn" || value === "info";
}

function deliveryState(value: unknown): value is DiagnosticsPipelineAlertDelivery["deliveryState"] {
  return value === "pending" || value === "delivered" || value === "digested" || value === "failed";
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
