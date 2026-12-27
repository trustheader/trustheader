import { boundedMessageCount, messageTotalSql } from "../../data/message-counts";
import type { TenantDatabase } from "../../data/tenant";
import { createD1ExportRepository } from "../export/d1-repository";
import { canonicalExportPeriod, validateExportScope } from "./cadence";
import type {
  ExportChangeSummary,
  ExportComplianceTrend,
  ExportDomainPosture,
  ExportDomainSnapshot,
  ExportFindingSeverity,
  ExportFindingStatus,
  ExportFindingSummary,
  ExportPeriod,
  ExportScope,
  ExportSnapshot,
  ExportSourceSummary,
  ScheduledExportDataSource,
} from "./types";

const MAX_DOMAINS = 1_000;
const MAX_FINDINGS = 5_000;
const MAX_CHANGES = 5_000;
const MAX_TOP_SOURCES = 5;
const MAX_CONCURRENT_SNAPSHOT_LOADERS = 5;

type SnapshotLoader = () => Promise<unknown>;
type SnapshotLoaderResults<T extends readonly SnapshotLoader[]> = {
  -readonly [K in keyof T]: T[K] extends SnapshotLoader ? Awaited<ReturnType<T[K]>> : never;
};

interface MetricRow {
  readonly policyDomain: string;
  readonly messageCount: number;
  readonly alignedMessageCount: number;
  readonly messageWeight: number;
  readonly alignedMessageWeight: number;
  readonly failedMessageWeight: number;
  readonly reportCount: number;
}

interface AssessmentRow {
  readonly id: number;
  readonly domain: string;
  readonly score: number | null;
  readonly grade: string | null;
  readonly outcome: "complete" | "partial" | "failed" | "unknown";
  readonly finishedAt: string | null;
}

export function createD1ScheduledExportDataSource(
  database: TenantDatabase,
): ScheduledExportDataSource {
  const rows = createD1ExportRepository(database);
  return {
    ...rows,
    async loadSnapshot(tenantId, requestedScope, requestedPeriod, requestedPreviousPeriod) {
      const tenant = requiredTenant(tenantId);
      const scope = validateExportScope(requestedScope);
      const period = canonicalExportPeriod(requestedPeriod);
      const previousPeriod =
        requestedPreviousPeriod === undefined
          ? equalDurationPreviousPeriod(period)
          : canonicalExportPeriod(requestedPreviousPeriod);
      if (previousPeriod.end !== period.start) {
        throw new Error("scheduled export previous period is not contiguous");
      }
      const loaders = [
        () => loadDomains(database, tenant, scope),
        () => loadMetrics(database, tenant, scope, period),
        () => loadMetrics(database, tenant, scope, previousPeriod),
        () => loadAssessments(database, tenant, scope, period),
        () => loadFindings(database, tenant, scope, period),
        () => loadChanges(database, tenant, scope, period),
        () => loadComplianceTrend(database, tenant, scope, period),
        () => loadTopSources(database, tenant, scope, period),
        () => loadReportInclusion(database, tenant, scope, period),
      ] as const;
      const [
        domains,
        metrics,
        previousMetrics,
        assessments,
        findings,
        changes,
        complianceTrend,
        topSources,
        reportInclusion,
      ] = await runBounded(loaders, MAX_CONCURRENT_SNAPSHOT_LOADERS);
      const activeDomains = new Set(domains);
      const scopedMetrics = metrics.filter(({ policyDomain }) => activeDomains.has(policyDomain));
      const scopedPreviousMetrics = previousMetrics.filter(({ policyDomain }) =>
        activeDomains.has(policyDomain),
      );
      const scopedAssessments = assessments.filter(({ domain }) => activeDomains.has(domain));
      const scopedFindings = findings.filter(
        ({ policyDomain }) => policyDomain !== null && activeDomains.has(policyDomain),
      );
      const scopedChanges = changes.filter(
        ({ policyDomain }) => policyDomain === null || activeDomains.has(policyDomain),
      );
      const metricByDomain = new Map(scopedMetrics.map((metric) => [metric.policyDomain, metric]));
      const assessmentByDomain = new Map(
        scopedAssessments.map((assessment) => [assessment.domain, assessment]),
      );
      const findingsByDomain = groupFindings(scopedFindings);
      const domainSnapshots = domains.map((domain) =>
        domainSnapshot(
          domain,
          metricByDomain.get(domain),
          assessmentByDomain.get(domain),
          findingsByDomain.get(domain) ?? [],
          period,
        ),
      );
      const observationsAvailable = scopedMetrics.length > 0;
      const messageWeight = observationsAvailable
        ? scopedMetrics.reduce((total, row) => total + row.messageWeight, 0)
        : null;
      const alignedMessageWeight = observationsAvailable
        ? scopedMetrics.reduce((total, row) => total + row.alignedMessageWeight, 0)
        : null;
      const failedMessageWeight = observationsAvailable
        ? scopedMetrics.reduce((total, row) => total + row.failedMessageWeight, 0)
        : null;
      const messageCount = messageWeight === null ? null : boundedMessageCount(messageWeight);
      const alignedMessageCount =
        alignedMessageWeight === null ? null : boundedMessageCount(alignedMessageWeight);
      const failedMessageCount =
        failedMessageWeight === null ? null : boundedMessageCount(failedMessageWeight);
      const alignedPassRate =
        messageWeight === null || alignedMessageWeight === null || messageWeight === 0
          ? null
          : alignedMessageWeight / messageWeight;
      const previousMessageWeight =
        scopedPreviousMetrics.length === 0
          ? null
          : scopedPreviousMetrics.reduce((total, row) => total + row.messageWeight, 0);
      const previousMessageCount =
        previousMessageWeight === null ? null : boundedMessageCount(previousMessageWeight);
      const previousAlignedMessageWeight =
        scopedPreviousMetrics.length === 0
          ? null
          : scopedPreviousMetrics.reduce((total, row) => total + row.alignedMessageWeight, 0);
      return {
        scope,
        period,
        generatedAt: new Date().toISOString(),
        totals: {
          messageCount,
          alignedMessageCount,
          failedMessageCount,
          alignedPassRate,
          reportCount: observationsAvailable
            ? scopedMetrics.reduce((total, row) => total + row.reportCount, 0)
            : null,
          domainsTotal: domains.length,
          domainsChecked: domainSnapshots.filter(({ posture }) => isCheckedPosture(posture)).length,
        },
        reportInclusion,
        complianceTrend,
        previousPeriod: {
          period: previousPeriod,
          messageCount: previousMessageCount,
          alignedPassRate:
            previousMessageWeight === null ||
            previousAlignedMessageWeight === null ||
            previousMessageWeight === 0
              ? null
              : previousAlignedMessageWeight / previousMessageWeight,
          reportCount:
            scopedPreviousMetrics.length === 0
              ? null
              : scopedPreviousMetrics.reduce((total, row) => total + row.reportCount, 0),
        },
        topSources,
        domains: domainSnapshots,
        findings: scopedFindings,
        changes: scopedChanges,
      } satisfies ExportSnapshot;
    },
  };
}

function equalDurationPreviousPeriod(period: ExportPeriod): ExportPeriod {
  const canonical = canonicalExportPeriod(period);
  const start = Date.parse(canonical.start);
  const end = Date.parse(canonical.end);
  const previousStart = new Date(start - (end - start)).toISOString();
  return {
    key: `${previousStart}/${canonical.start}`,
    start: previousStart,
    end: canonical.start,
  };
}

function runBounded<T extends readonly SnapshotLoader[]>(
  loaders: T,
  limit: number,
): Promise<SnapshotLoaderResults<T>> {
  const waiting: (() => void)[] = [];
  let active = 0;

  const drain = (): void => {
    while (active < limit) {
      const next = waiting.shift();
      if (next === undefined) return;
      next();
    }
  };

  const results = loaders.map(
    (loader) =>
      new Promise<unknown>((resolve, reject) => {
        waiting.push(() => {
          active += 1;
          void Promise.resolve()
            .then(loader)
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              drain();
            });
        });
      }),
  );
  drain();
  return Promise.all(results) as Promise<SnapshotLoaderResults<T>>;
}

async function loadDomains(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
): Promise<readonly string[]> {
  const scoped = scopeFilter(scope, "domain");
  const result = await database
    .prepare(
      `SELECT tenant_id, domain
       FROM monitored_domain
       WHERE tenant_id = ? AND is_active = 1${scoped.sql}
       ORDER BY domain
       LIMIT ?`,
    )
    .bind(tenantId, ...scoped.params, MAX_DOMAINS + 1)
    .all();
  if (result.results.length > MAX_DOMAINS) {
    throw new Error("scheduled export domain limit exceeded");
  }
  return result.results.map((value) => {
    const row = tenantRow(value, tenantId, "scheduled export domain");
    return nonemptyString(row.domain, "scheduled export domain");
  });
}

async function loadMetrics(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<readonly MetricRow[]> {
  const scoped = scopeFilter(scope, "report.policy_domain");
  const result = await database
    .prepare(
      `SELECT
         report.tenant_id,
         report.policy_domain,
         ${messageTotalSql("COALESCE(row.count, 0)")} AS message_count,
         ${messageTotalSql(`CASE
           WHEN row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass'
             THEN row.count ELSE 0 END`)} AS aligned_message_count,
         TOTAL(COALESCE(row.count, 0)) AS message_weight,
         TOTAL(CASE
           WHEN row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass'
             THEN row.count ELSE 0 END) AS aligned_message_weight,
         TOTAL(CASE
           WHEN row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass'
             THEN 0 ELSE COALESCE(row.count, 0) END) AS failed_message_weight,
         COUNT(DISTINCT report.id) AS report_count
       FROM report AS report
       LEFT JOIN dmarc_row AS row
         ON row.tenant_id = report.tenant_id AND row.report_id = report.id
       WHERE report.tenant_id = ?
         AND report.received_at >= ?
         AND report.received_at < ?${scoped.sql}
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
       GROUP BY report.tenant_id, report.policy_domain
       ORDER BY report.policy_domain
       LIMIT ?`,
    )
    .bind(tenantId, period.start, period.end, ...scoped.params, MAX_DOMAINS + 1)
    .all();
  if (result.results.length > MAX_DOMAINS) {
    throw new Error("scheduled export metric domain limit exceeded");
  }
  return result.results.map((value) => {
    const row = tenantRow(value, tenantId, "scheduled export metric");
    const messageCount = nonnegativeInteger(row.message_count, "scheduled export message count");
    const alignedMessageCount = nonnegativeInteger(
      row.aligned_message_count,
      "scheduled export aligned message count",
    );
    const messageWeight =
      row.message_weight === undefined
        ? messageCount
        : nonnegativeWeight(row.message_weight, "scheduled export message weight");
    const alignedMessageWeight =
      row.aligned_message_weight === undefined
        ? alignedMessageCount
        : nonnegativeWeight(row.aligned_message_weight, "scheduled export aligned weight");
    const failedMessageWeight =
      row.failed_message_weight === undefined
        ? Math.max(0, messageWeight - alignedMessageWeight)
        : nonnegativeWeight(row.failed_message_weight, "scheduled export failed weight");
    return {
      policyDomain: nonemptyString(row.policy_domain, "scheduled export metric domain"),
      messageCount,
      alignedMessageCount,
      messageWeight,
      alignedMessageWeight,
      failedMessageWeight,
      reportCount: nonnegativeInteger(row.report_count, "scheduled export report count"),
    };
  });
}

async function loadTopSources(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<readonly ExportSourceSummary[]> {
  const scoped = scopeFilter(scope, "report.policy_domain");
  const result = await database
    .prepare(
      `SELECT
         row.tenant_id,
         COALESCE(
           NULLIF(TRIM(source.provider_key), ''),
           NULLIF(TRIM(source.as_org), ''),
           'Unidentified source'
         ) AS source_name,
         ${messageTotalSql("row.count")} AS message_count,
         ${messageTotalSql(`CASE
           WHEN row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass'
             THEN row.count ELSE 0 END`)} AS aligned_message_count,
         TOTAL(row.count) AS message_weight,
         TOTAL(CASE
           WHEN row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass'
             THEN row.count ELSE 0 END) AS aligned_message_weight
       FROM dmarc_row AS row
       INNER JOIN report
         ON report.tenant_id = row.tenant_id AND report.id = row.report_id
       INNER JOIN monitored_domain
         ON monitored_domain.tenant_id = report.tenant_id
        AND monitored_domain.domain = report.policy_domain
        AND monitored_domain.is_active = 1
       LEFT JOIN source
         ON source.tenant_id = row.tenant_id AND source.ip = row.source_ip
       WHERE row.tenant_id = ?
         AND report.tenant_id = ?
         AND report.received_at >= ?
         AND report.received_at < ?${scoped.sql}
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
       GROUP BY row.tenant_id, source_name
       ORDER BY TOTAL(row.count) DESC, source_name
       LIMIT ?`,
    )
    .bind(tenantId, tenantId, period.start, period.end, ...scoped.params, MAX_TOP_SOURCES)
    .all();
  return result.results.map((value) => {
    const row = tenantRow(value, tenantId, "scheduled export source summary");
    const messageCount = nonnegativeInteger(
      row.message_count,
      "scheduled export source message count",
    );
    const alignedMessageCount = nonnegativeInteger(
      row.aligned_message_count,
      "scheduled export source aligned message count",
    );
    const messageWeight =
      row.message_weight === undefined
        ? messageCount
        : nonnegativeWeight(row.message_weight, "scheduled export source message weight");
    const alignedMessageWeight =
      row.aligned_message_weight === undefined
        ? alignedMessageCount
        : nonnegativeWeight(row.aligned_message_weight, "scheduled export source aligned weight");
    return {
      name: nonemptyString(row.source_name, "scheduled export source name"),
      messageCount,
      alignedMessageCount,
      alignedPassRate: messageWeight === 0 ? null : alignedMessageWeight / messageWeight,
    };
  });
}

async function loadReportInclusion(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<ExportSnapshot["reportInclusion"]> {
  const scoped = scopeFilter(scope, "report.policy_domain");
  const result = await database
    .prepare(
      `SELECT
         report.tenant_id,
         SUM(CASE WHEN latest_override.decision = 'include' THEN 0 ELSE 1 END)
           AS default_included_report_count,
         SUM(CASE WHEN latest_override.decision = 'include' THEN 1 ELSE 0 END)
           AS operator_included_report_count
       FROM report AS report
       INNER JOIN monitored_domain AS monitored_domain
         ON monitored_domain.tenant_id = report.tenant_id
        AND monitored_domain.domain = report.policy_domain
        AND monitored_domain.is_active = 1
       LEFT JOIN report_authenticity_override AS latest_override
         ON latest_override.tenant_id = report.tenant_id
        AND latest_override.report_id = report.id
        AND latest_override.commit_order = (
          SELECT MAX(candidate.commit_order)
          FROM report_authenticity_override AS candidate
          WHERE candidate.tenant_id = report.tenant_id
            AND candidate.report_id = report.id
        )
       WHERE report.tenant_id = ?
         AND report.received_at >= ?
         AND report.received_at < ?${scoped.sql}
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
       GROUP BY report.tenant_id`,
    )
    .bind(tenantId, period.start, period.end, ...scoped.params)
    .all();
  const value = result.results[0];
  if (value === undefined) {
    return { defaultIncludedReportCount: 0, operatorIncludedReportCount: 0 };
  }
  const row = tenantRow(value, tenantId, "scheduled export report inclusion");
  return {
    defaultIncludedReportCount: nonnegativeInteger(
      row.default_included_report_count,
      "scheduled export default-included report count",
    ),
    operatorIncludedReportCount: nonnegativeInteger(
      row.operator_included_report_count,
      "scheduled export operator-included report count",
    ),
  };
}

async function loadComplianceTrend(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<ExportComplianceTrend> {
  const scoped = scopeFilter(scope, "candidate.domain");
  const result = await database
    .prepare(
      `WITH ranked AS (
         SELECT
           candidate.tenant_id,
           candidate.domain,
           candidate.score,
           ROW_NUMBER() OVER (
             PARTITION BY candidate.tenant_id, candidate.domain
             ORDER BY COALESCE(candidate.finished_at, candidate.started_at), candidate.id
           ) AS first_position,
           ROW_NUMBER() OVER (
             PARTITION BY candidate.tenant_id, candidate.domain
             ORDER BY COALESCE(candidate.finished_at, candidate.started_at) DESC, candidate.id DESC
           ) AS last_position,
           COUNT(*) OVER (
             PARTITION BY candidate.tenant_id, candidate.domain
           ) AS score_count
         FROM assessment_run AS candidate
         INNER JOIN monitored_domain
           ON monitored_domain.tenant_id = candidate.tenant_id
          AND monitored_domain.domain = candidate.domain
          AND monitored_domain.is_active = 1
         WHERE candidate.tenant_id = ?
           AND candidate.started_at >= ?
           AND candidate.started_at < ?
           AND candidate.score IS NOT NULL${scoped.sql}
       ), domain_scores AS (
         SELECT
           tenant_id,
           domain,
           MAX(CASE WHEN first_position = 1 THEN score END) AS start_score,
           MAX(CASE WHEN last_position = 1 THEN score END) AS end_score
         FROM ranked
         WHERE score_count >= 2
         GROUP BY tenant_id, domain
       )
       SELECT
         tenant_id,
         AVG(start_score) AS start_score,
         AVG(end_score) AS end_score,
         COUNT(*) AS domains_compared
       FROM domain_scores
       GROUP BY tenant_id`,
    )
    .bind(tenantId, period.start, period.end, ...scoped.params)
    .all();
  const value = result.results[0];
  if (value === undefined) return unavailableComplianceTrend();
  const row = tenantRow(value, tenantId, "scheduled export compliance trend");
  const domainsCompared = nonnegativeInteger(
    row.domains_compared,
    "scheduled export compliance trend domain count",
  );
  const startScore = nullableNumber(row.start_score, "scheduled export compliance start score");
  const endScore = nullableNumber(row.end_score, "scheduled export compliance end score");
  if (domainsCompared === 0 || startScore === null || endScore === null) {
    return unavailableComplianceTrend();
  }
  return {
    direction:
      endScore > startScore ? "improved" : endScore < startScore ? "declined" : "unchanged",
    startScore,
    endScore,
    domainsCompared,
  };
}

function unavailableComplianceTrend(): ExportComplianceTrend {
  return {
    direction: "unavailable",
    startScore: null,
    endScore: null,
    domainsCompared: 0,
  };
}

async function loadAssessments(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<readonly AssessmentRow[]> {
  const scoped = scopeFilter(scope, "candidate.domain");
  const result = await database
    .prepare(
      `SELECT tenant_id, id, domain, score, grade, outcome, finished_at
       FROM (
         SELECT
           candidate.tenant_id, candidate.id, candidate.domain,
           candidate.score, candidate.grade, candidate.outcome,
           candidate.finished_at,
           ROW_NUMBER() OVER (
             PARTITION BY candidate.tenant_id, candidate.domain
             ORDER BY COALESCE(candidate.finished_at, candidate.started_at) DESC,
                      candidate.id DESC
           ) AS position
         FROM assessment_run AS candidate
         WHERE candidate.tenant_id = ?
           AND candidate.started_at < ?${scoped.sql}
       )
       WHERE position = 1
       ORDER BY domain
       LIMIT ?`,
    )
    .bind(tenantId, period.end, ...scoped.params, MAX_DOMAINS + 1)
    .all();
  if (result.results.length > MAX_DOMAINS) {
    throw new Error("scheduled export assessment domain limit exceeded");
  }
  return result.results.map((value) => assessmentRow(value, tenantId));
}

async function loadFindings(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<readonly ExportFindingSummary[]> {
  const scoped = scopeFilter(scope, "candidate.domain");
  const result = await database
    .prepare(
      `WITH latest_assessments AS (
         SELECT tenant_id, id, domain
         FROM (
           SELECT
             candidate.tenant_id, candidate.id, candidate.domain,
             ROW_NUMBER() OVER (
               PARTITION BY candidate.tenant_id, candidate.domain
               ORDER BY COALESCE(candidate.finished_at, candidate.started_at) DESC,
                        candidate.id DESC
             ) AS position
           FROM assessment_run AS candidate
           WHERE candidate.tenant_id = ?
             AND candidate.started_at < ?${scoped.sql}
         )
         WHERE position = 1
       )
       SELECT
         finding.tenant_id, assessment.domain, finding.check_id,
         finding.status, finding.severity, finding.detail
       FROM latest_assessments AS assessment
       INNER JOIN assessment_finding AS finding
         ON finding.tenant_id = assessment.tenant_id
        AND finding.assessment_run_id = assessment.id
       WHERE finding.tenant_id = ?
       ORDER BY assessment.domain, finding.check_id
       LIMIT ?`,
    )
    .bind(tenantId, period.end, ...scoped.params, tenantId, MAX_FINDINGS + 1)
    .all();
  if (result.results.length > MAX_FINDINGS) {
    throw new Error("scheduled export finding limit exceeded");
  }
  return result.results.map((value) => {
    const row = tenantRow(value, tenantId, "scheduled export finding");
    return {
      policyDomain: nonemptyString(row.domain, "scheduled export finding domain"),
      title: nonemptyString(row.check_id, "scheduled export finding title"),
      status: findingStatus(row.status),
      severity: findingSeverity(row.severity),
      detail: nullableString(row.detail, "scheduled export finding detail"),
    };
  });
}

async function loadChanges(
  database: TenantDatabase,
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<readonly ExportChangeSummary[]> {
  const scoped = scopeFilter(scope, "domain");
  const result = await database
    .prepare(
      `SELECT tenant_id, domain, event_type, detail, created_at
       FROM alert_event
       WHERE tenant_id = ?
         AND created_at >= ? AND created_at < ?${scoped.sql}
       ORDER BY created_at, id
       LIMIT ?`,
    )
    .bind(tenantId, period.start, period.end, ...scoped.params, MAX_CHANGES + 1)
    .all();
  if (result.results.length > MAX_CHANGES) {
    throw new Error("scheduled export change limit exceeded");
  }
  return result.results.map((value) => {
    const row = tenantRow(value, tenantId, "scheduled export change");
    const eventType = nonemptyString(row.event_type, "scheduled export change type");
    const detail = nullableString(row.detail, "scheduled export change detail");
    return {
      policyDomain: nullableString(row.domain, "scheduled export change domain"),
      at: validTimestamp(row.created_at, "scheduled export change time"),
      description: detail === null ? eventType : `${eventType}: ${detail}`,
    };
  });
}

function domainSnapshot(
  domain: string,
  metric: MetricRow | undefined,
  assessment: AssessmentRow | undefined,
  findings: readonly ExportFindingSummary[],
  period: ExportPeriod,
): ExportDomainSnapshot {
  const posture = domainPosture(assessment, findings, period);
  const messageCount = metric?.messageCount ?? null;
  return {
    policyDomain: domain,
    posture,
    messageCount,
    alignedPassRate:
      metric === undefined || metric.messageWeight === 0
        ? null
        : metric.alignedMessageWeight / metric.messageWeight,
    reportCount: metric?.reportCount ?? null,
    assessmentScore: assessment?.score ?? null,
    assessmentGrade: assessment?.grade ?? null,
    criticalFindings: findings.filter(
      ({ severity, status }) => severity === "critical" && status !== "pass",
    ).length,
    warningFindings: findings.filter(
      ({ severity, status }) => severity === "warn" && status !== "pass",
    ).length,
    detail: postureDetail(posture),
  };
}

function domainPosture(
  assessment: AssessmentRow | undefined,
  findings: readonly ExportFindingSummary[],
  period: ExportPeriod,
): ExportDomainPosture {
  if (assessment === undefined) return "unchecked";
  const completedAt = assessment.finishedAt;
  if (completedAt !== null && Date.parse(completedAt) < Date.parse(period.start)) {
    return "stale";
  }
  if (
    assessment.outcome !== "complete" ||
    findings.some(({ status }) => status === "skipped" || status === "error")
  ) {
    return "could-not-check";
  }
  if (findings.some(({ status }) => status === "fail" || status === "warn")) {
    return "action-needed";
  }
  return "healthy";
}

function postureDetail(posture: ExportDomainPosture): string | null {
  switch (posture) {
    case "healthy":
      return null;
    case "action-needed":
      return "One or more findings need review.";
    case "could-not-check":
      return "One or more checks did not complete.";
    case "stale":
      return "The latest assessment predates this reporting period.";
    case "unchecked":
      return "No assessment result is available.";
  }
}

function groupFindings(
  findings: readonly ExportFindingSummary[],
): Map<string, ExportFindingSummary[]> {
  const grouped = new Map<string, ExportFindingSummary[]>();
  for (const finding of findings) {
    if (finding.policyDomain === null) continue;
    const group = grouped.get(finding.policyDomain) ?? [];
    group.push(finding);
    grouped.set(finding.policyDomain, group);
  }
  return grouped;
}

function isCheckedPosture(posture: ExportDomainPosture): boolean {
  return posture === "healthy" || posture === "action-needed";
}

function scopeFilter(
  scope: ExportScope,
  column: string,
): { readonly sql: string; readonly params: readonly string[] } {
  return scope.kind === "all-domains"
    ? { sql: "", params: [] }
    : { sql: ` AND ${column} = ?`, params: [scope.policyDomain] };
}

function assessmentRow(value: unknown, tenantId: string): AssessmentRow {
  const row = tenantRow(value, tenantId, "scheduled export assessment");
  const outcome = row.outcome;
  if (
    outcome !== "complete" &&
    outcome !== "partial" &&
    outcome !== "failed" &&
    outcome !== "unknown"
  ) {
    throw new Error("scheduled export assessment outcome is invalid");
  }
  return {
    id: positiveInteger(row.id, "scheduled export assessment ID"),
    domain: nonemptyString(row.domain, "scheduled export assessment domain"),
    score: nullableNumber(row.score, "scheduled export assessment score"),
    grade: nullableString(row.grade, "scheduled export assessment grade"),
    outcome,
    finishedAt:
      row.finished_at === null
        ? null
        : validTimestamp(row.finished_at, "scheduled export assessment completion"),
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
  if (tenantId === "") throw new Error("scheduled export tenant ID is required");
  return tenantId;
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
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value as number;
}

function nonnegativeWeight(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} is invalid`);
  }
  if (value <= Number.MAX_SAFE_INTEGER && !Number.isSafeInteger(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = nonnegativeInteger(value, label);
  if (parsed === 0) throw new Error(`${label} is invalid`);
  return parsed;
}

function validTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function findingStatus(value: unknown): ExportFindingStatus {
  if (
    value !== "pass" &&
    value !== "fail" &&
    value !== "warn" &&
    value !== "info" &&
    value !== "skipped" &&
    value !== "error"
  ) {
    throw new Error("scheduled export finding status is invalid");
  }
  return value;
}

function findingSeverity(value: unknown): ExportFindingSeverity {
  if (value !== "critical" && value !== "warn" && value !== "info") {
    throw new Error("scheduled export finding severity is invalid");
  }
  return value;
}
