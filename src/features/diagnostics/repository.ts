import type { TenantDatabase, TenantStatement } from "../../data/tenant";

const MAX_THROUGHPUT_ROWS = 500;

export interface DiagnosticsWindow {
  readonly from: string;
  readonly to: string;
  readonly previousFrom: string;
}

export interface DiagnosticsSnapshot {
  readonly totals: {
    readonly received: number;
    readonly parsed: number;
    readonly parsedRate: number | null;
    readonly deduped: number;
    readonly failed: number;
    readonly previousFailed: number;
    readonly unknown: number;
  };
  readonly alerts: readonly never[];
  readonly failureCategories: {
    readonly malformed: number;
    readonly internal: number;
    readonly externalDependency: number;
  };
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
      const categoryRow = await prepareDiagnosticsScoped(database, tenant, categorySql, [
        window.from,
        window.to,
      ]).first();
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
      // Query the applied alert history before declaring active alert state unavailable. Its schema
      // records delivery state, not a firing/resolution lifecycle, so history cannot be presented as
      // active alerts without fabricating a state transition.
      await prepareDiagnosticsScoped(database, tenant, pipelineAlertHistorySql, [
        window.from,
        window.to,
      ]).all();

      const totals = totalsFromRow(totalsRow);
      return {
        totals: {
          ...totals,
          parsedRate: totals.received === 0 ? 0 : (totals.parsed / totals.received) * 100,
        },
        alerts: [],
        failureCategories: categoriesFromRow(categoryRow),
        throughput: {
          byReporter: throughputRows(reporterRows.results, tenant, "reporter"),
          byDomain: throughputRows(domainRows.results, tenant, "domain"),
        },
        unavailable: {
          alerts:
            "Stored alert history records delivery, not whether an alert remains active or resolved.",
          preTenantDependencyFailures:
            "Dependency failures before recipient resolution cannot be attributed to a tenant and are excluded.",
          throughputFailures:
            "Per-domain receipt attribution and per-reporter malformed or deduplicated outcomes are not retained.",
        },
      };
    },
  };
}

const totalsSql = `
  WITH window (tenant_id, from_at, to_at, previous_from_at) AS (VALUES (?, ?, ?, ?))
  SELECT
    (SELECT COUNT(*) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window) AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS received,
    (SELECT COUNT(*) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window) AND parsed_at IS NOT NULL
        AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS parsed,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'duplicate'
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS deduped,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'unknown'
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS unknown,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind IN (
          'malformed', 'unsupported', 'archive-missing', 'rollup-overflow', 'rollup-failed', 'dead-letter'
        ) AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS failed,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind IN (
          'malformed', 'unsupported', 'archive-missing', 'rollup-overflow', 'rollup-failed', 'dead-letter'
        ) AND first_seen_at >= (SELECT previous_from_at FROM window)
        AND first_seen_at < (SELECT from_at FROM window)) AS previous_failed
`;

const categorySql = `
  WITH window (tenant_id, from_at, to_at) AS (VALUES (?, ?, ?))
  SELECT
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'malformed'
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS malformed,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind IN ('archive-missing', 'rollup-overflow', 'rollup-failed')
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS internal,
    (SELECT COUNT(*) FROM ingest_receipt_event
      WHERE tenant_id = (SELECT tenant_id FROM window)
        AND external_dependency_failed_at IS NOT NULL
        AND received_at >= (SELECT from_at FROM window)
        AND received_at < (SELECT to_at FROM window)) AS external_dependency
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
  SELECT event.tenant_id, event.id
  FROM alert_event AS event
  INNER JOIN alert_rule AS rule
    ON rule.tenant_id = event.tenant_id
   AND rule.id = event.alert_rule_id
  WHERE event.tenant_id = ?
    AND rule.rule_type = 'ingest-pipeline-health'
    AND event.created_at >= ?
    AND event.created_at < ?
  ORDER BY event.created_at DESC, event.id DESC
  LIMIT 501
`;

function totalsFromRow(value: unknown): Omit<DiagnosticsSnapshot["totals"], "parsedRate"> {
  const row = objectRow(value, "diagnostics totals");
  const parsed = nonnegativeInteger(row.parsed, "parsed count");
  return {
    received: nonnegativeInteger(row.received, "received count"),
    parsed,
    deduped: nonnegativeInteger(row.deduped, "deduped count"),
    failed: nonnegativeInteger(row.failed, "failed count"),
    previousFailed: nonnegativeInteger(row.previous_failed, "previous failed count"),
    unknown: nonnegativeInteger(row.unknown, "unknown count"),
  };
}

function categoriesFromRow(value: unknown): DiagnosticsSnapshot["failureCategories"] {
  const row = objectRow(value, "diagnostics failure categories");
  return {
    malformed: nonnegativeInteger(row.malformed, "malformed count"),
    internal: nonnegativeInteger(row.internal, "internal count"),
    externalDependency: nonnegativeInteger(row.external_dependency, "external dependency count"),
  };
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

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
