import { budgetDecision, type IngestBudgetDecision } from "../ingest/budget";
import { RECEIPT_EVENT_RETENTION_DAYS } from "./receipt-events";

export const RESOLVED_ARCHIVE_RAW_RETENTION_DAYS = 30;
export const RESOLVED_ARCHIVE_LIFECYCLE_RETENTION_DAYS = RECEIPT_EVENT_RETENTION_DAYS;
export const MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN = 32;

export interface ResolvedArchiveSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ResolvedArchiveRetentionDatabase {
  all(command: ResolvedArchiveSqlCommand): Promise<readonly ResolvedArchiveRetentionTarget[]>;
  run(command: ResolvedArchiveSqlCommand): Promise<{ readonly changes: number }>;
  batch(commands: readonly ResolvedArchiveSqlCommand[]): Promise<void>;
}

export interface ResolvedArchiveDeleter {
  delete(key: string): Promise<void>;
}

export interface ResolvedArchiveRetentionTarget {
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly received_at: string;
  readonly raw_present: number;
  readonly action: "delete-raw" | "delete-lifecycle";
}

export interface ResolvedArchiveRetentionResult {
  readonly rawDeleted: number;
  readonly lifecycleDeleted: number;
  readonly decision: IngestBudgetDecision;
}

export function createD1ResolvedArchiveRetentionDatabase(
  database: D1Database,
): ResolvedArchiveRetentionDatabase {
  return {
    async all(command): Promise<readonly ResolvedArchiveRetentionTarget[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<ResolvedArchiveRetentionTarget>();
      return result.results;
    },
    async run(command) {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
      return { changes: result.meta.changes };
    },
    async batch(commands) {
      await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
    },
  };
}

/**
 * Expires only raw objects whose receipt resolved to an honest tenant but produced no accepted
 * report child. The receipt is the unique raw lifecycle; triage rows merely establish its outcome.
 * Lifecycle expiry remains the separate 90-day receipt-event policy.
 */
export async function maintainResolvedNonReportArchives(input: {
  readonly database: ResolvedArchiveRetentionDatabase;
  readonly archive: ResolvedArchiveDeleter;
  readonly now: Date;
}): Promise<ResolvedArchiveRetentionResult> {
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");

  const rawCutoff = new Date(
    now - RESOLVED_ARCHIVE_RAW_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const lifecycleCutoff = new Date(
    now - RESOLVED_ARCHIVE_LIFECYCLE_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const rows = await input.database.all({
    sql: `SELECT
        receipt.tenant_id,
        receipt.r2_key,
        receipt.received_at,
        CASE WHEN receipt.raw_deleted_at IS NULL THEN 1 ELSE 0 END AS raw_present,
        CASE
          WHEN receipt.received_at < ? THEN 'delete-lifecycle'
          ELSE 'delete-raw'
        END AS action
      FROM ingest_receipt_event AS receipt
      WHERE (receipt.received_at < ?
          OR (receipt.raw_deleted_at IS NULL AND receipt.received_at < ?))
        AND NOT EXISTS (
          SELECT 1
          FROM report AS accepted
          WHERE accepted.tenant_id = receipt.tenant_id
            AND accepted.r2_key = receipt.r2_key
        )
        AND EXISTS (
          SELECT 1
          FROM ingest_triage AS triage
          WHERE receipt.tenant_id = triage.tenant_id
            AND receipt.r2_key = triage.r2_key
            AND (
              triage.kind IN ('unknown', 'malformed')
              OR (triage.kind = 'duplicate' AND triage.error_code = 'duplicate-report')
            )
        )
      ORDER BY receipt.received_at, receipt.tenant_id, receipt.r2_key
      LIMIT ?`,
    params: [
      lifecycleCutoff,
      lifecycleCutoff,
      rawCutoff,
      MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN + 1,
    ],
  });

  const selected = rows.slice(0, MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN).map(retentionTarget);
  const observedAt = new Date(now).toISOString();
  let rawDeleted = 0;
  let lifecycleDeleted = 0;
  for (const target of selected) {
    if (target.raw_present === 1) {
      await input.archive.delete(target.r2_key);
      rawDeleted += 1;
    }
    if (target.action === "delete-lifecycle") {
      await input.database.batch([
        {
          sql: `DELETE FROM ingest_triage
            WHERE tenant_id = ? AND r2_key = ?`,
          params: [target.tenant_id, target.r2_key],
        },
        {
          sql: `DELETE FROM ingest_receipt_event
            WHERE tenant_id = ? AND r2_key = ?`,
          params: [target.tenant_id, target.r2_key],
        },
      ]);
      lifecycleDeleted += 1;
      continue;
    }
    await input.database.run({
      sql: `UPDATE ingest_receipt_event
        SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
        WHERE tenant_id = ? AND r2_key = ?`,
      params: [observedAt, target.tenant_id, target.r2_key],
    });
  }

  const deferred = rows.length > MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN;
  return {
    rawDeleted,
    lifecycleDeleted,
    decision: budgetDecision({
      dimension: "resolved-non-report-archive-targets",
      scope: "retention-window",
      maximum: MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN,
      attempted: rows.length,
      disposition: deferred ? "defer" : "admit",
      reason: deferred
        ? "resolved-non-report-retention-work-deferred"
        : "resolved-non-report-retention-work-complete",
    }),
  };
}

function retentionTarget(row: ResolvedArchiveRetentionTarget): ResolvedArchiveRetentionTarget {
  if (
    requiredTenant(row.tenant_id) === "" ||
    !Number.isFinite(Date.parse(row.received_at)) ||
    (row.raw_present !== 0 && row.raw_present !== 1) ||
    (row.action !== "delete-raw" && row.action !== "delete-lifecycle") ||
    !/^raw\/(?:dmarc-aggregate|dmarc-failure|tlsrpt|unknown)\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.(?:eml|gz|zip|xml|json)$/u.test(
      row.r2_key,
    )
  ) {
    throw new Error("resolved archive retention target is invalid");
  }
  if (row.action === "delete-raw" && row.raw_present !== 1) {
    throw new Error("resolved archive raw deletion target has no retained raw object");
  }
  return row;
}

function requiredTenant(value: string): string {
  return typeof value === "string" ? value.trim() : "";
}
