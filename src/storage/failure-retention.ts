import type { SqlCommand } from "./report-writer";

export const DEFAULT_FAILURE_REPORT_RETENTION_DAYS = 7;
const MAX_FAILURE_REPORT_RETENTION_DAYS = 365;
// Expiry may process both report and triage targets. At three binding calls per
// target plus two selection queries, 16 bounds one page to 98 subrequests.
export const MAX_FAILURE_PURGE_TARGETS_PER_PAGE = 16;
const DEFAULT_PURGE_LIMIT = MAX_FAILURE_PURGE_TARGETS_PER_PAGE;
const DEFAULT_MAX_EXPIRY_BATCHES = 100;

export const FAILURE_REPORT_PRIVACY_NOTICE = {
  retained:
    "Authentication, alignment, source, timing, and domain fields are retained for analysis.",
  discarded:
    "Message content, subjects, unnamed headers, and every address local-part are discarded on receipt.",
  rawArchive:
    "Raw failure reports are an exception to permanent archival: they expire with derived failure-report data because they can contain somebody’s complete message.",
} as const;

export interface FailureRetentionDatabase {
  first<T>(command: SqlCommand): Promise<T | null>;
  all<T>(command: SqlCommand): Promise<readonly T[]>;
  batch(commands: readonly SqlCommand[]): Promise<void>;
}

export interface FailureArchiveDeleter {
  delete(key: string): Promise<void>;
}

export interface FailureRetentionPolicy {
  readonly retentionDays: number;
  readonly maxAgeSeconds: number;
}

interface FailureTargetRow {
  readonly tenant_id: string;
  readonly report_id: number;
  readonly r2_key: string;
}

interface ExpiredFailureTargetRow extends FailureTargetRow {
  readonly received_at: string;
}

interface FailureTriageTargetRow {
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly received_at: string;
}

export interface FailureTriageArchiveTarget {
  readonly tenantId: string;
  readonly r2Key: string;
}

interface PurgeDependencies {
  readonly database: FailureRetentionDatabase;
  readonly archive: FailureArchiveDeleter;
  readonly tenantId: string;
}

type ExpiryTarget =
  | { readonly kind: "report"; readonly row: ExpiredFailureTargetRow }
  | { readonly kind: "triage"; readonly row: FailureTriageTargetRow };

export function createD1FailureRetentionDatabase(db: D1Database): FailureRetentionDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      return db
        .prepare(command.sql)
        .bind(...command.params)
        .first<T>();
    },
    async all<T>(command: SqlCommand): Promise<readonly T[]> {
      const result = await db
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async batch(commands: readonly SqlCommand[]): Promise<void> {
      await db.batch(commands.map((command) => db.prepare(command.sql).bind(...command.params)));
    },
  };
}

export function resolveFailureRetentionPolicy(
  input: { readonly retentionDays?: number } = {},
): FailureRetentionPolicy {
  const retentionDays = input.retentionDays ?? DEFAULT_FAILURE_REPORT_RETENTION_DAYS;
  if (
    !Number.isSafeInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > MAX_FAILURE_REPORT_RETENTION_DAYS
  ) {
    throw new Error("retentionDays must be a safe integer from 1 through 365");
  }
  return {
    retentionDays,
    maxAgeSeconds: retentionDays * 24 * 60 * 60,
  };
}

export async function purgeFailureReport(
  input: PurgeDependencies & { readonly reportId: number },
): Promise<
  | { readonly status: "purged"; readonly reportId: number }
  | { readonly status: "not-found"; readonly reportId: number }
> {
  const tenantId = requiredTenant(input.tenantId);
  const reportId = requiredReportId(input.reportId);
  const row = await input.database.first<FailureTargetRow>({
    sql: `SELECT
        f.tenant_id, f.report_id, r.r2_key
      FROM dmarc_failure_report f
      INNER JOIN report r
        ON r.tenant_id = f.tenant_id AND r.id = f.report_id
      WHERE f.tenant_id = ? AND f.report_id = ?
        AND r.report_type = 'dmarc-failure'
      LIMIT 1`,
    params: [tenantId, reportId],
  });
  if (row === null) return { status: "not-found", reportId };
  const target = failureTarget(row, tenantId);

  await purgeFailureTarget(input, target);
  return { status: "purged", reportId };
}

async function purgeFailureTarget(
  input: PurgeDependencies,
  target: FailureTargetRow,
): Promise<void> {
  // The durable tombstone closes the race with delayed or in-flight processing.
  // INSERT OR IGNORE and the still-present report row preserve an idempotent
  // retry path if either R2 or the derived-store deletion then fails.
  await input.database.batch([tombstoneCommand(target.tenant_id, target.r2_key)]);
  await input.archive.delete(target.r2_key);
  const rawDeletedAt = new Date().toISOString();
  await input.database.batch([
    tombstoneCommand(target.tenant_id, target.r2_key),
    receiptRawDeletedCommand(target, rawDeletedAt),
    ...deletionCommands(target),
  ]);
}

export async function purgeFailureReportsForDomain(
  input: PurgeDependencies & {
    readonly policyDomain: string;
    readonly limit?: number;
  },
): Promise<{
  readonly purgedReportIds: readonly number[];
  readonly hasMore: boolean;
}> {
  const tenantId = requiredTenant(input.tenantId);
  const policyDomain = requiredDomain(input.policyDomain);
  const limit = requiredLimit(input.limit ?? DEFAULT_PURGE_LIMIT);
  const rows = await input.database.all<FailureTargetRow>({
    sql: `SELECT
        f.tenant_id, f.report_id, r.r2_key
      FROM dmarc_failure_report f
      INNER JOIN report r
        ON r.tenant_id = f.tenant_id AND r.id = f.report_id
      WHERE f.tenant_id = ? AND r.report_type = 'dmarc-failure'
        AND lower(COALESCE(f.reported_domain, r.policy_domain)) = ?
      ORDER BY r.received_at, f.report_id
      LIMIT ?`,
    params: [tenantId, policyDomain, limit + 1],
  });
  return purgeTargets(input, rows, limit);
}

export async function expireFailureReports(
  input: PurgeDependencies & {
    readonly now: Date;
    readonly retentionDays?: number;
    readonly limit?: number;
  },
): Promise<{
  readonly purgedReportIds: readonly number[];
  readonly triageArchiveTargets: readonly FailureTriageArchiveTarget[];
  readonly hasMore: boolean;
}> {
  const tenantId = requiredTenant(input.tenantId);
  const policy = resolveFailureRetentionPolicy({
    ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
  });
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");
  const cutoff = new Date(now - policy.maxAgeSeconds * 1000).toISOString();
  const limit = requiredLimit(input.limit ?? DEFAULT_PURGE_LIMIT);
  const rows = await input.database.all<ExpiredFailureTargetRow>({
    sql: `SELECT
        f.tenant_id, f.report_id, r.r2_key, r.received_at
      FROM dmarc_failure_report f
      INNER JOIN report r
        ON r.tenant_id = f.tenant_id AND r.id = f.report_id
      WHERE f.tenant_id = ? AND r.report_type = 'dmarc-failure'
        AND r.received_at <= ?
      ORDER BY r.received_at, f.report_id
      LIMIT ?`,
    params: [tenantId, cutoff, limit + 1],
  });
  const triageRows = await input.database.all<FailureTriageTargetRow>({
    sql: `WITH failure_triage AS (
        SELECT tenant_id, r2_key, received_at
        FROM ingest_triage
        WHERE tenant_id = ?
          AND report_type_hint = 'dmarc-failure'
          AND received_at <= ?
          AND kind IN ('unknown', 'malformed', 'unmonitored', 'duplicate', 'dead-letter', 'processing-failure')
        UNION ALL
        SELECT tenant_id, r2_key, received_at
        FROM ingest_triage
        WHERE tenant_id = ?
          AND detected_report_type = 'dmarc-failure'
          AND received_at <= ?
          AND kind IN ('unknown', 'malformed', 'unmonitored', 'duplicate', 'dead-letter', 'processing-failure')
        UNION ALL
        SELECT tenant_id, r2_key, received_at
        FROM ingest_triage
        WHERE tenant_id = ?
          AND requested_report_type = 'dmarc-failure'
          AND received_at <= ?
          AND kind IN ('unknown', 'malformed', 'unmonitored', 'duplicate', 'dead-letter', 'processing-failure')
      )
      SELECT
        t.tenant_id, t.r2_key, MIN(t.received_at) AS received_at
      FROM failure_triage t
      WHERE NOT EXISTS (
        SELECT 1
        FROM report r
        INNER JOIN dmarc_failure_report f
          ON f.tenant_id = r.tenant_id AND f.report_id = r.id
        WHERE r.tenant_id = t.tenant_id
          AND r.r2_key = t.r2_key
          AND r.report_type = 'dmarc-failure'
      )
      GROUP BY t.tenant_id, t.r2_key
      ORDER BY MIN(t.received_at), t.r2_key
      LIMIT ?`,
    params: [tenantId, cutoff, tenantId, cutoff, tenantId, cutoff, limit + 1],
  });
  const selected = [
    ...rows.map((row): ExpiryTarget => ({ kind: "report", row })),
    ...triageRows.map((row): ExpiryTarget => ({ kind: "triage", row })),
  ]
    .sort(compareExpiryTargets)
    .slice(0, limit);
  const purgedReportIds: number[] = [];
  const triageArchiveTargets: FailureTriageArchiveTarget[] = [];
  for (const target of selected) {
    if (target.kind === "report") {
      const failure = failureTarget(target.row, tenantId);
      await purgeFailureTarget(input, failure);
      purgedReportIds.push(failure.report_id);
      continue;
    }
    const triage = failureTriageArchiveTarget(target.row, tenantId);
    await input.database.batch([tombstoneCommand(triage.tenantId, triage.r2Key)]);
    await input.archive.delete(triage.r2Key);
    const rawDeletedAt = new Date().toISOString();
    await input.database.batch([
      receiptRawDeletedCommand({ tenant_id: triage.tenantId, r2_key: triage.r2Key }, rawDeletedAt),
      {
        sql: "DELETE FROM ingest_triage WHERE tenant_id = ? AND r2_key = ?",
        params: [triage.tenantId, triage.r2Key],
      },
    ]);
    triageArchiveTargets.push(triage);
  }
  return {
    purgedReportIds,
    triageArchiveTargets,
    hasMore: rows.length + triageRows.length > limit,
  };
}

export async function drainExpiredFailureReports(
  input: PurgeDependencies & {
    readonly now: Date;
    readonly retentionDays?: number;
    readonly limit?: number;
    readonly maxBatches?: number;
    readonly checkBudget?: () => void;
  },
): Promise<{
  readonly purgedReportCount: number;
  readonly purgedTriageArchiveCount: number;
  readonly batches: number;
  readonly hasMore: boolean;
}> {
  const maxBatches = input.maxBatches ?? DEFAULT_MAX_EXPIRY_BATCHES;
  if (
    !Number.isSafeInteger(maxBatches) ||
    maxBatches < 1 ||
    maxBatches > DEFAULT_MAX_EXPIRY_BATCHES
  ) {
    throw new Error("maxBatches must be a safe integer from 1 through 100");
  }
  let purgedReportCount = 0;
  let purgedTriageArchiveCount = 0;
  let batches = 0;
  let hasMore: boolean;
  do {
    input.checkBudget?.();
    const result = await expireFailureReports(input);
    batches += 1;
    purgedReportCount += result.purgedReportIds.length;
    purgedTriageArchiveCount += result.triageArchiveTargets.length;
    hasMore = result.hasMore;
  } while (hasMore && batches < maxBatches);
  return {
    purgedReportCount,
    purgedTriageArchiveCount,
    batches,
    hasMore,
  };
}

async function purgeTargets(
  input: PurgeDependencies,
  rows: readonly FailureTargetRow[],
  limit: number,
): Promise<{
  readonly purgedReportIds: readonly number[];
  readonly hasMore: boolean;
}> {
  const tenantId = requiredTenant(input.tenantId);
  const selected = rows.slice(0, limit).map((row) => failureTarget(row, tenantId));
  const purgedReportIds: number[] = [];
  for (const target of selected) {
    await purgeFailureTarget(input, target);
    purgedReportIds.push(target.report_id);
  }
  return { purgedReportIds, hasMore: rows.length > limit };
}

function tombstoneCommand(tenantId: string, r2Key: string): SqlCommand {
  return {
    sql: `INSERT OR IGNORE INTO failure_report_purge_tombstone
      (tenant_id, r2_key) VALUES (?, ?)`,
    params: [tenantId, r2Key],
  };
}

function receiptRawDeletedCommand(
  target: Pick<FailureTargetRow, "tenant_id" | "r2_key">,
  rawDeletedAt: string,
): SqlCommand {
  return {
    sql: `UPDATE ingest_receipt_event
      SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
      WHERE tenant_id = ? AND r2_key = ?`,
    params: [rawDeletedAt, target.tenant_id, target.r2_key],
  };
}

function deletionCommands(target: FailureTargetRow): readonly SqlCommand[] {
  const scope = [target.tenant_id, target.report_id] as const;
  return [
    {
      sql: "DELETE FROM report_authenticity_replay WHERE tenant_id = ? AND report_id = ?",
      params: scope,
    },
    {
      sql: "DELETE FROM report_authenticity_reason WHERE tenant_id = ? AND report_id = ?",
      params: scope,
    },
    {
      sql: "DELETE FROM report_warning WHERE tenant_id = ? AND report_id = ?",
      params: scope,
    },
    {
      sql: "DELETE FROM dmarc_failure_report WHERE tenant_id = ? AND report_id = ?",
      params: scope,
    },
    {
      sql: "DELETE FROM ingest_triage WHERE tenant_id = ? AND r2_key = ?",
      params: [target.tenant_id, target.r2_key],
    },
    {
      sql: `DELETE FROM report
        WHERE tenant_id = ? AND id = ? AND report_type = 'dmarc-failure'`,
      params: scope,
    },
  ];
}

function failureTarget(row: FailureTargetRow, tenantId: string): FailureTargetRow {
  if (
    row.tenant_id !== tenantId ||
    !Number.isSafeInteger(row.report_id) ||
    row.report_id < 1 ||
    typeof row.r2_key !== "string" ||
    !isFailureArchiveKey(row.r2_key)
  ) {
    throw new Error("Failure purge target crossed its storage boundary");
  }
  return row;
}

function failureTriageArchiveTarget(
  row: FailureTriageTargetRow,
  tenantId: string,
): FailureTriageArchiveTarget {
  if (
    row.tenant_id !== tenantId ||
    typeof row.r2_key !== "string" ||
    !isFailureArchiveKey(row.r2_key)
  ) {
    throw new Error("Failure triage target crossed its storage boundary");
  }
  return { tenantId: row.tenant_id, r2Key: row.r2_key };
}

function compareExpiryTargets(left: ExpiryTarget, right: ExpiryTarget): number {
  const receivedAt = left.row.received_at.localeCompare(right.row.received_at);
  if (receivedAt !== 0) return receivedAt;
  if (left.kind !== right.kind) return left.kind === "report" ? -1 : 1;
  if (left.kind === "report" && right.kind === "report") {
    return left.row.report_id - right.row.report_id;
  }
  return left.row.r2_key.localeCompare(right.row.r2_key);
}

function isFailureArchiveKey(value: string): boolean {
  const parts = value.split("/");
  if (parts.length !== 4) return false;
  const [root, reportType, receivedDate, filename] = parts;
  return (
    root === "raw" &&
    (reportType === "dmarc-failure" || reportType === "unknown") &&
    /^\d{4}-\d{2}-\d{2}$/u.test(receivedDate ?? "") &&
    filename !== undefined &&
    filename !== "." &&
    filename !== ".." &&
    /^[A-Za-z0-9._-]+\.(?:eml|gz|zip|xml|json)$/u.test(filename)
  );
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId.length === 0) throw new Error("tenantId is required");
  return tenantId;
}

function requiredReportId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("reportId must be a positive safe integer");
  }
  return value;
}

function requiredDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  if (domain.length === 0 || domain.length > 253 || /[\s@<>]/u.test(domain)) {
    throw new Error("policyDomain is invalid");
  }
  return domain;
}

function requiredLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_FAILURE_PURGE_TARGETS_PER_PAGE) {
    throw new Error("limit must be a safe integer from 1 through 16");
  }
  return value;
}
