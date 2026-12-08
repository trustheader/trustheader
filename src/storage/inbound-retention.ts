import { expireInboundOriginalReceipts } from "../ingest/inbound/original-message";

export const DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS = 30;
export const MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN = 128;

export interface InboundEvidenceRetentionSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface InboundEvidenceRetentionMutation {
  readonly changes: number;
}

export interface InboundEvidenceRetentionDatabase {
  expireOriginalReceipts?(now: Date): Promise<void>;
  all<T>(command: InboundEvidenceRetentionSqlCommand): Promise<readonly T[]>;
  batch(
    commands: readonly InboundEvidenceRetentionSqlCommand[],
  ): Promise<readonly InboundEvidenceRetentionMutation[]>;
}

export interface InboundEvidenceRetentionResult {
  readonly retentionDays: number;
  readonly eligibleBefore: number;
  readonly oldestEligibleAt: string | null;
  readonly deleted: number;
  readonly correspondentsUpdated: number;
  readonly correspondentsDeleted: number;
  readonly eligibleAfter: number;
  readonly oldestRemainingAt: string | null;
  readonly hasMore: boolean;
}

interface InboundEvidenceRetentionTarget {
  readonly tenant_id: string;
  readonly evidence_id: string;
  readonly correspondent_sender_domain: string;
  readonly received_at: string;
}

interface InboundEvidenceRetentionBacklogRow {
  readonly eligible_count: number;
  readonly oldest_received_at: string | null;
}

interface InboundEvidenceRetentionBacklog {
  readonly eligible: number;
  readonly oldestEligibleAt: string | null;
}

export function createD1InboundEvidenceRetentionDatabase(
  database: D1Database,
): InboundEvidenceRetentionDatabase {
  return {
    expireOriginalReceipts: (now) => expireInboundOriginalReceipts(database, now),
    async all<T>(command: InboundEvidenceRetentionSqlCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    async batch(
      commands: readonly InboundEvidenceRetentionSqlCommand[],
    ): Promise<readonly InboundEvidenceRetentionMutation[]> {
      const results = await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
      return results.map((result) => {
        // D1 meta.changes includes FK cascades. RETURNING observes only the
        // directly targeted parents, without changing the deletion predicates.
        const totalChanges = mutationResult(result.meta.changes).changes;
        const rows = result.results as { affected: number }[];
        if (rows.some((row) => row.affected !== 1) || totalChanges < rows.length) {
          throw new Error("inbound evidence retention D1 mutation result is invalid");
        }
        return mutationResult(rows.length);
      });
    },
  };
}

/**
 * Removes one bounded page of expired inbound header evidence. Every mutation
 * result counts D1 RETURNING rows, so operators can measure direct effects instead
 * of treating the configured page size as a deletion rate.
 */
export async function runInboundEvidenceRetention(input: {
  readonly database: InboundEvidenceRetentionDatabase;
  readonly now: Date;
  readonly retentionDays?: string | number;
}): Promise<InboundEvidenceRetentionResult> {
  const retentionDays = inboundEvidenceRetentionDays(input.retentionDays);
  const cutoffAt = retentionCutoff(input.now, retentionDays);
  const before = await measureInboundEvidenceRetentionBacklog({
    database: input.database,
    cutoffAt,
  });
  const rows = await input.database.all<InboundEvidenceRetentionTarget>({
    sql: `SELECT tenant_id, evidence_id, correspondent_sender_domain, received_at
      FROM inbound_evidence
      WHERE julianday(received_at) < julianday(?)
      ORDER BY julianday(received_at), tenant_id, evidence_id
      LIMIT ?`,
    params: [cutoffAt, MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN + 1],
  });
  const targets = rows
    .slice(0, MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN)
    .map(inboundEvidenceRetentionTarget);
  const correspondents = distinctCorrespondents(targets);
  const mutations =
    targets.length === 0
      ? []
      : await input.database.batch([
          ...targets.map((target) => deleteEvidenceCommand(target, cutoffAt)),
          ...correspondents.map(updateCorrespondentCommand),
          ...correspondents.map(deleteEmptyCorrespondentCommand),
        ]);
  const deleted = sumChanges(mutations.slice(0, targets.length), targets.length, "evidence");
  const correspondentsUpdated = sumChanges(
    mutations.slice(targets.length, targets.length + correspondents.length),
    correspondents.length,
    "correspondent update",
  );
  const correspondentsDeleted = sumChanges(
    mutations.slice(targets.length + correspondents.length),
    correspondents.length,
    "correspondent delete",
  );
  const after = await measureInboundEvidenceRetentionBacklog({
    database: input.database,
    cutoffAt,
  });
  await input.database.expireOriginalReceipts?.(input.now);

  return {
    retentionDays,
    eligibleBefore: before.eligible,
    oldestEligibleAt: before.oldestEligibleAt,
    deleted,
    correspondentsUpdated,
    correspondentsDeleted,
    eligibleAfter: after.eligible,
    oldestRemainingAt: after.oldestEligibleAt,
    hasMore: after.eligible > 0,
  };
}

export function inboundEvidenceRetentionDays(value: string | number | undefined): number {
  if (value === undefined || value === "") return DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS;
  const normalized = typeof value === "string" ? value.trim() : String(value);
  const days = Number(normalized);
  if (!/^[1-9][0-9]*$/u.test(normalized) || !Number.isSafeInteger(days)) {
    console.error(
      JSON.stringify({
        event: "inbound-evidence-retention-config-invalid",
        level: "error",
        fallbackDays: DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS,
      }),
    );
    return DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS;
  }
  return days;
}

async function measureInboundEvidenceRetentionBacklog(input: {
  readonly database: InboundEvidenceRetentionDatabase;
  readonly cutoffAt: string;
}): Promise<InboundEvidenceRetentionBacklog> {
  const rows = await input.database.all<InboundEvidenceRetentionBacklogRow>({
    sql: `SELECT COUNT(*) AS eligible_count, strftime('%Y-%m-%dT%H:%M:%fZ', MIN(julianday(received_at))) AS oldest_received_at
      FROM inbound_evidence
      WHERE julianday(received_at) < julianday(?)`,
    params: [input.cutoffAt],
  });
  const row = rows[0];
  if (
    row === undefined ||
    !Number.isSafeInteger(row.eligible_count) ||
    row.eligible_count < 0 ||
    (row.oldest_received_at !== null && !Number.isFinite(Date.parse(row.oldest_received_at)))
  ) {
    throw new Error("inbound evidence retention backlog measurement is invalid");
  }
  return { eligible: row.eligible_count, oldestEligibleAt: row.oldest_received_at };
}

function deleteEvidenceCommand(
  target: InboundEvidenceRetentionTarget,
  cutoffAt: string,
): InboundEvidenceRetentionSqlCommand {
  return {
    sql: `DELETE FROM inbound_evidence
      WHERE tenant_id = ? AND evidence_id = ? AND julianday(received_at) < julianday(?)
      RETURNING 1 AS affected`,
    params: [target.tenant_id, target.evidence_id, cutoffAt],
  };
}

function updateCorrespondentCommand(target: Correspondent): InboundEvidenceRetentionSqlCommand {
  return {
    sql: `UPDATE correspondent
      SET
        observed_count = (
          SELECT COUNT(*) FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
        ),
        first_seen_at = (
          SELECT received_at FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
          ORDER BY julianday(received_at), evidence_id LIMIT 1
        ),
        last_seen_at = (
          SELECT received_at FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
          ORDER BY julianday(received_at) DESC, evidence_id DESC LIMIT 1
        ),
        (envelope_sender_hmac, header_from_hmac) = (
          SELECT envelope_sender_hmac, header_from_hmac FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
          ORDER BY julianday(received_at) DESC, evidence_id DESC LIMIT 1
        )
      WHERE tenant_id = ? AND sender_domain = ?
        AND EXISTS (
          SELECT 1 FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
        )
      RETURNING 1 AS affected`,
    params: [
      target.tenantId,
      target.senderDomain,
      target.tenantId,
      target.senderDomain,
      target.tenantId,
      target.senderDomain,
      target.tenantId,
      target.senderDomain,
      target.tenantId,
      target.senderDomain,
      target.tenantId,
      target.senderDomain,
    ],
  };
}

function deleteEmptyCorrespondentCommand(
  target: Correspondent,
): InboundEvidenceRetentionSqlCommand {
  return {
    sql: `DELETE FROM correspondent
      WHERE tenant_id = ? AND sender_domain = ?
        AND NOT EXISTS (
          SELECT 1 FROM inbound_evidence
          WHERE tenant_id = ? AND correspondent_sender_domain = ?
        )
      RETURNING 1 AS affected`,
    params: [target.tenantId, target.senderDomain, target.tenantId, target.senderDomain],
  };
}

function inboundEvidenceRetentionTarget(
  row: InboundEvidenceRetentionTarget,
): InboundEvidenceRetentionTarget {
  if (
    row.tenant_id.trim() === "" ||
    row.evidence_id.trim() === "" ||
    row.correspondent_sender_domain.trim() === "" ||
    !Number.isFinite(Date.parse(row.received_at))
  ) {
    throw new Error("inbound evidence retention target is invalid");
  }
  return row;
}

interface Correspondent {
  readonly tenantId: string;
  readonly senderDomain: string;
}

function distinctCorrespondents(
  targets: readonly InboundEvidenceRetentionTarget[],
): readonly Correspondent[] {
  const correspondents = new Map<string, Correspondent>();
  for (const target of targets) {
    const value = { tenantId: target.tenant_id, senderDomain: target.correspondent_sender_domain };
    correspondents.set(`${value.tenantId}\u0000${value.senderDomain}`, value);
  }
  return [...correspondents.values()];
}

function sumChanges(
  results: readonly InboundEvidenceRetentionMutation[],
  expected: number,
  label: string,
): number {
  if (results.length !== expected) {
    throw new Error(`inbound evidence retention ${label} mutation count is invalid`);
  }
  if (results.some((result) => mutationResult(result.changes).changes > 1)) {
    throw new Error(`inbound evidence retention ${label} mutation result is invalid`);
  }
  const changes = results.reduce(
    (total, result) => total + mutationResult(result.changes).changes,
    0,
  );
  if (!Number.isSafeInteger(changes) || changes < 0 || changes > expected) {
    throw new Error(`inbound evidence retention ${label} mutation result is invalid`);
  }
  return changes;
}

function mutationResult(changes: number): InboundEvidenceRetentionMutation {
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error("inbound evidence retention D1 mutation result is invalid");
  }
  return { changes };
}

function retentionCutoff(now: Date, retentionDays: number): string {
  const epoch = now.getTime();
  if (!Number.isFinite(epoch)) throw new Error("inbound evidence retention time is invalid");
  const cutoff = new Date(epoch - retentionDays * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new Error("inbound evidence retention cutoff is outside the supported date range");
  }
  return cutoff.toISOString();
}
