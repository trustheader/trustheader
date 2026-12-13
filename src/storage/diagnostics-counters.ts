export const DIAGNOSTICS_COUNTER_COLUMNS = [
  "tenant_attributed_received_payloads",
  "payloads_with_accepted_report_children",
  "accepted_report_children",
  "resolved_classification_records",
  "active_unresolved",
  "deduplicated_payloads",
  "dead_lettered_payloads",
  "external_dependency_failure_payloads",
] as const;

export type DiagnosticsCounterColumn = (typeof DIAGNOSTICS_COUNTER_COLUMNS)[number];
export type DiagnosticsCounterValues = Record<DiagnosticsCounterColumn, number>;

export interface DiagnosticsDayWindow {
  readonly previousFromDay: string;
  readonly fromDay: string;
  /** Exclusive UTC calendar day. */
  readonly toDay: string;
}

interface WindowComparison {
  readonly projected: DiagnosticsCounterValues;
  readonly authoritative: DiagnosticsCounterValues;
  /** Authoritative minus projected, before repair when returned by rebuild. */
  readonly differences: DiagnosticsCounterValues;
}

export interface CompareResult {
  readonly current: WindowComparison;
  readonly previous: WindowComparison;
}

export interface RebuildResult extends WindowComparison {
  readonly rowsWritten: number;
}

export function diagnosticsCounterDayFor(timestamp: string): string {
  // Writers persist ISO/RFC3339 UTC timestamps; explicit offsets normalize to UTC.
  // SQLite's UTC datetime form is also accepted for imported retained history.
  if (
    !/^\d{4}-\d{2}-\d{2}(?:(?:T.*(?:Z|[+-]\d{2}:\d{2}))|(?: \d{2}:\d{2}:\d{2}(?:\.\d+)?))?$/.test(
      timestamp,
    )
  ) {
    throw new Error("diagnostics counter timestamp is invalid");
  }
  const normalized = timestamp.includes(" ") ? timestamp.replace(" ", "T") + "Z" : timestamp;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) throw new Error("diagnostics counter timestamp is invalid");
  return new Date(parsed).toISOString().slice(0, 10);
}

export function diagnosticsDayWindowFor(now: Date, days: number): DiagnosticsDayWindow {
  if (!Number.isFinite(now.getTime()) || !Number.isSafeInteger(days) || days < 1 || days > 90)
    throw new Error("diagnostics window requires a valid date and 1 to 90 days");
  const midnight = Date.parse(now.toISOString().slice(0, 10));
  const day = (offset: number) =>
    new Date(midnight + offset * 86_400_000).toISOString().slice(0, 10);
  return { previousFromDay: day(1 - 2 * days), fromDay: day(1 - days), toDay: day(1) };
}

/** A single batch reads pre-repair differences and replaces [fromDay, toDay).
 * SQL derives all values inside that transaction; no JS totals race source writes.
 */
export async function rebuildDiagnosticsCounters(
  db: D1Database,
  tenantId: string,
  fromDay: string,
  toDay: string,
): Promise<RebuildResult> {
  requiredTenant(tenantId);
  requiredRange(fromDay, toDay);
  const days = (Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000;
  if (days > 90) throw new Error("diagnostics rebuild requires 1 to 90 days");
  const results = await db.batch([
    db.prepare(comparisonSql).bind(tenantId, fromDay, toDay),
    db
      .prepare(
        "DELETE FROM diagnostics_daily_counters WHERE tenant_id = ? AND day >= ? AND day < ?",
      )
      .bind(tenantId, fromDay, toDay),
    db
      .prepare(`WITH RECURSIVE
      bounds(tenant_id, from_day, to_day) AS (VALUES (?, ?, ?)),
      days(day) AS (SELECT from_day FROM bounds UNION ALL SELECT date(day, '+1 day') FROM days WHERE date(day, '+1 day') < (SELECT to_day FROM bounds)),
      ${authoritativeCtes}
      INSERT INTO diagnostics_daily_counters (tenant_id, day, ${columnList})
      SELECT (SELECT tenant_id FROM bounds), days.day, ${DIAGNOSTICS_COUNTER_COLUMNS.map((column) => `COALESCE(SUM(contributions.${column}), 0)`).join(", ")}
      FROM days LEFT JOIN contributions ON contributions.day = days.day GROUP BY days.day`)
      .bind(tenantId, fromDay, toDay),
  ]);
  return {
    ...comparisonFromRow(results[0]?.results[0]),
    rowsWritten: results[2]?.meta.rows_written ?? 0,
  };
}

/** Both windows share the same batch snapshot, and neither statement writes. */
export async function compareDiagnosticsCounters(
  db: D1Database,
  tenantId: string,
  window: DiagnosticsDayWindow,
): Promise<CompareResult> {
  requiredTenant(tenantId);
  requiredDay(window.previousFromDay);
  if (window.previousFromDay > window.fromDay)
    throw new Error("diagnostics counter window is invalid");
  requiredRange(window.fromDay, window.toDay);
  const results = await db.batch([
    db.prepare(comparisonSql).bind(tenantId, window.fromDay, window.toDay),
    db.prepare(comparisonSql).bind(tenantId, window.previousFromDay, window.fromDay),
  ]);
  return {
    current: comparisonFromRow(results[0]?.results[0]),
    previous: comparisonFromRow(results[1]?.results[0]),
  };
}

// This exact contribution SELECT is also migration 0085's retained-history backfill.
// Keep duplicate MIN over all retained rows, before filtering either window.
const authoritativeContributions = `
SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports WHERE reports.tenant_id = receipt.tenant_id AND reports.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports WHERE reports.tenant_id = receipt.tenant_id AND reports.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key
`;

const columnList = DIAGNOSTICS_COUNTER_COLUMNS.join(", ");
const authoritativeCtes = `
  receipts AS (
    SELECT * FROM ingest_receipt_event
    WHERE tenant_id = (SELECT tenant_id FROM bounds)
      AND received_at >= date((SELECT from_day FROM bounds), '-1 day')
      AND received_at < date((SELECT to_day FROM bounds), '+1 day')
  ),
  reports AS (
    SELECT * FROM report
    WHERE tenant_id = (SELECT tenant_id FROM bounds)
      AND r2_key IN (SELECT r2_key FROM receipts)
  ),
  triage AS (
    SELECT * FROM ingest_triage
    WHERE tenant_id = (SELECT tenant_id FROM bounds)
      AND (
        r2_key IN (SELECT r2_key FROM receipts)
        OR (
          resolved_at IS NOT NULL
          AND resolved_at >= date((SELECT from_day FROM bounds), '-1 day')
          AND resolved_at < date((SELECT to_day FROM bounds), '+1 day')
        )
        OR (
          kind = 'duplicate'
          AND r2_key IN (
            SELECT r2_key FROM ingest_triage
            WHERE tenant_id = (SELECT tenant_id FROM bounds)
              AND kind = 'duplicate'
              AND first_seen_at >= date((SELECT from_day FROM bounds), '-1 day')
              AND first_seen_at < date((SELECT to_day FROM bounds), '+1 day')
          )
        )
      )
  ),
  contributions AS (${authoritativeContributions})`;

const comparisonSql = `WITH bounds(tenant_id, from_day, to_day) AS (VALUES (?, ?, ?)),
  ${authoritativeCtes},
  authoritative AS (SELECT ${DIAGNOSTICS_COUNTER_COLUMNS.map((column) => `COALESCE(SUM(${column}), 0) AS ${column}`).join(", ")}
    FROM contributions WHERE day >= (SELECT from_day FROM bounds) AND day < (SELECT to_day FROM bounds)),
  projected AS (SELECT ${DIAGNOSTICS_COUNTER_COLUMNS.map((column) => `COALESCE(SUM(${column}), 0) AS ${column}`).join(", ")}
    FROM diagnostics_daily_counters WHERE tenant_id = (SELECT tenant_id FROM bounds)
      AND day >= (SELECT from_day FROM bounds) AND day < (SELECT to_day FROM bounds))
  SELECT ${DIAGNOSTICS_COUNTER_COLUMNS.flatMap((column) => [
    `authoritative.${column} AS authoritative_${column}`,
    `projected.${column} AS projected_${column}`,
  ]).join(", ")} FROM authoritative CROSS JOIN projected`;

function comparisonFromRow(value: unknown): WindowComparison {
  if (typeof value !== "object" || value === null)
    throw new Error("diagnostics comparison row missing");
  const row = value as Record<string, unknown>;
  const projected = {} as DiagnosticsCounterValues;
  const authoritative = {} as DiagnosticsCounterValues;
  const differences = {} as DiagnosticsCounterValues;
  for (const column of DIAGNOSTICS_COUNTER_COLUMNS) {
    const actual = row[`authoritative_${column}`];
    const stored = row[`projected_${column}`];
    if (!Number.isSafeInteger(actual) || !Number.isSafeInteger(stored))
      throw new Error("diagnostics counter is invalid");
    authoritative[column] = actual as number;
    projected[column] = stored as number;
    differences[column] = authoritative[column] - projected[column];
  }
  return { projected, authoritative, differences };
}

function requiredTenant(tenantId: string): void {
  if (tenantId.trim() === "") throw new Error("diagnostics tenant is required");
}
function requiredDay(day: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || diagnosticsCounterDayFor(day) !== day)
    throw new Error("diagnostics counter day is invalid");
}
function requiredRange(fromDay: string, toDay: string): void {
  requiredDay(fromDay);
  requiredDay(toDay);
  if (fromDay >= toDay) throw new Error("diagnostics counter window is invalid");
}
