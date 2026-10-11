import type { IngestMessage, ReportType } from "../shared/types";
import { decodeArchiveMetadata } from "./archive";
import {
  PRE_RESOLUTION_PROCESSING_LEASE_MS,
  type PreResolutionArchiveDatabase,
} from "./pre-resolution-retention";

export const MAX_PRE_RESOLUTION_REPLAY_CANDIDATES = 32;
// Keep aligned with migration 0090's persisted budget constraint.
export const MAX_PRE_RESOLUTION_REPLAY_ATTEMPTS = 8;

/** Requeue pointers only. The ordinary consumer retains all hostile-input gates. */
export async function replayPreResolutionArchives(input: {
  readonly database: PreResolutionArchiveDatabase;
  readonly archive: {
    head(key: string): Promise<{ readonly customMetadata?: Record<string, string> } | null>;
  };
  readonly queue: { send(message: IngestMessage): Promise<unknown> };
  readonly now: number;
  readonly limit?: number;
}): Promise<{
  readonly candidates: number;
  readonly replayed: number;
  readonly missing: number;
  readonly undecodable: number;
  readonly failed: number;
  readonly busy: number;
}> {
  const limit = input.limit ?? MAX_PRE_RESOLUTION_REPLAY_CANDIDATES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRE_RESOLUTION_REPLAY_CANDIDATES)
    throw new Error("invalid pre-resolution replay limit");
  if (
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.now + PRE_RESOLUTION_PROCESSING_LEASE_MS)
  )
    throw new Error("invalid pre-resolution replay time");
  const rows = await input.database.all<{ readonly r2_key: string }>({
    sql: `SELECT lifecycle.r2_key FROM pre_resolution_ingest_archive AS lifecycle
      WHERE lifecycle.raw_deleted_at IS NULL
        AND lifecycle.replay_attempts < ?
        AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = lifecycle.r2_key)
        AND NOT EXISTS (SELECT 1 FROM pre_resolution_processing_lease AS lease
          WHERE lease.r2_key = lifecycle.r2_key AND lease.expires_at > ?)
      ORDER BY lifecycle.received_at, lifecycle.r2_key LIMIT ?`,
    params: [MAX_PRE_RESOLUTION_REPLAY_ATTEMPTS, input.now, limit],
  });
  const result = {
    candidates: rows.length,
    replayed: 0,
    missing: 0,
    undecodable: 0,
    failed: 0,
    busy: 0,
  };
  for (const row of rows.slice(0, limit)) {
    try {
      // Claim even malformed/missing pointers before inspecting them, so failures are throttled too.
      const claimToken = `replay:${crypto.randomUUID()}`;
      const claim = await input.database.run({
        sql: `INSERT INTO pre_resolution_processing_lease (r2_key, claim_token, claim_kind, claimed_at, expires_at)
          SELECT r2_key, ?, 'replay', ?, ? FROM pre_resolution_ingest_archive
          WHERE r2_key = ? AND raw_deleted_at IS NULL AND replay_attempts < ?
            AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = pre_resolution_ingest_archive.r2_key)
          ON CONFLICT (r2_key) DO UPDATE SET claim_token = excluded.claim_token,
            claim_kind = excluded.claim_kind, claimed_at = excluded.claimed_at, expires_at = excluded.expires_at
          WHERE pre_resolution_processing_lease.expires_at <= ?`,
        params: [
          claimToken,
          input.now,
          input.now + PRE_RESOLUTION_PROCESSING_LEASE_MS,
          row.r2_key,
          MAX_PRE_RESOLUTION_REPLAY_ATTEMPTS,
          input.now,
        ],
      });
      if (claim.changes !== 1) {
        result.busy++;
        continue;
      }
      // Spend the durable budget before any R2/Queue side effect. A crash or
      // failed send may consume an attempt, but can never yield an uncounted send.
      // The token fence prevents a stale claimant spending a successor's budget.
      const spent = await input.database.run({
        sql: `UPDATE pre_resolution_ingest_archive SET replay_attempts = replay_attempts + 1
          WHERE r2_key = ? AND raw_deleted_at IS NULL AND replay_attempts < ?
            AND NOT EXISTS (SELECT 1 FROM report WHERE report.r2_key = pre_resolution_ingest_archive.r2_key)
            AND EXISTS (SELECT 1 FROM pre_resolution_processing_lease AS lease
              WHERE lease.r2_key = pre_resolution_ingest_archive.r2_key
                AND lease.claim_token = ? AND lease.claim_kind = 'replay' AND lease.expires_at > ?)`,
        params: [row.r2_key, MAX_PRE_RESOLUTION_REPLAY_ATTEMPTS, claimToken, input.now],
      });
      if (spent.changes !== 1) {
        result.busy++;
        continue;
      }
      const kind = archiveReportType(row.r2_key);
      if (kind === null) {
        result.undecodable++;
        continue;
      }
      const object = await input.archive.head(row.r2_key);
      if (object === null) {
        result.missing++;
        continue;
      }
      const metadata = decodeArchiveMetadata(object.customMetadata);
      if (metadata === null) {
        result.undecodable++;
        continue;
      }
      // Empty tenant is deliberately unresolved; consumer derives ownership from envelope anew.
      await input.queue.send({
        ...metadata,
        tenantId: "",
        r2Key: row.r2_key,
        reportTypeHint: kind,
      });
      result.replayed++;
      // Keep parent and lease. Consumer clears on success; unresolved re-park leaves this lease intact.
    } catch {
      result.failed++;
    }
  }
  return result;
}

function archiveReportType(key: string): ReportType | null {
  const match =
    /^raw\/(dmarc-aggregate|dmarc-failure|tlsrpt|unknown)\/(\d{4}-\d{2}-\d{2})\/[0-9A-HJKMNP-TV-Z]{26}\.(?:eml|gz|zip|xml|json)$/u.exec(
      key,
    );
  if (match === null) return null;
  const date = new Date(`${match[2]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[2]) return null;
  return match[1] as ReportType;
}
