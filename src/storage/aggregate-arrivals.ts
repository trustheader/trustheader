import { normalizeMonitoredDomain } from "../domains/records";

/**
 * The per-domain liveness identity is deliberately separate from report
 * authenticity and analytics admission. A parseable SMTP child can prove
 * that the ingest path reached a monitored domain without being trusted into
 * any report rollup.
 */

export type AggregateArrivalStorageAdmission = "stored" | "duplicate";
export type AggregateArrivalIngestOrigin = "smtp" | "operator-upload" | "http-tlsrpt";

export interface AggregateArrivalInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly policyDomain: string;
  /** The immutable receipt time from the original queued SMTP message. */
  readonly receivedAt: string;
  /** The first successful parse time for this raw payload/domain identity. */
  readonly parsedAt: string;
  readonly ingestOrigin: AggregateArrivalIngestOrigin;
  readonly storageAdmission: AggregateArrivalStorageAdmission;
}

export interface AggregateArrivalSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** Structural subset implemented by the report writer's D1 database adapter. */
export interface AggregateArrivalDatabase {
  first<T>(command: AggregateArrivalSqlCommand): Promise<T | null>;
}

export type AggregateArrivalRecordOutcome = "recorded" | "ignored";

interface StoredAggregateArrival {
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly policy_domain: string;
  readonly received_at: string;
  readonly parsed_at: string;
}

/**
 * Upsert one successful SMTP aggregate child into the per-domain arrival
 * ledger. The monitored-domain predicate is part of the INSERT ... SELECT,
 * so a deactivation racing this call cannot admit a new arrival. The
 * conflict path is a no-op update that returns the existing immutable times;
 * retries therefore remain idempotent and retransmissions with a new R2 key
 * remain distinct identities.
 */
export async function recordDmarcAggregateArrival(
  database: AggregateArrivalDatabase,
  input: AggregateArrivalInput,
): Promise<AggregateArrivalRecordOutcome> {
  const tenantId = requiredNonEmpty(input.tenantId, "tenantId");
  const r2Key = requiredNonEmpty(input.r2Key, "r2Key");
  const policyDomain = normalizePolicyDomain(input.policyDomain);
  const receivedAt = requiredTimestamp(input.receivedAt, "receivedAt");
  const parsedAt = requiredTimestamp(input.parsedAt, "parsedAt");
  if (input.storageAdmission !== "stored" && input.storageAdmission !== "duplicate") {
    throw new Error("aggregate arrival storage admission is invalid");
  }
  if (input.ingestOrigin !== "smtp") {
    if (input.ingestOrigin === "operator-upload" || input.ingestOrigin === "http-tlsrpt") {
      return "ignored";
    }
    throw new Error("aggregate arrival ingest origin is invalid");
  }

  const row = await database.first<StoredAggregateArrival>({
    sql: `
      INSERT INTO dmarc_aggregate_arrival (
        tenant_id, r2_key, policy_domain, received_at, parsed_at
      )
      SELECT ?, ?, ?, ?, ?
      FROM monitored_domain
      WHERE monitored_domain.tenant_id = ?
        AND monitored_domain.domain = ?
        AND monitored_domain.is_active = 1
      ON CONFLICT (tenant_id, r2_key, policy_domain) DO UPDATE SET
        received_at = dmarc_aggregate_arrival.received_at,
        parsed_at = dmarc_aggregate_arrival.parsed_at
      RETURNING tenant_id, r2_key, policy_domain, received_at, parsed_at
    `,
    params: [tenantId, r2Key, policyDomain, receivedAt, parsedAt, tenantId, policyDomain],
  });
  if (row === null) return "ignored";
  if (
    row.tenant_id !== tenantId ||
    row.r2_key !== r2Key ||
    row.policy_domain !== policyDomain ||
    typeof row.received_at !== "string" ||
    typeof row.parsed_at !== "string"
  ) {
    throw new Error("aggregate arrival write crossed its tenant or identity boundary");
  }
  return "recorded";
}

function requiredNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`aggregate arrival ${field} is invalid`);
  }
  return value;
}

function requiredTimestamp(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`aggregate arrival ${field} is invalid`);
  }
  return value;
}

function normalizePolicyDomain(value: string): string {
  const normalized = typeof value === "string" ? normalizeMonitoredDomain(value) : null;
  if (normalized === null) {
    throw new Error("aggregate arrival policyDomain is invalid");
  }
  return normalized;
}
