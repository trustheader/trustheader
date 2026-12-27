import { budgetDecision, type IngestBudgetDecision } from "../ingest/budget";

export const PRE_RESOLUTION_RAW_RETENTION_DAYS = 30;
export const PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS = 90;
export const MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN = 32;
export const MAX_PRE_RESOLUTION_PURGE_BATCHES_PER_CYCLE = 400;
export const PRE_RESOLUTION_PROCESSING_LEASE_MS = 15 * 60 * 1000;
export const PRE_RESOLUTION_RETENTION_LEASE_MS = 15 * 60 * 1000;
export const PRE_ADMISSION_RAW_RETENTION_MS = 24 * 60 * 60 * 1000;

export type PreResolutionOutcome = "unknown" | "inactive" | "removed" | "ambiguous";

export interface PreResolutionSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface PreResolutionArchiveDatabase {
  run(command: PreResolutionSqlCommand): Promise<{ readonly changes: number }>;
  all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]>;
  batch(commands: readonly PreResolutionSqlCommand[]): Promise<void>;
}

export interface PreResolutionArchiveDeleter {
  delete(keys: string | string[]): Promise<void>;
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

interface ClaimedRetentionTarget extends RetentionTargetRow {
  readonly claimToken: string;
}

export interface PreResolutionRetentionResult {
  readonly rawDeleted: number;
  readonly lifecycleDeleted: number;
  readonly decision: IngestBudgetDecision;
}

export interface PreResolutionRetentionCycleResult {
  readonly rawDeleted: number;
  readonly lifecycleDeleted: number;
  readonly batches: number;
  readonly hasMore: boolean;
  readonly decision: IngestBudgetDecision;
}

export interface PreResolutionRetentionBacklog {
  readonly eligible: number;
  readonly oldestEligibleAt: string | null;
}

export type PreAdmissionArchiveExpiryResult =
  { readonly status: "deleted" } | { readonly status: "retained" } | { readonly status: "busy" };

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
    async batch(commands): Promise<void> {
      await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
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

export type PreResolutionProcessingClaim =
  | {
      readonly status: "claimed";
      readonly claimToken: string;
      readonly expiresAt: number;
      readonly replayDerived?: boolean;
    }
  | { readonly status: "absent" | "busy" };

export async function claimPreResolutionProcessing(
  database: PreResolutionArchiveDatabase,
  input: { readonly r2Key: string; readonly now: number; readonly claimToken: string },
): Promise<PreResolutionProcessingClaim> {
  const now = requiredEpoch(input.now, "pre-resolution processing claim time");
  const claimToken = requiredClaimToken(input.claimToken);
  const expiresAt = now + PRE_RESOLUTION_PROCESSING_LEASE_MS;
  const replay = await database.all<{ readonly claim_token: string; readonly expires_at: number }>({
    sql: `UPDATE pre_resolution_processing_lease
      SET claim_token = ?, claim_kind = 'processing'
      WHERE r2_key = ? AND claim_kind = 'replay' AND expires_at > ?
      RETURNING claim_token, expires_at`,
    params: [claimToken, requiredRawArchiveKey(input.r2Key), now],
  });
  const takenOver = replay[0];
  if (takenOver !== undefined) {
    if (
      takenOver.claim_token !== claimToken ||
      !Number.isSafeInteger(takenOver.expires_at) ||
      takenOver.expires_at <= now ||
      takenOver.expires_at > expiresAt
    )
      throw new Error("pre-resolution replay takeover returned inconsistent state");
    return { status: "claimed", claimToken, expiresAt: takenOver.expires_at, replayDerived: true };
  }
  const rows = await database.all<{ readonly claim_token: string; readonly expires_at: number }>({
    sql: `INSERT INTO pre_resolution_processing_lease
      (r2_key, claim_token, claim_kind, claimed_at, expires_at)
      SELECT r2_key, ?, 'processing', ?, ?
      FROM pre_resolution_ingest_archive
      WHERE r2_key = ?
      ON CONFLICT (r2_key) DO UPDATE SET
        claim_token = excluded.claim_token,
        claim_kind = excluded.claim_kind,
        claimed_at = excluded.claimed_at,
        expires_at = excluded.expires_at
      WHERE pre_resolution_processing_lease.expires_at <= ?
      RETURNING claim_token, expires_at`,
    params: [claimToken, now, expiresAt, requiredRawArchiveKey(input.r2Key), now],
  });
  const row = rows[0];
  if (row !== undefined) {
    if (row.claim_token !== claimToken || row.expires_at !== expiresAt) {
      throw new Error("pre-resolution processing claim returned inconsistent state");
    }
    return { status: "claimed", claimToken, expiresAt: row.expires_at };
  }
  const lifecycle = await database.all<{
    readonly lease_count: number;
    readonly lifecycle_count: number;
  }>({
    sql: `SELECT
      (SELECT COUNT(*) FROM pre_resolution_processing_lease WHERE r2_key = ?) AS lease_count,
      (SELECT COUNT(*) FROM pre_resolution_ingest_archive WHERE r2_key = ?) AS lifecycle_count`,
    params: [requiredRawArchiveKey(input.r2Key), requiredRawArchiveKey(input.r2Key)],
  });
  const counts = lifecycle[0];
  if (
    counts === undefined ||
    !Number.isSafeInteger(counts.lease_count) ||
    !Number.isSafeInteger(counts.lifecycle_count)
  ) {
    throw new Error("pre-resolution processing claim could not classify the lifecycle row");
  }
  return counts.lifecycle_count === 0 ? { status: "absent" } : { status: "busy" };
}

export async function releasePreResolutionProcessing(
  database: PreResolutionArchiveDatabase,
  input: { readonly r2Key: string; readonly claimToken: string },
): Promise<boolean> {
  const result = await database.run({
    sql: `DELETE FROM pre_resolution_processing_lease
      WHERE r2_key = ? AND claim_token = ?`,
    params: [requiredRawArchiveKey(input.r2Key), requiredClaimToken(input.claimToken)],
  });
  return result.changes === 1;
}

/**
 * Expires one durable-inbox archive at the stricter anonymous 24-hour boundary.
 *
 * The existing pre-resolution lifecycle remains for deduplicated evidence, but
 * its 30-day raw-retention window must not extend the bounded pre-admission R2
 * store. The shared lease row serialises this deletion against processing, and
 * a committed report reference always wins.
 */
export async function expirePreAdmissionArchive(input: {
  readonly database: PreResolutionArchiveDatabase;
  readonly archive: PreResolutionArchiveDeleter;
  readonly r2Key: string;
  readonly now: Date;
}): Promise<PreAdmissionArchiveExpiryResult> {
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");
  const r2Key = requiredRawArchiveKey(input.r2Key);
  const cutoffAt = new Date(now - PRE_ADMISSION_RAW_RETENTION_MS).toISOString();
  const claimToken = `retention:${crypto.randomUUID()}`;
  const claim = await input.database.run({
    sql: `INSERT INTO pre_resolution_processing_lease
      (r2_key, claim_token, claim_kind, claimed_at, expires_at)
      SELECT lifecycle.r2_key, ?, 'retention', ?, ?
      FROM pre_resolution_ingest_archive AS lifecycle
      WHERE lifecycle.r2_key = ?
        AND lifecycle.received_at <= ?
        AND lifecycle.raw_deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM report WHERE report.r2_key = lifecycle.r2_key
        )
      ON CONFLICT (r2_key) DO UPDATE SET
        claim_token = excluded.claim_token,
        claim_kind = excluded.claim_kind,
        claimed_at = excluded.claimed_at,
        expires_at = excluded.expires_at
      WHERE pre_resolution_processing_lease.expires_at <= ?`,
    params: [claimToken, now, now + PRE_RESOLUTION_RETENTION_LEASE_MS, r2Key, cutoffAt, now],
  });

  if (claim.changes !== 1) {
    return classifyPreAdmissionExpiryBlock(input.database, r2Key);
  }

  const eligible = await input.database.all<{ readonly r2_key: string }>({
    sql: `SELECT lifecycle.r2_key
      FROM pre_resolution_ingest_archive AS lifecycle
      INNER JOIN pre_resolution_processing_lease AS retention_claim
        ON retention_claim.r2_key = lifecycle.r2_key
       AND retention_claim.claim_token = ?
       AND retention_claim.claim_kind = 'retention'
      WHERE lifecycle.r2_key = ?
        AND lifecycle.received_at <= ?
        AND lifecycle.raw_deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM report WHERE report.r2_key = lifecycle.r2_key
        )`,
    params: [claimToken, r2Key, cutoffAt],
  });
  if (eligible.length !== 1 || eligible[0]?.r2_key !== r2Key) {
    await input.database.run({
      sql: `DELETE FROM pre_resolution_processing_lease
        WHERE r2_key = ? AND claim_token = ? AND claim_kind = 'retention'`,
      params: [r2Key, claimToken],
    });
    return classifyPreAdmissionExpiryBlock(input.database, r2Key);
  }

  try {
    await input.archive.delete(r2Key);
  } catch (error) {
    await input.database.run({
      sql: `DELETE FROM pre_resolution_processing_lease
        WHERE r2_key = ? AND claim_token = ? AND claim_kind = 'retention'`,
      params: [r2Key, claimToken],
    });
    throw error;
  }

  await input.database.batch([
    {
      sql: `UPDATE pre_resolution_ingest_archive
        SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
        WHERE r2_key = ?
          AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = ?)
          AND EXISTS (
            SELECT 1 FROM pre_resolution_processing_lease AS retention_claim
            WHERE retention_claim.r2_key = pre_resolution_ingest_archive.r2_key
              AND retention_claim.claim_token = ?
              AND retention_claim.claim_kind = 'retention'
          )`,
      params: [new Date(now).toISOString(), r2Key, r2Key, claimToken],
    },
    {
      sql: `DELETE FROM pre_resolution_processing_lease
        WHERE r2_key = ? AND claim_token = ? AND claim_kind = 'retention'`,
      params: [r2Key, claimToken],
    },
  ]);
  return { status: "deleted" };
}

async function classifyPreAdmissionExpiryBlock(
  database: PreResolutionArchiveDatabase,
  r2Key: string,
): Promise<PreAdmissionArchiveExpiryResult> {
  const rows = await database.all<{
    readonly lifecycle_count: number;
    readonly report_count: number;
    readonly raw_present: number;
  }>({
    sql: `SELECT
      (SELECT COUNT(*) FROM pre_resolution_ingest_archive WHERE r2_key = ?) AS lifecycle_count,
      (SELECT COUNT(*) FROM report WHERE r2_key = ?) AS report_count,
      (SELECT COUNT(*) FROM pre_resolution_ingest_archive
        WHERE r2_key = ? AND raw_deleted_at IS NULL) AS raw_present`,
    params: [r2Key, r2Key, r2Key],
  });
  const row = rows[0];
  if (
    row === undefined ||
    !Number.isSafeInteger(row.lifecycle_count) ||
    !Number.isSafeInteger(row.report_count) ||
    !Number.isSafeInteger(row.raw_present) ||
    row.lifecycle_count < 0 ||
    row.report_count < 0 ||
    row.raw_present < 0
  ) {
    throw new Error("pre-admission archive expiry could not classify its reference state");
  }
  if (row.report_count > 0) return { status: "retained" };
  if (row.lifecycle_count === 1 && row.raw_present === 0) return { status: "deleted" };
  if (row.lifecycle_count !== 1 || row.raw_present !== 1) {
    throw new Error("pre-admission archive expiry lost its lifecycle reference");
  }
  return { status: "busy" };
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
    WHERE (
      received_at <= ?
      OR raw_deleted_at IS NULL
    )
      AND received_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM report
        WHERE report.r2_key = pre_resolution_ingest_archive.r2_key
      )
      AND NOT EXISTS (
        SELECT 1 FROM pre_resolution_processing_lease AS active_claim
        WHERE active_claim.r2_key = pre_resolution_ingest_archive.r2_key
          AND active_claim.expires_at > ?
      )
    ORDER BY received_at, r2_key
    LIMIT ?`,
    params: [
      lifecycleCutoff,
      lifecycleCutoff,
      rawCutoff,
      now,
      MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1,
    ],
  });

  const selected = rows.slice(0, MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN).map(retentionTarget);
  const claimed = await claimRetentionTargets(
    input.database,
    selected,
    now,
    rawCutoff,
    lifecycleCutoff,
  );
  const retained = await revalidateRetentionClaims(input.database, claimed);
  const rejected = claimed.filter((target) => !retained.includes(target));
  await releasePreResolutionRetentionClaims(input.database, rejected);

  let rawDeleted = 0;
  let lifecycleDeleted = 0;
  const observedAt = new Date(now).toISOString();

  const rawKeys = retained
    .filter((target) => target.raw_present === 1)
    .map((target) => target.r2_key);
  try {
    if (rawKeys.length > 0) await input.archive.delete(rawKeys);
  } catch (error) {
    await releasePreResolutionRetentionClaims(input.database, retained);
    throw error;
  }
  rawDeleted = rawKeys.length;

  const commands = retained.flatMap((target): PreResolutionSqlCommand[] => {
    if (target.action === "delete-lifecycle") {
      lifecycleDeleted += 1;
      return [
        {
          sql: `DELETE FROM pre_resolution_ingest_archive
            WHERE r2_key = ?
              AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = ?)
              AND EXISTS (
                SELECT 1 FROM pre_resolution_processing_lease AS retention_claim
                WHERE retention_claim.r2_key = pre_resolution_ingest_archive.r2_key
                  AND retention_claim.claim_token = ?
                  AND retention_claim.claim_kind = 'retention'
              )`,
          params: [target.r2_key, target.r2_key, target.claimToken],
        },
      ];
    }
    return [
      {
        sql: `UPDATE pre_resolution_ingest_archive
          SET raw_deleted_at = COALESCE(raw_deleted_at, ?)
          WHERE r2_key = ?
            AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = ?)
            AND EXISTS (
              SELECT 1 FROM pre_resolution_processing_lease AS retention_claim
              WHERE retention_claim.r2_key = pre_resolution_ingest_archive.r2_key
                AND retention_claim.claim_token = ?
                AND retention_claim.claim_kind = 'retention'
            )`,
        params: [observedAt, target.r2_key, target.r2_key, target.claimToken],
      },
      retentionClaimReleaseCommand(target),
    ];
  });
  if (commands.length > 0) await input.database.batch(commands);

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

export async function measurePreResolutionRetentionBacklog(input: {
  readonly database: PreResolutionArchiveDatabase;
  readonly now: Date;
}): Promise<PreResolutionRetentionBacklog> {
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("now must be a valid date");
  const rawCutoff = cutoff(now, PRE_RESOLUTION_RAW_RETENTION_DAYS);
  const lifecycleCutoff = cutoff(now, PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS);
  const rows = await input.database.all<{
    readonly eligible_count: number;
    readonly oldest_received_at: string | null;
  }>({
    sql: `SELECT COUNT(*) AS eligible_count, MIN(received_at) AS oldest_received_at
      FROM pre_resolution_ingest_archive
      WHERE (
        received_at <= ?
        OR (raw_deleted_at IS NULL AND received_at <= ?)
      )
        AND NOT EXISTS (
          SELECT 1 FROM report
          WHERE report.r2_key = pre_resolution_ingest_archive.r2_key
        )
        AND NOT EXISTS (
          SELECT 1 FROM pre_resolution_processing_lease AS active_claim
          WHERE active_claim.r2_key = pre_resolution_ingest_archive.r2_key
            AND active_claim.expires_at > ?
        )`,
    params: [lifecycleCutoff, rawCutoff, now],
  });
  const row = rows[0];
  if (
    row === undefined ||
    !Number.isSafeInteger(row.eligible_count) ||
    row.eligible_count < 0 ||
    (row.oldest_received_at !== null && !Number.isFinite(Date.parse(row.oldest_received_at)))
  ) {
    throw new Error("pre-resolution retention backlog measurement is invalid");
  }
  return { eligible: row.eligible_count, oldestEligibleAt: row.oldest_received_at };
}

async function claimRetentionTargets(
  database: PreResolutionArchiveDatabase,
  targets: readonly RetentionTargetRow[],
  now: number,
  rawCutoff: string,
  lifecycleCutoff: string,
): Promise<readonly ClaimedRetentionTarget[]> {
  if (targets.length === 0) return [];
  // Every lease is still fenced by its exact key and token. Use one token for
  // this page so acquiring up to 32 leases needs one D1 binding call, not 32.
  const claimToken = `retention:${crypto.randomUUID()}`;
  const keys = targets.map((target) => target.r2_key);
  const rows = await database.all<{ readonly r2_key: string }>({
    sql: `INSERT INTO pre_resolution_processing_lease
      (r2_key, claim_token, claim_kind, claimed_at, expires_at)
      SELECT lifecycle.r2_key, ?, 'retention', ?, ?
      FROM pre_resolution_ingest_archive AS lifecycle
      WHERE lifecycle.r2_key IN (${keys.map(() => "?").join(", ")})
        AND (
          lifecycle.received_at <= ?
          OR (lifecycle.raw_deleted_at IS NULL AND lifecycle.received_at <= ?)
        )
        AND NOT EXISTS (
          SELECT 1 FROM report WHERE report.r2_key = lifecycle.r2_key
        )
      ON CONFLICT (r2_key) DO UPDATE SET
        claim_token = excluded.claim_token,
        claim_kind = excluded.claim_kind,
        claimed_at = excluded.claimed_at,
        expires_at = excluded.expires_at
      WHERE pre_resolution_processing_lease.expires_at <= ?
      RETURNING r2_key`,
    params: [
      claimToken,
      now,
      now + PRE_RESOLUTION_RETENTION_LEASE_MS,
      ...keys,
      lifecycleCutoff,
      rawCutoff,
      now,
    ],
  });
  const claimed = new Set(rows.map((row) => row.r2_key));
  return targets
    .filter((target) => claimed.has(target.r2_key))
    .map((target) => ({ ...target, claimToken }));
}

async function revalidateRetentionClaims(
  database: PreResolutionArchiveDatabase,
  targets: readonly ClaimedRetentionTarget[],
): Promise<readonly ClaimedRetentionTarget[]> {
  const rawTargets = targets.filter((target) => target.raw_present === 1);
  if (rawTargets.length === 0) return targets;
  const rows = await database.all<{ readonly r2_key: string }>({
    sql: `WITH claimed_retention (r2_key, claim_token) AS (
      VALUES ${rawTargets.map(() => "(?, ?)").join(", ")}
    )
    SELECT lifecycle.r2_key
    FROM pre_resolution_ingest_archive AS lifecycle
    INNER JOIN claimed_retention AS claimed
      ON claimed.r2_key = lifecycle.r2_key
    INNER JOIN pre_resolution_processing_lease AS retention_claim
      ON retention_claim.r2_key = lifecycle.r2_key
     AND retention_claim.claim_token = claimed.claim_token
     AND retention_claim.claim_kind = 'retention'
    WHERE lifecycle.raw_deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM report WHERE report.r2_key = lifecycle.r2_key
      )`,
    params: rawTargets.flatMap((target) => [target.r2_key, target.claimToken]),
  });
  const eligibleKeys = new Set(rows.map((row) => requiredArchiveKey(row.r2_key)));
  return targets.filter((target) => target.raw_present === 0 || eligibleKeys.has(target.r2_key));
}

async function releasePreResolutionRetentionClaims(
  database: PreResolutionArchiveDatabase,
  targets: readonly ClaimedRetentionTarget[],
): Promise<void> {
  if (targets.length === 0) return;
  await database.batch(targets.map(retentionClaimReleaseCommand));
}

function retentionClaimReleaseCommand(target: ClaimedRetentionTarget): PreResolutionSqlCommand {
  return {
    sql: `DELETE FROM pre_resolution_processing_lease
      WHERE r2_key = ? AND claim_token = ? AND claim_kind = 'retention'`,
    params: [target.r2_key, target.claimToken],
  };
}

export async function drainPreResolutionArchives(input: {
  readonly database: PreResolutionArchiveDatabase;
  readonly archive: PreResolutionArchiveDeleter;
  readonly now: Date;
  readonly maxBatches?: number;
  readonly checkBudget?: () => void;
}): Promise<PreResolutionRetentionCycleResult> {
  const maxBatches = input.maxBatches ?? MAX_PRE_RESOLUTION_PURGE_BATCHES_PER_CYCLE;
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1) {
    throw new Error("pre-resolution retention maxBatches must be a positive safe integer");
  }

  let rawDeleted = 0;
  let lifecycleDeleted = 0;
  let batches = 0;
  let result: PreResolutionRetentionResult;
  do {
    input.checkBudget?.();
    result = await maintainPreResolutionArchives(input);
    rawDeleted += result.rawDeleted;
    lifecycleDeleted += result.lifecycleDeleted;
    batches += 1;
  } while (result.decision.disposition === "defer" && batches < maxBatches);

  return {
    rawDeleted,
    lifecycleDeleted,
    batches,
    hasMore: result.decision.disposition === "defer",
    decision: result.decision,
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

function requiredEpoch(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid`);
  return value;
}

function requiredClaimToken(value: string): string {
  const token = value.trim();
  if (token.length < 1 || token.length > 128 || token !== value || token.includes("\u0000")) {
    throw new Error("pre-resolution processing claim token is invalid");
  }
  return token;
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
