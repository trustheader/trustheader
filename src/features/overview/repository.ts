import type { AlertRepository } from "../../alerting/repository";
import type { DomainDnsSnapshotStore } from "../../data/domain-snapshots";
import type { MonitoredDomainStore } from "../../data/domains";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { requiredRecordsFor } from "../../domains/records";
import { domainHealthFromSnapshot, verificationFromSnapshot } from "../../domains/verification";
import type { IngestMode } from "../../ingest/addressing";
import type {
  OverviewAlignmentDay,
  OverviewAssessmentActivityInput,
  OverviewAssessmentDayInput,
  OverviewReportActivityInput,
  OverviewTrafficPopulation,
} from "./model";
import type { OverviewInputWithSummary, OverviewTrafficSummary } from "./projection";

const RANGE_DAYS = 30;
const DAY_SECONDS = 86_400;

export interface OverviewRepository {
  load(tenantId: string): Promise<OverviewInputWithSummary>;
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
        const health = domainHealthFromSnapshot(required, snapshot, now);
        const recordsToReview =
          health === null
            ? required.map(({ kind, name }) => ({ kind, name, status: "not-checked" as const }))
            : health.status === "verified" && !health.isStale
              ? []
              : (verificationFromSnapshot(required, snapshot)?.records ?? [])
                  .filter(({ status }) => health.isStale || status !== "published")
                  .map(({ kind, name, status }) => ({ kind, name, status }));
        domains.push({
          domain: row.domain,
          isActive: row.is_active === 1,
          health,
          recordsToReview,
        });
      }

      const since = Math.floor(now.getTime() / 1_000) - RANGE_DAYS * DAY_SECONDS;
      const until = Math.floor(now.getTime() / 1_000);
      const summaryRows = await prepareTenantScoped(
        options.database,
        tenant,
        `WITH evaluated AS (
           SELECT
             report.tenant_id,
             row.source_ip,
             CASE WHEN row.count > 0 THEN CAST(row.count AS REAL) ELSE 0.0 END AS count,
             lower(trim(row.dkim_evaluated)) AS dkim,
             lower(trim(row.spf_evaluated)) AS spf,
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
           FROM monitored_domain AS domain
           INNER JOIN report
             ON report.tenant_id = domain.tenant_id
            AND domain.domain = report.policy_domain
           INNER JOIN dmarc_row AS row
             ON row.tenant_id = report.tenant_id
            AND row.report_id = report.id
           WHERE domain.tenant_id = ?
             AND domain.is_active = 1
             AND report.tenant_id = ?
             AND report.report_type = 'dmarc-aggregate'
             AND report.period_end >= ?
             AND report.period_start < ?
             AND (report.authenticity_effective_disposition IS NULL
               OR report.authenticity_effective_disposition = 'include')
         )
         SELECT
           tenant_id,
           'total' AS bucket,
           COALESCE(SUM(count), 0) AS message_volume,
           COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' THEN count ELSE 0.0 END), 0) AS aligned_messages,
           COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' OR (dkim = 'fail' AND spf = 'fail')
               THEN count ELSE 0.0 END), 0) AS evaluated_messages,
           COUNT(DISTINCT source_ip) AS sending_sources
         FROM evaluated
         GROUP BY tenant_id
         UNION ALL
         SELECT
           tenant_id,
           inclusion_origin AS bucket,
           COALESCE(SUM(count), 0) AS message_volume,
           COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' THEN count ELSE 0.0 END), 0) AS aligned_messages,
           COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' OR (dkim = 'fail' AND spf = 'fail')
               THEN count ELSE 0.0 END), 0) AS evaluated_messages,
           COUNT(DISTINCT source_ip) AS sending_sources
         FROM evaluated
         GROUP BY tenant_id, inclusion_origin`,
        [tenant, since, until],
      ).all();
      const rollupSummary = trafficSummaryFromRows(summaryRows.results, tenant);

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
      const firstDay = (Math.floor(until / DAY_SECONDS) - (RANGE_DAYS - 1)) * DAY_SECONDS;
      const alignmentTrend = await loadAlignmentTrend(options.database, tenant, firstDay, until);
      const reports = await loadRecentReports(options.database, tenant);
      const assessmentDays = await loadAssessmentDays(options.database, tenant, firstDay, until);
      return {
        undeliverableAlertRules,
        alignmentTrend,
        reports,
        assessmentDays,
        domains,
        rollups: [],
        rollupSummary,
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

async function loadAlignmentTrend(
  database: TenantDatabase,
  tenant: string,
  firstDay: number,
  until: number,
): Promise<readonly OverviewAlignmentDay[]> {
  const { results } = await prepareTenantScoped(
    database,
    tenant,
    `WITH evaluated AS (
       SELECT report.tenant_id, date(report.period_start, 'unixepoch') AS day,
              CASE WHEN row.count > 0 THEN CAST(row.count AS REAL) ELSE 0.0 END AS count,
              lower(trim(row.dkim_evaluated)) AS dkim, lower(trim(row.spf_evaluated)) AS spf
       FROM monitored_domain AS domain
       JOIN report
         ON report.tenant_id = domain.tenant_id AND domain.domain = report.policy_domain
       JOIN dmarc_row AS row
         ON row.tenant_id = report.tenant_id AND row.report_id = report.id
       WHERE domain.tenant_id = ? AND domain.is_active = 1
         AND report.report_type = 'dmarc-aggregate'
         AND report.period_end >= ? AND report.period_start >= ? AND report.period_start < ?
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
     )
     SELECT tenant_id, day,
            COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' THEN count ELSE 0.0 END), 0) AS aligned,
            COALESCE(SUM(CASE WHEN dkim = 'pass' OR spf = 'pass' OR (dkim = 'fail' AND spf = 'fail')
                THEN count ELSE 0.0 END), 0) AS evaluated
     FROM evaluated
     GROUP BY tenant_id, day ORDER BY day LIMIT 31`,
    [firstDay, firstDay, until],
  ).all();
  const days = new Map<string, OverviewAlignmentDay>();
  for (const value of results) {
    const row = tenantRow(value, tenant, "overview alignment day");
    const day = calendarDay(row.day);
    const rawEvaluated = nonnegativeCount(row.evaluated, "evaluated messages");
    const rawAligned = nonnegativeCount(row.aligned, "aligned messages");
    if (rawAligned > rawEvaluated || day < dayAt(firstDay) || day > dayAt(until)) {
      throw new Error("overview alignment day is invalid");
    }
    days.set(day, {
      day,
      evaluatedMessages: saturateSafeInteger(rawEvaluated),
      alignedPassRate: computeAlignedPassRate(rawAligned, rawEvaluated),
    });
  }
  return Array.from({ length: RANGE_DAYS }, (_, index) => {
    const day = dayAt(firstDay + index * DAY_SECONDS);
    return days.get(day) ?? { day, alignedPassRate: null, evaluatedMessages: 0 };
  });
}

async function loadRecentReports(
  database: TenantDatabase,
  tenant: string,
): Promise<readonly OverviewReportActivityInput[]> {
  const { results } = await prepareTenantScoped(
    database,
    tenant,
    `SELECT report.tenant_id, report.id, report.report_type, report.policy_domain, report.received_at
     FROM report
     JOIN monitored_domain AS domain
       ON domain.tenant_id = report.tenant_id AND domain.domain = report.policy_domain
     WHERE report.tenant_id = ? AND domain.is_active = 1
     ORDER BY report.received_at DESC, report.id DESC LIMIT 3`,
  ).all();
  return results.map((value) => {
    const row = tenantRow(value, tenant, "overview report activity");
    return {
      reportId: positiveInteger(row.id, "report ID"),
      reportType: nonemptyString(row.report_type, "report type"),
      policyDomain: nonemptyString(row.policy_domain, "report domain"),
      receivedAt: nonemptyString(row.received_at, "report received time"),
    };
  });
}

async function loadAssessmentDays(
  database: TenantDatabase,
  tenant: string,
  firstDay: number,
  until: number,
): Promise<readonly OverviewAssessmentDayInput[]> {
  const { results } = await prepareTenantScoped(
    database,
    tenant,
    `SELECT tenant_id, date(finished_at) AS day, COUNT(*) AS total,
            SUM(CASE WHEN outcome = 'partial' THEN 1 ELSE 0 END) AS partial,
            SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN outcome IN ('complete', 'partial', 'failed') THEN 0 ELSE 1 END) AS unknown
     FROM assessment_run
     WHERE tenant_id = ? AND date(finished_at) BETWEEN ? AND ?
     GROUP BY tenant_id, day ORDER BY day DESC LIMIT 4`,
    [dayAt(firstDay), dayAt(until)],
  ).all();
  return results.map((value) => {
    const row = tenantRow(value, tenant, "overview assessment day");
    return {
      day: calendarDay(row.day),
      total: positiveInteger(row.total, "assessment total"),
      partial: nonnegativeInteger(row.partial, "partial assessments"),
      failed: nonnegativeInteger(row.failed, "failed assessments"),
      unknown: nonnegativeInteger(row.unknown, "unknown assessments"),
    };
  });
}

function dayAt(epochSeconds: number): string {
  return new Date(epochSeconds * 1_000).toISOString().slice(0, 10);
}

function calendarDay(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new Error("overview day is invalid");
  }
  return value;
}

function emptyTrafficPopulation(): OverviewTrafficPopulation {
  return Object.freeze({
    messageVolume: 0,
    alignedPassRate: null,
    sendingSources: 0,
  });
}

function trafficSummaryFromRows(
  rows: readonly unknown[],
  tenantId: string,
): OverviewTrafficSummary {
  let total = emptyTrafficPopulation();
  let authenticallyIncluded = emptyTrafficPopulation();
  let operatorIncluded = emptyTrafficPopulation();
  let unassessed = emptyTrafficPopulation();

  for (const value of rows) {
    const row = tenantRow(value, tenantId, "overview rollup summary");
    const bucket = nonemptyString(row.bucket, "overview rollup bucket");
    const rawMessageVolume = nonnegativeCount(row.message_volume, "message volume");
    const rawAlignedMessages = nonnegativeCount(row.aligned_messages, "aligned messages");
    const rawEvaluatedMessages = nonnegativeCount(row.evaluated_messages, "evaluated messages");
    const sendingSources = saturateSafeInteger(
      nonnegativeCount(row.sending_sources, "sending sources"),
    );
    if (rawAlignedMessages > rawEvaluatedMessages) {
      throw new Error("overview rollup summary aligned messages exceed evaluated messages");
    }
    const population: OverviewTrafficPopulation = Object.freeze({
      messageVolume: saturateSafeInteger(rawMessageVolume),
      alignedPassRate: computeAlignedPassRate(rawAlignedMessages, rawEvaluatedMessages),
      sendingSources,
    });
    if (bucket === "total") total = population;
    else if (bucket === "authentically-included") authenticallyIncluded = population;
    else if (bucket === "operator-included") operatorIncluded = population;
    else if (bucket === "unassessed") unassessed = population;
    else throw new Error("overview rollup inclusion origin is invalid");
  }

  return Object.freeze({
    ...total,
    authenticityOrigins: Object.freeze({
      authenticallyIncluded,
      operatorIncluded,
      unassessed,
    }),
  });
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

function nonnegativeCount(value: unknown, label: string): number {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`${label} is invalid`);
    return Number(value);
  }
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    throw new Error(`${label} is invalid`);
  }
  if (Number.isFinite(value) && value <= Number.MAX_SAFE_INTEGER && !Number.isInteger(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function saturateSafeInteger(value: number): number {
  if (!Number.isFinite(value) || value >= Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.trunc(value);
}

function computeAlignedPassRate(aligned: number, evaluated: number): number | null {
  if (evaluated === 0 || !Number.isFinite(evaluated)) return null;
  return Math.round((aligned / evaluated) * 10_000) / 100;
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
