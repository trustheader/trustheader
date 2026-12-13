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

export interface DetailRetentionBacklog {
  readonly eligible: number;
  readonly oldestEligibleAt: string | null;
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
  const cutoff = detailRetentionCutoff(input.now, input.retentionDays);

  const rows = await input.database.all<DetailRetentionTargetRow>({
    sql: `SELECT kind, tenant_id, detail_id, received_at
      FROM (
        SELECT
          'dmarc' AS kind,
          detail.tenant_id AS tenant_id,
          detail.id AS detail_id,
          report.received_at AS received_at
        FROM report
        CROSS JOIN dmarc_row AS detail
          ON detail.tenant_id = report.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
        UNION ALL
        SELECT
          'tlsrpt' AS kind,
          detail.tenant_id AS tenant_id,
          detail.id AS detail_id,
          report.received_at AS received_at
        FROM report
        CROSS JOIN tlsrpt_policy AS detail
          ON detail.tenant_id = report.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
      )
      ORDER BY received_at, kind, tenant_id, detail_id
      LIMIT ?`,
    params: [cutoff, cutoff, MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1],
  });
  const targets = rows.slice(0, MAX_DETAIL_RETENTION_TARGETS_PER_RUN).map(detailRetentionTarget);
  const commands = deletionCommands(targets);
  if (commands.length > 0) await input.database.batch(commands);

  return {
    dmarcRowsDeleted: targets.filter((target) => target.kind === "dmarc").length,
    tlsrptPoliciesDeleted: targets.filter((target) => target.kind === "tlsrpt").length,
    hasMore: rows.length > MAX_DETAIL_RETENTION_TARGETS_PER_RUN,
  };
}

export async function measureReportDetailRetentionBacklog(input: {
  readonly database: DetailRetentionDatabase;
  readonly now: Date;
  readonly retentionDays: number;
}): Promise<DetailRetentionBacklog> {
  const cutoff = detailRetentionCutoff(input.now, input.retentionDays);
  const rows = await input.database.all<{
    readonly eligible_count: number;
    readonly oldest_received_at: string | null;
  }>({
    sql: `SELECT COUNT(*) AS eligible_count, MIN(received_at) AS oldest_received_at
      FROM (
        SELECT report.received_at AS received_at
        FROM report
        CROSS JOIN dmarc_row AS detail
          ON detail.tenant_id = report.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
        UNION ALL
        SELECT report.received_at AS received_at
        FROM report
        CROSS JOIN tlsrpt_policy AS detail
          ON detail.tenant_id = report.tenant_id
         AND report.id = detail.report_id
        WHERE report.received_at < ?
      )`,
    params: [cutoff, cutoff],
  });
  const row = rows[0];
  if (
    row === undefined ||
    !Number.isSafeInteger(row.eligible_count) ||
    row.eligible_count < 0 ||
    (row.oldest_received_at !== null && !Number.isFinite(Date.parse(row.oldest_received_at)))
  ) {
    throw new Error("detail retention backlog measurement is invalid");
  }
  return { eligible: row.eligible_count, oldestEligibleAt: row.oldest_received_at };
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

const detailDeleteOrder = {
  dmarc: [
    ["dmarc_auth_dkim", "dmarc_row_id"],
    ["dmarc_auth_spf", "dmarc_row_id"],
    ["dmarc_override", "dmarc_row_id"],
    ["dmarc_row", "id"],
  ],
  tlsrpt: [
    ["tlsrpt_failure", "tlsrpt_policy_id"],
    ["tlsrpt_policy", "id"],
  ],
} as const;

function deletionCommands(targets: readonly DetailRetentionTargetRow[]): readonly SqlCommand[] {
  const groups = {
    dmarc: new Map<string, number[]>(),
    tlsrpt: new Map<string, number[]>(),
  };
  for (const target of targets) {
    const tenants = groups[target.kind];
    const ids = tenants.get(target.tenant_id);
    if (ids === undefined) tenants.set(target.tenant_id, [target.detail_id]);
    else ids.push(target.detail_id);
  }

  // Keep tenant-exact predicates, dependent-first order and the existing atomic
  // D1 page. A statement binds one tenant and at most 32 selected identities.
  const commands: SqlCommand[] = [];
  for (const kind of ["dmarc", "tlsrpt"] as const) {
    for (const [tenantId, ids] of groups[kind]) {
      const placeholders = ids.map(() => "?").join(", ");
      for (const [table, column] of detailDeleteOrder[kind]) {
        commands.push({
          sql: `DELETE FROM ${table} WHERE tenant_id = ? AND ${column} IN (${placeholders})`,
          params: [tenantId, ...ids],
        });
      }
    }
  }
  return commands;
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

function detailRetentionCutoff(now: Date, retentionDays: number): string {
  const epoch = now.getTime();
  if (!Number.isFinite(epoch)) throw new Error("now must be a valid date");
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error("retentionDays must be a positive safe integer");
  }
  const cutoff = new Date(epoch - retentionDays * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new Error("detail retention cutoff is outside the supported date range");
  }
  return cutoff.toISOString();
}
