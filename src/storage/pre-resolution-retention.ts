import { budgetDecision, type IngestBudgetDecision } from "../ingest/budget";

export const PRE_RESOLUTION_RAW_RETENTION_DAYS = 30;
export const PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS = 90;
export const MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN = 32;

export type PreResolutionOutcome = "unknown" | "inactive" | "removed" | "ambiguous";

export interface PreResolutionSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface PreResolutionArchiveDatabase {
  run(command: PreResolutionSqlCommand): Promise<{ readonly changes: number }>;
  all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]>;
}

export interface PreResolutionArchiveDeleter {
  delete(key: string): Promise<void>;
}

export interface RecordPreResolutionArchiveInput {
  readonly r2Key: string;
  readonly receivedAt: string;
  readonly outcome: PreResolutionOutcome;
  readonly observedAt: string;
}

interface RetentionTargetRow {
  readonly r2_key: string;
  readonly received_at: string;
  readonly raw_present: number;
  readonly action: "delete-raw" | "delete-lifecycle";
}

export interface PreResolutionRetentionResult {
  readonly rawDeleted: number;
  readonly lifecycleDeleted: number;
  readonly decision: IngestBudgetDecision;
}

export function createD1PreResolutionArchiveDatabase(
  database: D1Database,
): PreResolutionArchiveDatabase {
  return {
    async run(command) {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
      return { changes: result.meta.changes };
    },
    async all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
  };
}

export async function recordPreResolutionArchive(
  database: PreResolutionArchiveDatabase,
  input: RecordPreResolutionArchiveInput,
): Promise<"recorded" | "duplicate"> {
  const result = await database.run({
    sql: `INSERT INTO pre_resolution_ingest_archive (
      r2_key, received_at, resolution_outcome, first_observed_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT (r2_key) DO NOTHING`,
    params: [
      requiredArchiveKey(input.r2Key),
      requiredTimestamp(input.receivedAt, "pre-resolution receipt time"),
      requiredOutcome(input.outcome),
      requiredTimestamp(input.observedAt, "pre-resolution observation time"),
    ],
  });
  return result.changes === 0 ? "duplicate" : "recorded";
}

export async function clearPreResolutionArchive(
  database: PreResolutionArchiveDatabase,
  r2Key: string,
): Promise<"cleared" | "absent"> {
  const result = await database.run({
    sql: "DELETE FROM pre_resolution_ingest_archive WHERE r2_key = ?",
    params: [requiredRawArchiveKey(r2Key)],
  });
  return result.changes === 0 ? "absent" : "cleared";
}

export async function maintainPreResolutionArchives(input: {
  readonly database: PreResolutionArchiveDatabase;
  readonly archive: PreResolutionArchiveDeleter;
  readonly now: Date;
}): Promise<PreResolutionRetentionResult> {
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");

  const rawCutoff = cutoff(now, PRE_RESOLUTION_RAW_RETENTION_DAYS);
  const lifecycleCutoff = cutoff(now, PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS);
  const rows = await input.database.all<RetentionTargetRow>({
    sql: `SELECT
      r2_key,
      received_at,
      CASE WHEN raw_deleted_at IS NULL THEN 1 ELSE 0 END AS raw_present,
      CASE
        WHEN received_at <= ? THEN 'delete-lifecycle'
        ELSE 'delete-raw'
      END AS action
    FROM pre_resolution_ingest_archive
    WHERE received_at <= ?
       OR (raw_deleted_at IS NULL AND received_at <= ?)
    ORDER BY received_at, r2_key
    LIMIT ?`,
    params: [
      lifecycleCutoff,
      lifecycleCutoff,
      rawCutoff,
      MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1,
    ],
  });

  const selected = rows.slice(0, MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN).map(retentionTarget);
  let rawDeleted = 0;
  let lifecycleDeleted = 0;
  const observedAt = new Date(now).toISOString();

  for (const target of selected) {
    if (target.raw_present === 1) {
      await input.archive.delete(target.r2_key);
      rawDeleted += 1;
    }

    if (target.action === "delete-lifecycle") {
      await input.database.run({
        sql: "DELETE FROM pre_resolution_ingest_archive WHERE r2_key = ?",
        params: [target.r2_key],
      });
      lifecycleDeleted += 1;
      continue;
    }

    await input.database.run({
      sql: `UPDATE pre_resolution_ingest_archive
        SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
        WHERE r2_key = ?`,
      params: [observedAt, target.r2_key],
    });
  }

  const deferred = rows.length > MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN;
  return {
    rawDeleted,
    lifecycleDeleted,
    decision: budgetDecision({
      dimension: "pre-resolution-archive-targets",
      scope: "retention-window",
      maximum: MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN,
      attempted: rows.length,
      disposition: deferred ? "defer" : "admit",
      reason: deferred
        ? "pre-resolution-retention-work-deferred"
        : "pre-resolution-retention-work-complete",
    }),
  };
}

function retentionTarget(row: RetentionTargetRow): RetentionTargetRow {
  if (
    !Number.isFinite(Date.parse(row.received_at)) ||
    (row.raw_present !== 0 && row.raw_present !== 1) ||
    (row.action !== "delete-raw" && row.action !== "delete-lifecycle")
  ) {
    throw new Error("pre-resolution retention target is invalid");
  }
  requiredArchiveKey(row.r2_key);
  if (row.action === "delete-raw" && row.raw_present !== 1) {
    throw new Error("pre-resolution raw deletion target has no retained raw object");
  }
  return row;
}

function requiredArchiveKey(value: string): string {
  const key = value.trim();
  if (!/^raw\/unknown\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.(?:eml|gz|zip|xml|json)$/u.test(key)) {
    throw new Error("pre-resolution archive key is outside raw/unknown");
  }
  return key;
}

function requiredRawArchiveKey(value: string): string {
  const key = value.trim();
  if (
    !/^raw\/(?:dmarc-aggregate|dmarc-failure|tlsrpt|unknown)\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.(?:eml|gz|zip|xml|json)$/u.test(
      key,
    )
  ) {
    throw new Error("archive key is outside the raw ingest namespace");
  }
  return key;
}

function requiredTimestamp(value: string, label: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} is invalid`);
  return value;
}

function requiredOutcome(value: PreResolutionOutcome): PreResolutionOutcome {
  if (value !== "unknown" && value !== "inactive" && value !== "removed" && value !== "ambiguous") {
    throw new Error("pre-resolution outcome is invalid");
  }
  return value;
}

function cutoff(now: number, days: number): string {
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}
