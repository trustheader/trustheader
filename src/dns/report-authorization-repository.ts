import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import { requiresExternalAuthorization } from "../domains/records";
import type {
  ReportAuthorizationCleanupCandidate,
  ReportAuthorizationDnsRepository,
  ReportAuthorizationDomain,
} from "./report-authorization-service";

interface DomainRow {
  readonly tenant_id: string;
  readonly domain: string;
  readonly ingest_mode: string;
}

interface CleanupRow {
  readonly tenant_id: string;
  readonly policy_domain: string;
  readonly record_name: string;
  readonly record_value: string;
  readonly attempt_count: number;
  readonly next_attempt_at: string;
}

const MAX_CLEANUP_BATCH_SIZE = 25;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export function createD1ReportAuthorizationDnsRepository(
  database: TenantDatabase,
  now: () => Date = () => new Date(),
): ReportAuthorizationDnsRepository {
  return {
    async findMonitoredDomain(tenantId, policyDomain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, domain, ingest_mode
           FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?`,
        [policyDomain],
      ).first()) as DomainRow | null;
      return row === null ? null : domainFromRow(row);
    },

    async findCleanupCandidate(tenantId, policyDomain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, policy_domain, record_name, record_value,
                attempt_count, next_attempt_at
           FROM dns_authorization_cleanup
          WHERE tenant_id = ? AND policy_domain = ?
            AND status IN ('pending', 'retrying')
          ORDER BY next_attempt_at, record_name, record_value
          LIMIT 1`,
        [policyDomain],
      ).first()) as CleanupRow | null;
      return row === null ? null : cleanupFromRow(row);
    },

    async dueCleanupCandidates(tenantId, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CLEANUP_BATCH_SIZE) {
        throw new Error("Report-authorization cleanup limit is invalid");
      }
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, policy_domain, record_name, record_value,
                attempt_count, next_attempt_at
           FROM dns_authorization_cleanup
          WHERE tenant_id = ? AND status IN ('pending', 'retrying')
            AND next_attempt_at <= ?
          ORDER BY next_attempt_at, record_name, record_value
          LIMIT ?`,
        [now().toISOString(), limit],
      ).all();
      return Object.freeze((result.results as CleanupRow[]).map(cleanupFromRow));
    },

    async hasCentralReference(policyDomain, reportingDomain) {
      const result = await database
        .prepare(
          `SELECT tenant_id, domain, ingest_mode
             FROM monitored_domain
            WHERE domain = ? AND ingest_mode = 'central'`,
        )
        .bind(policyDomain)
        .all();
      return (result.results as DomainRow[]).some(
        (row) =>
          row.ingest_mode === "central" &&
          requiresExternalAuthorization(row.domain, reportingDomain),
      );
    },

    completeCleanup(candidate) {
      const updatedAt = now().toISOString();
      return updateCleanup(
        database,
        candidate,
        {
          status: "completed",
          attemptCount: candidate.attemptCount,
          nextAttemptAt: candidate.nextAttemptAt,
          completedAt: updatedAt,
          lastError: null,
        },
        updatedAt,
      );
    },

    retainCleanup(candidate) {
      const updatedAt = now().toISOString();
      return updateCleanup(
        database,
        candidate,
        {
          status: "retained",
          attemptCount: candidate.attemptCount,
          nextAttemptAt: candidate.nextAttemptAt,
          completedAt: updatedAt,
          lastError: null,
        },
        updatedAt,
      );
    },

    retryCleanup(candidate) {
      const current = now();
      const attemptCount = candidate.attemptCount + 1;
      return updateCleanup(
        database,
        candidate,
        {
          status: "retrying",
          attemptCount,
          nextAttemptAt: new Date(current.getTime() + retryDelayMs(attemptCount)).toISOString(),
          completedAt: null,
          lastError: "provider-delete-failed",
        },
        current.toISOString(),
      );
    },
  };
}

function domainFromRow(row: DomainRow): ReportAuthorizationDomain {
  if (row.ingest_mode !== "central" && row.ingest_mode !== "per-zone") {
    throw new Error("Stored ingest mode is invalid");
  }
  return Object.freeze({
    tenantId: row.tenant_id,
    policyDomain: row.domain,
    ingestMode: row.ingest_mode,
  });
}

function cleanupFromRow(row: CleanupRow): ReportAuthorizationCleanupCandidate {
  return Object.freeze({
    tenantId: row.tenant_id,
    policyDomain: row.policy_domain,
    recordName: row.record_name,
    recordValue: row.record_value,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
  });
}

async function updateCleanup(
  database: TenantDatabase,
  candidate: ReportAuthorizationCleanupCandidate,
  update: {
    readonly status: "completed" | "retained" | "retrying";
    readonly attemptCount: number;
    readonly nextAttemptAt: string;
    readonly completedAt: string | null;
    readonly lastError: string | null;
  },
  updatedAt: string,
): Promise<void> {
  await prepareTenantScoped(
    database,
    candidate.tenantId,
    `UPDATE dns_authorization_cleanup
        SET status = ?2, attempt_count = ?3, next_attempt_at = ?4,
            last_error = ?5, updated_at = ?6, completed_at = ?7
      WHERE tenant_id = ?1 AND record_name = ?8 AND record_value = ?9`,
    [
      update.status,
      update.attemptCount,
      update.nextAttemptAt,
      update.lastError,
      updatedAt,
      update.completedAt,
      candidate.recordName,
      candidate.recordValue,
    ],
  ).run();
}

function retryDelayMs(attemptCount: number): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 10);
  return Math.min(60_000 * 2 ** exponent, MAX_RETRY_DELAY_MS);
}
