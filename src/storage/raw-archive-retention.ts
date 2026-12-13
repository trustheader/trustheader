import { budgetDecision, type IngestBudgetDecision } from "../ingest/budget";

export const MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN = 32;

export interface RawArchiveSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface RawArchiveRetentionDatabase {
  all<T>(command: RawArchiveSqlCommand): Promise<readonly T[]>;
  batch(commands: readonly RawArchiveSqlCommand[]): Promise<void>;
}

export interface RawArchiveDeleter {
  delete(key: string): Promise<void>;
}

export type RawArchiveRetentionPolicy =
  | { readonly mode: "keep-forever"; readonly retentionDays: null }
  | { readonly mode: "window"; readonly retentionDays: number };

export interface RawArchiveRetentionStoreView {
  readonly store: "dmarc-aggregate" | "tlsrpt";
  readonly label: string;
  readonly effectiveRetentionDays: number | null;
  readonly reclaimableObjects: number;
  readonly measuredReclaimableBytes: number;
  readonly unmeasuredObjects: number;
  readonly oldestReclaimableAt: string | null;
}

export type RawArchiveRetentionSnapshot = RawArchiveRetentionPolicy & {
  readonly measuredAt: string;
  readonly stores: readonly RawArchiveRetentionStoreView[];
};

export interface RawArchiveRetentionReader {
  load(tenantId: string, now: Date): Promise<RawArchiveRetentionSnapshot>;
}

interface RawArchiveRetentionTarget {
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly received_at: string;
  readonly archive_type: "dmarc-aggregate" | "tlsrpt";
  readonly raw_size: number | null;
}

interface RawArchivePreviewRow {
  readonly archive_type: "dmarc-aggregate" | "tlsrpt";
  readonly object_count: number;
  readonly measured_bytes: number;
  readonly unmeasured_object_count: number;
  readonly oldest_received_at: string | null;
}

export type RawArchiveRetentionResult = RawArchiveRetentionPolicy & {
  readonly rawDeleted: number;
  readonly decision: IngestBudgetDecision;
};

export function createD1RawArchiveRetentionDatabase(
  database: D1Database,
): RawArchiveRetentionDatabase {
  return {
    async all<T>(command: RawArchiveSqlCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async batch(commands) {
      await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
    },
  };
}

export function createRawArchiveRetentionReader(
  database: RawArchiveRetentionDatabase,
  retentionDays: string | number | undefined,
): RawArchiveRetentionReader {
  return {
    load(tenantId, now) {
      return previewRawArchiveRetention({
        database,
        tenantId,
        now,
        ...(retentionDays === undefined ? {} : { retentionDays }),
      });
    },
  };
}

export function resolveRawArchiveRetentionPolicy(
  value: string | number | undefined,
): RawArchiveRetentionPolicy {
  if (value === undefined || value === "") {
    return { mode: "keep-forever", retentionDays: null };
  }
  const normalized = typeof value === "string" ? value.trim() : String(value);
  if (!/^[1-9][0-9]*$/u.test(normalized)) {
    throw new Error("RAW_ARCHIVE_RETENTION_DAYS must be a positive integer");
  }
  const retentionDays = Number(normalized);
  if (!Number.isSafeInteger(retentionDays)) {
    throw new Error("RAW_ARCHIVE_RETENTION_DAYS must be a safe integer");
  }
  return { mode: "window", retentionDays };
}

export async function maintainRawArchives(input: {
  readonly database: RawArchiveRetentionDatabase;
  readonly archive: RawArchiveDeleter;
  readonly now: Date;
  readonly retentionDays?: string | number;
}): Promise<RawArchiveRetentionResult> {
  const now = requiredNow(input.now);
  const policy = resolveRawArchiveRetentionPolicy(input.retentionDays);
  if (policy.mode === "keep-forever") {
    return {
      ...policy,
      rawDeleted: 0,
      decision: retentionDecision(0, false),
    };
  }

  const cutoff = retentionCutoff(now, policy.retentionDays);
  const rows = await input.database.all<RawArchiveRetentionTarget>({
    sql: `${rawArchiveCandidateCte("report.received_at < ?")}
      SELECT
        candidate.tenant_id,
        candidate.r2_key,
        MIN(candidate.received_at) AS received_at,
        candidate.archive_type,
        MAX(candidate.raw_size) AS raw_size
      FROM candidates AS candidate
      GROUP BY candidate.tenant_id, candidate.r2_key
      ORDER BY received_at, candidate.tenant_id, candidate.r2_key
      LIMIT ?`,
    params: [cutoff, MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN + 1],
  });
  const selected = rows.slice(0, MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN).map(rawArchiveTarget);
  const deletedAt = new Date(now).toISOString();
  let rawDeleted = 0;
  for (const target of selected) {
    await input.archive.delete(target.r2_key);
    await input.database.batch([
      {
        sql: `UPDATE report
          SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
          WHERE tenant_id = ? AND r2_key = ?`,
        params: [deletedAt, target.tenant_id, target.r2_key],
      },
      {
        sql: `UPDATE ingest_receipt_event
          SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
          WHERE tenant_id = ? AND r2_key = ?`,
        params: [deletedAt, target.tenant_id, target.r2_key],
      },
    ]);
    rawDeleted += 1;
  }

  return {
    ...policy,
    rawDeleted,
    decision: retentionDecision(
      rows.length,
      rows.length > MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN,
    ),
  };
}

export async function previewRawArchiveRetention(input: {
  readonly database: RawArchiveRetentionDatabase;
  readonly tenantId: string;
  readonly now: Date;
  readonly retentionDays?: string | number;
}): Promise<RawArchiveRetentionSnapshot> {
  const now = requiredNow(input.now);
  const tenantId = requiredTenant(input.tenantId);
  const policy = resolveRawArchiveRetentionPolicy(input.retentionDays);
  if (policy.mode === "keep-forever") {
    return snapshot(policy, now, []);
  }

  const rows = await input.database.all<RawArchivePreviewRow>({
    sql: `${rawArchiveCandidateCte("report.tenant_id = ? AND report.received_at < ?")}
      , deduplicated AS (
        SELECT
          report.tenant_id,
          report.r2_key,
          report.archive_type,
          MIN(report.received_at) AS received_at,
          MAX(report.raw_size) AS raw_size
        FROM candidates AS report
        GROUP BY report.tenant_id, report.r2_key
      )
      SELECT
        archive_type,
        COUNT(*) AS object_count,
        COALESCE(SUM(COALESCE(raw_size, 0)), 0) AS measured_bytes,
        SUM(CASE WHEN raw_size IS NULL THEN 1 ELSE 0 END) AS unmeasured_object_count,
        MIN(received_at) AS oldest_received_at
      FROM deduplicated
      GROUP BY archive_type
      ORDER BY archive_type`,
    params: [tenantId, retentionCutoff(now, policy.retentionDays)],
  });
  return snapshot(policy, now, rows.map(previewRow));
}

function rawArchiveCandidateCte(predicate: string): string {
  return `WITH candidates AS (
      SELECT
        report.tenant_id,
        report.r2_key,
        report.received_at,
        report.raw_size,
        CASE
          WHEN report.r2_key LIKE 'raw/dmarc-aggregate/%' THEN 'dmarc-aggregate'
          WHEN report.r2_key LIKE 'raw/tlsrpt/%' THEN 'tlsrpt'
          WHEN report.r2_key LIKE 'raw/unknown/%' THEN report.report_type
        END AS archive_type
      FROM report
      WHERE ${predicate}
        AND report.raw_deleted_at IS NULL
        AND (
          report.r2_key LIKE 'raw/dmarc-aggregate/%'
          OR report.r2_key LIKE 'raw/tlsrpt/%'
          OR report.r2_key LIKE 'raw/unknown/%'
        )
        AND report.report_type IN ('dmarc-aggregate', 'tlsrpt')
        AND NOT EXISTS (
          SELECT 1 FROM report AS failure
          WHERE failure.tenant_id = report.tenant_id
            AND failure.r2_key = report.r2_key
            AND failure.report_type = 'dmarc-failure'
        )
        AND NOT EXISTS (
          SELECT 1 FROM failure_report_purge_tombstone AS purged_failure
          WHERE purged_failure.tenant_id = report.tenant_id
            AND purged_failure.r2_key = report.r2_key
        )
        AND NOT EXISTS (
          SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = report.tenant_id
            AND triage.r2_key = report.r2_key
            AND (
              triage.report_type_hint = 'dmarc-failure'
              OR triage.detected_report_type = 'dmarc-failure'
              OR triage.requested_report_type = 'dmarc-failure'
            )
        )
    )`;
}

function snapshot(
  policy: RawArchiveRetentionPolicy,
  now: number,
  rows: readonly RawArchivePreviewRow[],
): RawArchiveRetentionSnapshot {
  const byType = new Map(rows.map((row) => [row.archive_type, row]));
  return {
    ...policy,
    measuredAt: new Date(now).toISOString(),
    stores: (
      [
        ["dmarc-aggregate", "DMARC aggregate raw archive"],
        ["tlsrpt", "SMTP TLS raw archive"],
      ] as const
    ).map(([store, label]) => {
      const row = byType.get(store);
      return {
        store,
        label,
        effectiveRetentionDays: policy.retentionDays,
        reclaimableObjects: row?.object_count ?? 0,
        measuredReclaimableBytes: row?.measured_bytes ?? 0,
        unmeasuredObjects: row?.unmeasured_object_count ?? 0,
        oldestReclaimableAt: row?.oldest_received_at ?? null,
      };
    }),
  };
}

function previewRow(row: RawArchivePreviewRow): RawArchivePreviewRow {
  if (
    (row.archive_type !== "dmarc-aggregate" && row.archive_type !== "tlsrpt") ||
    !Number.isSafeInteger(row.object_count) ||
    row.object_count < 0 ||
    !Number.isSafeInteger(row.measured_bytes) ||
    row.measured_bytes < 0 ||
    !Number.isSafeInteger(row.unmeasured_object_count) ||
    row.unmeasured_object_count < 0 ||
    (row.oldest_received_at !== null && !Number.isFinite(Date.parse(row.oldest_received_at)))
  ) {
    throw new Error("raw archive retention preview row is invalid");
  }
  return row;
}

function rawArchiveTarget(row: RawArchiveRetentionTarget): RawArchiveRetentionTarget {
  if (
    requiredTenant(row.tenant_id) === "" ||
    !Number.isFinite(Date.parse(row.received_at)) ||
    (row.archive_type !== "dmarc-aggregate" && row.archive_type !== "tlsrpt") ||
    !rawArchiveKey(row.r2_key, row.archive_type) ||
    (row.raw_size !== null && (!Number.isSafeInteger(row.raw_size) || row.raw_size < 0))
  ) {
    throw new Error("raw archive retention target is invalid");
  }
  return row;
}

function rawArchiveKey(value: string, type: "dmarc-aggregate" | "tlsrpt"): boolean {
  return new RegExp(
    `^raw/(?:${type}|unknown)/\\d{4}-\\d{2}-\\d{2}/[A-Za-z0-9._-]+\\.(?:eml|gz|zip|xml|json)$`,
    "u",
  ).test(value);
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("tenantId is required");
  return tenantId;
}

function requiredNow(value: Date): number {
  const now = value.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");
  return now;
}

function retentionCutoff(now: number, days: number): string {
  const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new Error("RAW_ARCHIVE_RETENTION_DAYS produces an invalid cutoff");
  }
  return cutoff.toISOString();
}

function retentionDecision(attempted: number, deferred: boolean): IngestBudgetDecision {
  return budgetDecision({
    dimension: "raw-archive-retention-targets",
    scope: "retention-window",
    maximum: MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN,
    attempted,
    disposition: deferred ? "defer" : "admit",
    reason: deferred
      ? "raw-archive-retention-work-deferred"
      : "raw-archive-retention-work-complete",
  });
}
