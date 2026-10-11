import type { AlertRepository } from "../../alerting/repository";
import type { DomainDnsSnapshotStore } from "../../data/domain-snapshots";
import type { MonitoredDomainStore } from "../../data/domains";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { requiredRecordsFor } from "../../domains/records";
import { domainHealthFromSnapshot } from "../../domains/verification";
import type { IngestMode } from "../../ingest/addressing";
import type { OverviewAssessmentActivityInput, OverviewInput, OverviewRollupInput } from "./model";

const RANGE_DAYS = 30;

export interface OverviewRepository {
  load(tenantId: string): Promise<OverviewInput>;
}

export function createD1OverviewRepository(options: {
  readonly database: TenantDatabase;
  readonly domains: MonitoredDomainStore;
  readonly snapshots: DomainDnsSnapshotStore;
  readonly alerts: AlertRepository;
  readonly reportingDomain: string;
  readonly now?: () => Date;
}): OverviewRepository {
  const reportingDomain = options.reportingDomain.trim().toLowerCase();
  if (reportingDomain === "") {
    throw new Error("overview reporting domain is required");
  }
  return {
    async load(tenantId) {
      const tenant = requiredTenant(tenantId);
      const now = (options.now ?? (() => new Date()))();
      const domainRows = await options.domains.list(tenant);
      const domains = [];
      for (const row of domainRows) {
        if (row.tenant_id !== tenant) {
          throw new Error("overview domain read crossed its tenant boundary");
        }
        const required = requiredRecordsFor(
          row.domain,
          row.ingest_mode as IngestMode,
          row.report_token,
          reportingDomain,
        );
        const snapshot = await options.snapshots.latest(tenant, row.domain);
        domains.push({
          domain: row.domain,
          isActive: row.is_active === 1,
          health: domainHealthFromSnapshot(required, snapshot, now),
        });
      }

      const since = Math.floor(now.getTime() / 1_000) - RANGE_DAYS * 86_400;
      const until = Math.floor(now.getTime() / 1_000);
      const rollupRows = await prepareTenantScoped(
        options.database,
        tenant,
        `SELECT
           row.tenant_id,
           1 AS sample_interval,
           SUM(row.count) AS message_count,
           row.source_ip,
           row.dkim_evaluated,
           row.spf_evaluated,
           CASE
             WHEN (
               SELECT override.decision
               FROM report_authenticity_override AS override
               WHERE override.tenant_id = report.tenant_id
                 AND override.report_id = report.id
               ORDER BY override.commit_order DESC
               LIMIT 1
             ) = 'include' THEN 'operator-included'
             WHEN report.authenticity_effective_disposition = 'include' THEN 'authentically-included'
             ELSE 'unassessed'
           END AS inclusion_origin
         FROM dmarc_row AS row
         INNER JOIN report
           ON report.tenant_id = row.tenant_id
          AND report.id = row.report_id
         INNER JOIN monitored_domain AS domain
           ON domain.tenant_id = report.tenant_id
          AND domain.domain = report.policy_domain
          AND domain.is_active = 1
         WHERE row.tenant_id = ?
           AND report.tenant_id = ?
           AND report.period_end >= ?
           AND report.period_start < ?
           AND (report.authenticity_effective_disposition IS NULL
             OR report.authenticity_effective_disposition = 'include')
         GROUP BY
           row.tenant_id, row.source_ip,
           row.dkim_evaluated, row.spf_evaluated, inclusion_origin
         ORDER BY row.source_ip, row.dkim_evaluated, row.spf_evaluated, inclusion_origin
         LIMIT 5001`,
        [tenant, since, until],
      ).all();
      if (rollupRows.results.length > 5_000) {
        throw new Error("overview rollup row limit exceeded");
      }
      const rollups = rollupRows.results.map((value) => rollupFromRow(value, tenant));

      const rules = await options.alerts.listRules(tenant);
      const undeliverableAlertRules = rules.filter(
        (rule) => rule.enabled && rule.config.channelIds.length === 0,
      ).length;
      const history = await options.alerts.listHistory(tenant, { limit: 10 });
      const assessmentRows = await prepareTenantScoped(
        options.database,
        tenant,
        `SELECT
           tenant_id, id, domain, score, grade, outcome, finished_at
         FROM assessment_run
         WHERE tenant_id = ?
         ORDER BY COALESCE(finished_at, started_at) DESC, id DESC
         LIMIT 10`,
      ).all();
      return {
        undeliverableAlertRules,
        domains,
        rollups,
        alerts: history.map((event) => ({
          eventId: event.eventId,
          eventType: event.eventType,
          policyDomain: event.policyDomain,
          severity: event.severity,
          detail: event.detail,
          createdAt: event.createdAt,
        })),
        assessments: assessmentRows.results.map((value) => assessmentFromRow(value, tenant)),
      };
    },
  };
}

function rollupFromRow(value: unknown, tenantId: string): OverviewRollupInput {
  const row = tenantRow(value, tenantId, "overview rollup");
  return {
    _sample_interval: positiveInteger(row.sample_interval, "sample interval"),
    messageCount: nonnegativeInteger(row.message_count, "message count"),
    sourceIp: nonemptyString(row.source_ip, "source IP"),
    dkimEvaluated: nonemptyString(row.dkim_evaluated, "DKIM result"),
    spfEvaluated: nonemptyString(row.spf_evaluated, "SPF result"),
    inclusionOrigin: inclusionOrigin(row.inclusion_origin),
  };
}

function inclusionOrigin(value: unknown): OverviewRollupInput["inclusionOrigin"] {
  if (
    value === "authentically-included" ||
    value === "operator-included" ||
    value === "unassessed"
  ) {
    return value;
  }
  throw new Error("overview rollup inclusion origin is invalid");
}

function assessmentFromRow(value: unknown, tenantId: string): OverviewAssessmentActivityInput {
  const row = tenantRow(value, tenantId, "overview assessment");
  const outcome = row.outcome;
  if (
    outcome !== "complete" &&
    outcome !== "partial" &&
    outcome !== "failed" &&
    outcome !== "unknown"
  ) {
    throw new Error("overview assessment outcome is invalid");
  }
  return {
    runId: positiveInteger(row.id, "assessment id"),
    policyDomain: nonemptyString(row.domain, "assessment domain"),
    score: nullableNumber(row.score, "assessment score"),
    grade: nullableString(row.grade, "assessment grade"),
    outcome,
    finishedAt: nullableString(row.finished_at, "assessment finished time"),
  };
}

function tenantRow(value: unknown, tenantId: string, label: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (value as Record<string, unknown>).tenant_id !== tenantId
  ) {
    throw new Error(`${label} crossed its tenant boundary`);
  }
  return value as Record<string, unknown>;
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("overview tenant ID is required");
  return tenantId;
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = nonnegativeInteger(value, label);
  if (parsed < 1) throw new Error(`${label} is invalid`);
  return parsed;
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value as number;
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value !== null && typeof value !== "string") {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function nullableNumber(value: unknown, label: string): number | null {
  if (value !== null && typeof value !== "number") {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
