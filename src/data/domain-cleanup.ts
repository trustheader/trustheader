import { removeMonitoredDomain } from "./domains";
import type { SnapshotPurgeOptions } from "./domain-purge";
import { DEFAULT_TENANT_ID, prepareTenantScoped } from "./tenant";

export type CleanupStatus = "pending" | "retrying" | "completed" | "retained";

export interface CleanupCandidate {
  readonly tenantId?: string;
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
  readonly tenantId?: string;
  readonly recordName: string;
  readonly recordValue: string;
  readonly policyDomain: string;
  readonly reportingDomain: string;
  readonly now: string;
}

export interface DomainCleanupStore {
  removeAndEnqueue(tenantId: string, domain: string, input: CleanupEnqueueInput): Promise<boolean>;
}

export function cleanupCandidate(input: CleanupEnqueueInput): CleanupCandidate {
  return Object.freeze({
    tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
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

type CleanupDatabase = D1Database;

export function createD1DomainCleanupStore(
  database: CleanupDatabase,
  options: SnapshotPurgeOptions = {},
): DomainCleanupStore {
  return {
    async removeAndEnqueue(tenantId, domain, input) {
      const enqueue = prepareTenantScoped(
        database,
        tenantId,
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
      return removeMonitoredDomain(database, tenantId, domain, input.now, options, enqueue);
    },
  };
}
