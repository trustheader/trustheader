import { chunkArray, D1_IN_CLAUSE_CHUNK_SIZE } from "../api/d1-chunks";

export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MAX_AUDIT_RETENTION_DELETES_PER_RUN = 500;

export interface AuditRetentionCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface AuditRetentionDatabase {
  all<T>(command: AuditRetentionCommand): Promise<readonly T[]>;
  run(command: AuditRetentionCommand): Promise<{ readonly changes: number }>;
}

export interface AuditRetentionResult {
  readonly retentionDays: number;
  readonly deleted: number;
  readonly deferred: boolean;
}

export const CHAT_SECURITY_RETENTION_DAYS = 30;
export const MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN = 500;

export interface ChatSecurityRetentionStore {
  purgeExpired(now: Date, limit?: number): Promise<number>;
}

export interface ChatSecurityRetentionResult {
  readonly retentionDays: typeof CHAT_SECURITY_RETENTION_DAYS;
  readonly deleted: number;
  readonly deferred: boolean;
}

export async function maintainChatSecurityRetention(input: {
  readonly store: ChatSecurityRetentionStore;
  readonly now: Date;
}): Promise<ChatSecurityRetentionResult> {
  if (Number.isNaN(input.now.valueOf())) throw new Error("chat security retention time is invalid");
  const deleted = await input.store.purgeExpired(
    input.now,
    MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN,
  );
  if (
    !Number.isSafeInteger(deleted) ||
    deleted < 0 ||
    deleted > MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN
  ) {
    throw new Error("chat security retention result is invalid");
  }
  return {
    retentionDays: CHAT_SECURITY_RETENTION_DAYS,
    deleted,
    deferred: deleted === MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN,
  };
}

export function createD1AuditRetentionDatabase(database: D1Database): AuditRetentionDatabase {
  return {
    async all<T>(command: AuditRetentionCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async run(command: AuditRetentionCommand): Promise<{ readonly changes: number }> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
      return { changes: result.meta.changes };
    },
  };
}

export async function maintainAuditRetention(input: {
  readonly database: AuditRetentionDatabase;
  readonly now: Date;
  readonly retentionDays?: string | number;
}): Promise<AuditRetentionResult> {
  const retentionDays = auditRetentionDays(input.retentionDays);
  if (Number.isNaN(input.now.valueOf())) throw new Error("audit retention time is invalid");
  const cutoff = new Date(input.now);
  cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays);
  const cutoffAt = cutoff.toISOString();
  const candidates = await input.database.all<{ readonly id: number }>({
    sql: `SELECT id FROM audit_event
      WHERE occurred_at < ?
      ORDER BY occurred_at, id
      LIMIT ?`,
    params: [cutoffAt, MAX_AUDIT_RETENTION_DELETES_PER_RUN + 1],
  });
  const ids = candidates
    .slice(0, MAX_AUDIT_RETENTION_DELETES_PER_RUN)
    .map(({ id }) => id)
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  if (ids.length === 0) return { retentionDays, deleted: 0, deferred: false };
  let deleted = 0;
  for (const chunk of chunkArray(ids, D1_IN_CLAUSE_CHUNK_SIZE - 1)) {
    const result = await input.database.run({
      sql: `DELETE FROM audit_event
        WHERE id IN (${chunk.map(() => "?").join(", ")})
          AND occurred_at < ?`,
      params: [...chunk, cutoffAt],
    });
    deleted += result.changes;
  }
  return {
    retentionDays,
    deleted,
    deferred: candidates.length > MAX_AUDIT_RETENTION_DELETES_PER_RUN,
  };
}

export function auditRetentionDays(value: string | number | undefined): number {
  if (value === undefined || value === "") return DEFAULT_AUDIT_RETENTION_DAYS;
  const normalized = typeof value === "number" ? String(value) : value.trim();
  if (!/^[1-9][0-9]*$/u.test(normalized)) {
    throw new Error("AUDIT_RETENTION_DAYS must be a positive integer");
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("AUDIT_RETENTION_DAYS must be a safe integer");
  }
  return parsed;
}
