import { requiresExternalAuthorization } from "../domains/records";
import type { AuthorizationPublisher } from "../dns/authorization-publisher";
import { purgeDomainSnapshots, type SnapshotPurgeOptions } from "./domain-purge";
import { DEFAULT_TENANT_ID, prepareTenantScoped } from "./tenant";

export type CleanupStatus = "pending" | "retrying" | "completed" | "retained";

export interface CleanupCandidate {
  readonly recordName: string;
  readonly recordValue: string;
  readonly policyDomain: string;
  readonly reportingDomain: string;
  readonly status: CleanupStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface CleanupEnqueueInput {
  readonly recordName: string;
  readonly recordValue: string;
  readonly policyDomain: string;
  readonly reportingDomain: string;
  readonly now: string;
}

export interface DomainCleanupStore {
  removeAndEnqueue(tenantId: string, domain: string, input: CleanupEnqueueInput): Promise<boolean>;
  due(now: string, limit: number): Promise<readonly CleanupCandidate[]>;
  hasCentralReference(policyDomain: string, reportingDomain: string): Promise<boolean>;
  complete(candidate: CleanupCandidate, now: string): Promise<void>;
  retain(candidate: CleanupCandidate, now: string): Promise<void>;
  retry(candidate: CleanupCandidate, now: string, errorCode: string): Promise<void>;
}

export function cleanupCandidate(input: CleanupEnqueueInput): CleanupCandidate {
  return Object.freeze({
    recordName: input.recordName,
    recordValue: input.recordValue,
    policyDomain: input.policyDomain,
    reportingDomain: input.reportingDomain,
    status: "pending",
    attemptCount: 0,
    nextAttemptAt: input.now,
    lastError: null,
    createdAt: input.now,
    updatedAt: input.now,
    completedAt: null,
  });
}

export async function processCleanupCandidate(
  store: DomainCleanupStore,
  publisher: AuthorizationPublisher,
  candidate: CleanupCandidate,
  now: string,
): Promise<void> {
  if (await store.hasCentralReference(candidate.policyDomain, candidate.reportingDomain)) {
    await store.retain(candidate, now);
    return;
  }
  const outcome = await publisher.remove(candidate.recordName, candidate.recordValue);
  if (outcome.status === "deleted" || outcome.status === "already-absent") {
    await store.complete(candidate, now);
    return;
  }
  await store.retry(candidate, now, "provider-delete-failed");
}

type CleanupDatabase = D1Database;

interface CleanupRow {
  readonly record_name: string;
  readonly record_value: string;
  readonly policy_domain: string;
  readonly reporting_domain: string;
  readonly status: CleanupStatus;
  readonly attempt_count: number;
  readonly next_attempt_at: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface ActiveDomainRow {
  readonly domain: string;
  readonly ingest_mode: string;
}

const MAX_DUE_CANDIDATES = 25;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export function createD1DomainCleanupStore(
  database: CleanupDatabase,
  options: SnapshotPurgeOptions = {},
): DomainCleanupStore {
  return {
    async removeAndEnqueue(tenantId, domain, input) {
      await purgeDomainSnapshots(database, tenantId, domain, options);
      const retireAddress = prepareTenantScoped(
        database,
        tenantId,
        `UPDATE ingest_address
         SET state = 'removed', updated_at = ?2
         WHERE tenant_id = ?1 AND policy_domain = ?3
           AND state IN ('active', 'inactive')`,
        [input.now, domain],
      ) as D1PreparedStatement;
      const removal = prepareTenantScoped(
        database,
        tenantId,
        `DELETE FROM monitored_domain
         WHERE tenant_id = ? AND domain = ?`,
        [domain],
      ) as D1PreparedStatement;
      const enqueue = prepareTenantScoped(
        database,
        DEFAULT_TENANT_ID,
        `INSERT INTO dns_authorization_cleanup
           (tenant_id, record_name, record_value, policy_domain,
            reporting_domain, status,
            attempt_count, next_attempt_at, last_error, created_at, updated_at,
            completed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?, NULL)
         ON CONFLICT (tenant_id, record_name, record_value) DO UPDATE SET
           policy_domain = excluded.policy_domain,
           reporting_domain = excluded.reporting_domain,
           status = 'pending',
           attempt_count = 0,
           next_attempt_at = excluded.next_attempt_at,
           last_error = NULL,
           updated_at = excluded.updated_at,
           completed_at = NULL`,
        [
          input.recordName,
          input.recordValue,
          input.policyDomain,
          input.reportingDomain,
          input.now,
          input.now,
          input.now,
        ],
      ) as D1PreparedStatement;
      const removePolicy = prepareTenantScoped(
        database,
        tenantId,
        `DELETE FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?`,
        [domain],
      ) as D1PreparedStatement;
      const results = await database.batch([retireAddress, removal, enqueue, removePolicy]);
      return (results[1]?.meta.changes ?? 0) > 0;
    },

    async due(now, limit) {
      const pageSize = boundedLimit(limit);
      const result = await (
        prepareTenantScoped(
          database,
          DEFAULT_TENANT_ID,
          `SELECT record_name, record_value, policy_domain, reporting_domain,
                  status, attempt_count, next_attempt_at, last_error,
                  created_at, updated_at, completed_at
           FROM dns_authorization_cleanup
           WHERE tenant_id = ?
             AND status IN ('pending', 'retrying') AND next_attempt_at <= ?
           ORDER BY next_attempt_at, record_name, record_value
           LIMIT ?`,
          [now, pageSize],
        ) as D1PreparedStatement
      ).all<CleanupRow>();
      return Object.freeze(result.results.map(candidateFromRow));
    },

    async hasCentralReference(policyDomain, reportingDomain) {
      // This intentionally crosses tenant boundaries and includes inactive
      // rows: deactivation is distinct from removal and may be reversed.
      const result = await prepareGlobal(
        database,
        `SELECT domain, ingest_mode
           FROM monitored_domain
           WHERE domain = ? AND ingest_mode = 'central'`,
        [policyDomain],
      ).all<ActiveDomainRow>();
      return result.results.some(
        (row) =>
          row.ingest_mode === "central" &&
          requiresExternalAuthorization(row.domain, reportingDomain),
      );
    },

    async complete(candidate, now) {
      await updateCandidate(database, candidate, {
        status: "completed",
        updatedAt: now,
        completedAt: now,
        lastError: null,
      });
    },

    async retain(candidate, now) {
      await updateCandidate(database, candidate, {
        status: "retained",
        updatedAt: now,
        completedAt: now,
        lastError: null,
      });
    },

    async retry(candidate, now, errorCode) {
      const attemptCount = candidate.attemptCount + 1;
      await updateCandidate(database, candidate, {
        status: "retrying",
        updatedAt: now,
        completedAt: null,
        lastError: sanitisedErrorCode(errorCode),
        attemptCount,
        nextAttemptAt: new Date(Date.parse(now) + retryDelayMs(attemptCount)).toISOString(),
      });
    },
  };
}

async function updateCandidate(
  database: CleanupDatabase,
  candidate: CleanupCandidate,
  update: {
    readonly status: CleanupStatus;
    readonly updatedAt: string;
    readonly completedAt: string | null;
    readonly lastError: string | null;
    readonly attemptCount?: number;
    readonly nextAttemptAt?: string;
  },
): Promise<void> {
  await prepareTenantScoped(
    database,
    DEFAULT_TENANT_ID,
    `UPDATE dns_authorization_cleanup
       SET status = ?2, attempt_count = ?3, next_attempt_at = ?4,
           last_error = ?5, updated_at = ?6, completed_at = ?7
       WHERE tenant_id = ?1 AND record_name = ?8 AND record_value = ?9`,
    [
      update.status,
      update.attemptCount ?? candidate.attemptCount,
      update.nextAttemptAt ?? candidate.nextAttemptAt,
      update.lastError,
      update.updatedAt,
      update.completedAt,
      candidate.recordName,
      candidate.recordValue,
    ],
  ).run();
}

/** Only the cross-tenant reference scan bypasses tenant scoping. */
function prepareGlobal(
  database: CleanupDatabase,
  sql: string,
  values: readonly unknown[] = [],
): D1PreparedStatement {
  return database.prepare(sql).bind(...values);
}

function candidateFromRow(row: CleanupRow): CleanupCandidate {
  return Object.freeze({
    recordName: row.record_name,
    recordValue: row.record_value,
    policyDomain: row.policy_domain,
    reportingDomain: row.reporting_domain,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function boundedLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DUE_CANDIDATES) {
    throw new Error(`Cleanup limit must be between 1 and ${String(MAX_DUE_CANDIDATES)}.`);
  }
  return limit;
}

function retryDelayMs(attemptCount: number): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 10);
  return Math.min(60_000 * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

function sanitisedErrorCode(value: string): string {
  const normalized = value.trim();
  return /^[a-z0-9-]{1,64}$/u.test(normalized) ? normalized : "provider-delete-failed";
}
