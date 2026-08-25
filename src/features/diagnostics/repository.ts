import type { TenantDatabase, TenantStatement } from "../../data/tenant";

const MAX_THROUGHPUT_ROWS = 500;
const MAX_PIPELINE_ALERT_HISTORY_ROWS = 100;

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

export interface DiagnosticsThroughputRow {
  readonly key: string;
  readonly label: string;
  readonly state: "observed" | "expected-empty";
  readonly received: number | null;
  readonly parsed: number;
  readonly deduped: null;
  readonly failed: null;
  readonly unknown: null;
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
}

/**
 * Reads only applied D1 records. Figures which are not retained remain explicit rather than inferred.
 */
export function createD1DiagnosticsRepository(database: TenantDatabase): DiagnosticsRepository {
  return {
    async load(tenantId, window) {
      const tenant = requiredTenant(tenantId);
      validateWindow(window);

      // D1 shares the Worker's six-connection cap with every other binding. Keep these independent
      // reads sequential: none benefits from concurrency, and a diagnostics page must not consume it.
      const totalsRow = await prepareDiagnosticsScoped(database, tenant, totalsSql, [
        window.from,
        window.to,
        window.previousFrom,
      ]).first();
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

      const totals = totalsFromRow(totalsRow);
      return {
        totals,
        activeUnresolvedByProvenance: provenanceFromRow(provenanceRow),
        lifecycleAnnotations: annotationsFromRow(totalsRow),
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
  };
}

const totalsSql = `
  WITH window (tenant_id, from_at, to_at, previous_from_at) AS (VALUES (?, ?, ?, ?))
  SELECT
    (SELECT COUNT(DISTINCT r2_key) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window) AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS tenant_attributed_received_payloads,
    (SELECT COUNT(DISTINCT report.r2_key) FROM report
      INNER JOIN ingest_receipt_event AS receipt
        ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)) AS payloads_with_accepted_report_children,
    (SELECT COUNT(*) FROM report
      INNER JOIN ingest_receipt_event AS receipt
        ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)) AS accepted_report_children,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND resolved_at IS NOT NULL
        AND resolved_at >= (SELECT from_at FROM window)
        AND resolved_at < (SELECT to_at FROM window)) AS resolved_classification_records,
    (SELECT COUNT(DISTINCT receipt.r2_key)
      FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)
        AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved'))
      AS active_unresolved_current,
    (SELECT COUNT(DISTINCT receipt.r2_key)
      FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT previous_from_at FROM window)
        AND receipt.received_at < (SELECT from_at FROM window)
        AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved'))
      AS active_unresolved_previous,
    (SELECT COUNT(DISTINCT r2_key) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'duplicate'
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS deduplicated_payloads,
    (SELECT COUNT(DISTINCT r2_key) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window) AND dead_lettered_at IS NOT NULL
        AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS dead_lettered_payloads,
    (SELECT COUNT(DISTINCT r2_key) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window)
        AND external_dependency_failed_at IS NOT NULL
        AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS external_dependency_failure_payloads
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

function totalsFromRow(value: unknown): DiagnosticsSnapshot["totals"] {
  const row = objectRow(value, "diagnostics totals");
  const received = nonnegativeInteger(
    row.tenant_attributed_received_payloads,
    "tenant-attributed received payload count",
  );
  const acceptedPayloads = nonnegativeInteger(
    row.payloads_with_accepted_report_children,
    "payloads with accepted report children count",
  );
  return {
    tenantAttributedReceivedPayloads: received,
    payloadsWithAcceptedReportChildren: acceptedPayloads,
    payloadAcceptanceRate: received === 0 ? 0 : (acceptedPayloads / received) * 100,
    activeUnresolvedPayloads: {
      currentWindow: nonnegativeInteger(
        row.active_unresolved_current,
        "active unresolved current count",
      ),
      previousWindow: nonnegativeInteger(
        row.active_unresolved_previous,
        "active unresolved previous count",
      ),
    },
    acceptedReportChildren: nonnegativeInteger(
      row.accepted_report_children,
      "accepted report children count",
    ),
    resolvedClassificationRecords: nonnegativeInteger(
      row.resolved_classification_records,
      "resolved classification record count",
    ),
  };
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

function annotationsFromRow(value: unknown): DiagnosticsSnapshot["lifecycleAnnotations"] {
  const row = objectRow(value, "diagnostics lifecycle annotations");
  return {
    deduplicatedPayloads: nonnegativeInteger(
      row.deduplicated_payloads,
      "deduplicated payload count",
    ),
    deadLetteredPayloads: nonnegativeInteger(
      row.dead_lettered_payloads,
      "dead-lettered payload count",
    ),
    externalDependencyFailurePayloads: nonnegativeInteger(
      row.external_dependency_failure_payloads,
      "external dependency failure payload count",
    ),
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
    const inactiveDomain = kind === "domain" && row.is_active === 0;
    if (kind === "domain" && row.is_active !== 0 && row.is_active !== 1) {
      throw new Error("diagnostics domain active state is invalid");
    }
    return {
      key: `${kind}:${label}`,
      label,
      state: inactiveDomain ? "expected-empty" : "observed",
      received,
      parsed,
      deduped: null,
      failed: null,
      unknown: null,
      detail: inactiveDomain
        ? "This monitored domain is inactive, so zero parsed reports are expected. Receipt totals are unavailable."
        : "Received and parsed payloads are measured at the retained receipt boundary; other outcomes remain unavailable per reporter.",
    };
  });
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
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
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
