import type { SqlCommand } from "./report-writer";

export const DEFAULT_DETAIL_RETENTION_DAYS = 730;
export const MAX_DETAIL_RETENTION_TARGETS_PER_RUN = 32;
export const MAX_DETAIL_RETENTION_BATCHES_PER_CYCLE = 400;

export interface DetailRetentionDatabase {
  all<T>(command: SqlCommand): Promise<readonly T[]>;
  batch(commands: readonly SqlCommand[]): Promise<void>;
}

interface DetailRetentionTargetRow {
  readonly kind: "dmarc" | "tlsrpt";
  readonly tenant_id: string;
  readonly detail_id: number;
  readonly received_at: string;
}

export interface DetailRetentionResult {
  readonly dmarcRowsDeleted: number;
  readonly tlsrptPoliciesDeleted: number;
  readonly hasMore: boolean;
}

export interface DetailRetentionCycleResult extends DetailRetentionResult {
  readonly batches: number;
}

export function createD1DetailRetentionDatabase(database: D1Database): DetailRetentionDatabase {
  return {
    async all<T>(command: SqlCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async batch(commands: readonly SqlCommand[]): Promise<void> {
      await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
    },
  };
}

export function detailRetentionDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_DETAIL_RETENTION_DAYS;
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error("DETAIL_RETENTION_DAYS must be a positive integer");
  }
  const days = Number(value);
  if (!Number.isSafeInteger(days)) {
    throw new Error("DETAIL_RETENTION_DAYS must be a positive integer");
  }
  return days;
}

export async function expireReportDetails(input: {
  readonly database: DetailRetentionDatabase;
  readonly now: Date;
  readonly retentionDays: number;
}): Promise<DetailRetentionResult> {
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");
  if (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1) {
    throw new Error("retentionDays must be a positive safe integer");
  }
  const cutoff = new Date(now - input.retentionDays * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new Error("detail retention cutoff is outside the supported date range");
  }

  const rows = await input.database.all<DetailRetentionTargetRow>({
    sql: `SELECT kind, tenant_id, detail_id, received_at
      FROM (
        SELECT
          'dmarc' AS kind,
          detail.tenant_id AS tenant_id,
          detail.id AS detail_id,
          report.received_at AS received_at
        FROM dmarc_row AS detail
        INNER JOIN report
          ON report.tenant_id = detail.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
        UNION ALL
        SELECT
          'tlsrpt' AS kind,
          detail.tenant_id AS tenant_id,
          detail.id AS detail_id,
          report.received_at AS received_at
        FROM tlsrpt_policy AS detail
        INNER JOIN report
          ON report.tenant_id = detail.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
      )
      ORDER BY received_at, kind, tenant_id, detail_id
      LIMIT ?`,
    params: [cutoff.toISOString(), cutoff.toISOString(), MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1],
  });
  const targets = rows.slice(0, MAX_DETAIL_RETENTION_TARGETS_PER_RUN).map(detailRetentionTarget);
  const commands = targets.flatMap(deletionCommands);
  if (commands.length > 0) await input.database.batch(commands);

  return {
    dmarcRowsDeleted: targets.filter((target) => target.kind === "dmarc").length,
    tlsrptPoliciesDeleted: targets.filter((target) => target.kind === "tlsrpt").length,
    hasMore: rows.length > MAX_DETAIL_RETENTION_TARGETS_PER_RUN,
  };
}

export async function drainReportDetails(input: {
  readonly database: DetailRetentionDatabase;
  readonly now: Date;
  readonly retentionDays: number;
  readonly maxBatches?: number;
}): Promise<DetailRetentionCycleResult> {
  const maxBatches = input.maxBatches ?? MAX_DETAIL_RETENTION_BATCHES_PER_CYCLE;
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1) {
    throw new Error("detail retention maxBatches must be a positive safe integer");
  }

  let dmarcRowsDeleted = 0;
  let tlsrptPoliciesDeleted = 0;
  let batches = 0;
  let hasMore = false;
  do {
    const result = await expireReportDetails(input);
    dmarcRowsDeleted += result.dmarcRowsDeleted;
    tlsrptPoliciesDeleted += result.tlsrptPoliciesDeleted;
    batches += 1;
    hasMore = result.hasMore;
  } while (hasMore && batches < maxBatches);

  return { dmarcRowsDeleted, tlsrptPoliciesDeleted, batches, hasMore };
}

function deletionCommands(target: DetailRetentionTargetRow): readonly SqlCommand[] {
  if (target.kind === "tlsrpt") {
    return [
      {
        sql: "DELETE FROM tlsrpt_failure WHERE tenant_id = ? AND tlsrpt_policy_id = ?",
        params: [target.tenant_id, target.detail_id],
      },
      {
        sql: "DELETE FROM tlsrpt_policy WHERE tenant_id = ? AND id = ?",
        params: [target.tenant_id, target.detail_id],
      },
    ];
  }
  return [
    {
      sql: "DELETE FROM dmarc_auth_dkim WHERE tenant_id = ? AND dmarc_row_id = ?",
      params: [target.tenant_id, target.detail_id],
    },
    {
      sql: "DELETE FROM dmarc_auth_spf WHERE tenant_id = ? AND dmarc_row_id = ?",
      params: [target.tenant_id, target.detail_id],
    },
    {
      sql: "DELETE FROM dmarc_override WHERE tenant_id = ? AND dmarc_row_id = ?",
      params: [target.tenant_id, target.detail_id],
    },
    {
      sql: "DELETE FROM dmarc_row WHERE tenant_id = ? AND id = ?",
      params: [target.tenant_id, target.detail_id],
    },
  ];
}

function detailRetentionTarget(row: DetailRetentionTargetRow): DetailRetentionTargetRow {
  if (
    (row.kind !== "dmarc" && row.kind !== "tlsrpt") ||
    row.tenant_id.trim() === "" ||
    !Number.isSafeInteger(row.detail_id) ||
    row.detail_id < 1 ||
    !Number.isFinite(Date.parse(row.received_at))
  ) {
    throw new Error("detail retention target is invalid");
  }
  return row;
}
