import { normalizeMonitoredDomain, requiresExternalAuthorization } from "../domains/records";
import { createExternalAuthorizationRecord } from "../ingest/addressing";
import type { AuthorizationPublisher } from "./authorization-publisher";

export interface ReportAuthorizationDomain {
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly ingestMode: "central" | "per-zone";
}

export interface ReportAuthorizationCleanupCandidate {
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly recordName: string;
  readonly recordValue: string;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
}

export interface ReportAuthorizationDnsRepository {
  findMonitoredDomain(
    tenantId: string,
    policyDomain: string,
  ): Promise<ReportAuthorizationDomain | null>;
  findCleanupCandidate(
    tenantId: string,
    policyDomain: string,
  ): Promise<ReportAuthorizationCleanupCandidate | null>;
  dueCleanupCandidates(
    tenantId: string,
    limit: number,
  ): Promise<readonly ReportAuthorizationCleanupCandidate[]>;
  hasCentralReference(policyDomain: string, reportingDomain: string): Promise<boolean>;
  completeCleanup(candidate: ReportAuthorizationCleanupCandidate): Promise<void>;
  retainCleanup(candidate: ReportAuthorizationCleanupCandidate): Promise<void>;
  retryCleanup(candidate: ReportAuthorizationCleanupCandidate): Promise<void>;
}

export type ReportAuthorizationDnsResult =
  | {
      readonly status:
        | "published"
        | "already-published"
        | "withdrawn"
        | "already-absent"
        | "not-required"
        | "retained";
    }
  | { readonly status: "denied" | "unavailable" };

export interface ReportAuthorizationDnsService {
  reconcile(policyDomain: string): Promise<ReportAuthorizationDnsResult>;
  processDue(): Promise<{ readonly processed: number; readonly unavailable: number }>;
}

export interface ReportAuthorizationDnsServiceConfig {
  readonly tenantId: string;
  readonly reportingDomain: string;
  readonly repository: ReportAuthorizationDnsRepository;
  readonly publisher: AuthorizationPublisher;
}

const CLEANUP_BATCH_SIZE = 25;

export function createReportAuthorizationDnsService(
  config: ReportAuthorizationDnsServiceConfig,
): ReportAuthorizationDnsService {
  return {
    async reconcile(policyDomain) {
      const normalized = normalizeMonitoredDomain(policyDomain);
      if (normalized === null) return { status: "denied" };
      try {
        const domain = await config.repository.findMonitoredDomain(config.tenantId, normalized);
        if (domain === null) {
          const candidate = await config.repository.findCleanupCandidate(
            config.tenantId,
            normalized,
          );
          return candidate === null ? { status: "denied" } : processCleanup(config, candidate);
        }
        if (domain.tenantId !== config.tenantId || domain.policyDomain !== normalized) {
          return { status: "denied" };
        }
        if (!requiresExternalAuthorization(normalized, config.reportingDomain)) {
          return { status: "not-required" };
        }
        const record = createExternalAuthorizationRecord(normalized, config.reportingDomain);
        if (domain.ingestMode === "central") {
          const outcome = await config.publisher.publish(record.name, record.value);
          if (outcome.status === "created") return { status: "published" };
          if (outcome.status === "already-present") return { status: "already-published" };
          return { status: "unavailable" };
        }
        const outcome = await config.publisher.remove(record.name, record.value);
        if (outcome.status === "deleted") return { status: "withdrawn" };
        if (outcome.status === "already-absent") return { status: "already-absent" };
        return { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
    async processDue() {
      let candidates: readonly ReportAuthorizationCleanupCandidate[];
      try {
        candidates = await config.repository.dueCleanupCandidates(
          config.tenantId,
          CLEANUP_BATCH_SIZE,
        );
      } catch {
        return { processed: 0, unavailable: 1 };
      }
      let unavailable = 0;
      for (const candidate of candidates) {
        try {
          const outcome = await processCleanup(config, candidate);
          if (outcome.status === "unavailable" || outcome.status === "denied") unavailable += 1;
        } catch {
          unavailable += 1;
        }
      }
      return { processed: candidates.length, unavailable };
    },
  };
}

async function processCleanup(
  config: ReportAuthorizationDnsServiceConfig,
  candidate: ReportAuthorizationCleanupCandidate,
): Promise<ReportAuthorizationDnsResult> {
  const expected = createExternalAuthorizationRecord(
    candidate.policyDomain,
    config.reportingDomain,
  );
  if (
    candidate.tenantId !== config.tenantId ||
    candidate.recordName !== expected.name ||
    candidate.recordValue !== expected.value
  ) {
    return { status: "denied" };
  }
  if (await config.repository.hasCentralReference(candidate.policyDomain, config.reportingDomain)) {
    await config.repository.retainCleanup(candidate);
    return { status: "retained" };
  }
  const outcome = await config.publisher.remove(expected.name, expected.value);
  if (outcome.status === "deleted" || outcome.status === "already-absent") {
    await config.repository.completeCleanup(candidate);
    return {
      status: outcome.status === "deleted" ? "withdrawn" : "already-absent",
    };
  }
  await config.repository.retryCleanup(candidate);
  return { status: "unavailable" };
}
