import { addMessages, boundedMessageCount, messageTotalSql } from "../../data/message-counts";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { ReportInclusionMessageCounts } from "../../shared/types";
import type { AlertRuleEvaluatorV1 } from "../evaluation";
import {
  type ComplianceRegressionInput,
  detectComplianceOrPostureRegression,
  type ReporterMeasurement,
  type ReporterPeriod,
} from "../rules";
import { addPopulationDisclosure } from "./population-disclosure";

/**
 * Two completed weeks smooth weekday/reporting cadence, while one completed
 * UTC day keeps the alert timely. Ten percentage points and 100 messages avoid
 * treating small-sample movement as operationally meaningful; the detector
 * also requires 95% two-proportion significance.
 */
export const COMPLIANCE_REGRESSION_DEFAULTS = {
  baselineWindowDays: 14,
  comparisonWindowDays: 1,
  minimumDropPercentagePoints: 10,
  minimumComparedMessages: 100,
} as const;

export type ComplianceRegressionData = Pick<
  ComplianceRegressionInput,
  | "baseline"
  | "comparison"
  | "previousAssessmentScore"
  | "currentAssessmentScore"
  | "responsibleSources"
  | "responsibleFindings"
> & { readonly reportInclusionMessageCounts?: ReportInclusionMessageCounts };

export interface ComplianceRegressionRange {
  readonly baselineStartEpoch: number;
  readonly comparisonStartEpoch: number;
  readonly endEpoch: number;
}

export interface ComplianceRegressionProvider {
  load(
    tenantId: string,
    policyDomain: string,
    range: ComplianceRegressionRange,
  ): Promise<ComplianceRegressionData>;
}

export function createComplianceRegressionEvaluator(
  provider: ComplianceRegressionProvider,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: "compliance-posture-regression",
    scopeKind: "domain",
    async evaluate(context) {
      if (context.policyDomain === null) return null;
      const baselineWindowDays = windowDays(
        context.config.baselineWindowDays,
        COMPLIANCE_REGRESSION_DEFAULTS.baselineWindowDays,
        "baselineWindowDays",
      );
      const comparisonWindowDays = windowDays(
        context.config.comparisonWindowDays,
        COMPLIANCE_REGRESSION_DEFAULTS.comparisonWindowDays,
        "comparisonWindowDays",
      );
      const minimumDropPercentagePoints = finiteParameter(
        context.config.parameters.minimumDropPercentagePoints,
        context.config.threshold > 0
          ? context.config.threshold
          : COMPLIANCE_REGRESSION_DEFAULTS.minimumDropPercentagePoints,
        "minimumDropPercentagePoints",
      );
      const minimumComparedMessages = integerParameter(
        context.config.parameters.minimumComparedMessages,
        COMPLIANCE_REGRESSION_DEFAULTS.minimumComparedMessages,
        "minimumComparedMessages",
      );
      const endEpoch = Math.floor(context.now.getTime() / 1_000);
      const comparisonStartEpoch = endEpoch - comparisonWindowDays * 86_400;
      const baselineStartEpoch = comparisonStartEpoch - baselineWindowDays * 86_400;
      const input = await provider.load(context.tenantId, context.policyDomain, {
        baselineStartEpoch,
        comparisonStartEpoch,
        endEpoch,
      });
      const signal = await detectComplianceOrPostureRegression({
        ...input,
        minimumDropPercentagePoints,
        minimumComparedMessages,
      });
      return addPopulationDisclosure(signal, input.reportInclusionMessageCounts);
    },
  };
}

export function createD1ComplianceRegressionProvider(
  database: TenantDatabase,
): ComplianceRegressionProvider {
  return {
    async load(tenantId, policyDomain, range) {
      const domain = requiredDomain(policyDomain);
      validRange(range);
      const reporterRows = await prepareTenantScoped(
        database,
        tenantId,
        `/* compliance-regression:reporters */
         WITH scoped AS (
           SELECT
             report.tenant_id,
             report.period_end,
             COALESCE(
               NULLIF(trim(report.reporter_org), ''),
               lower(report.reporter_email)
             ) AS reporter_key,
             row.count,
             CASE
               WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
               WHEN latest_override.decision = 'include' THEN 'operator-included'
               ELSE 'authentically-included'
             END AS inclusion_origin,
             CASE
               WHEN lower(row.dkim_evaluated) = 'pass'
                 OR lower(row.spf_evaluated) = 'pass' THEN 1
               WHEN lower(row.dkim_evaluated) = 'fail'
                 AND lower(row.spf_evaluated) = 'fail' THEN 0
               ELSE NULL
             END AS aligned
           FROM report
           INNER JOIN dmarc_row AS row
             ON row.tenant_id = report.tenant_id
            AND row.report_id = report.id
           LEFT JOIN report_authenticity_override AS latest_override
             ON latest_override.tenant_id = report.tenant_id
            AND latest_override.report_id = report.id
            AND latest_override.commit_order = (
              SELECT MAX(history.commit_order)
              FROM report_authenticity_override AS history
              WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id
            )
           WHERE report.tenant_id = ?
             AND report.policy_domain = ?
             AND report.report_type = 'dmarc-aggregate'
             AND report.period_end >= ?
             AND report.period_end < ?
             AND (report.authenticity_effective_disposition IS NULL
               OR report.authenticity_effective_disposition = 'include')
         )
         SELECT
           tenant_id,
           CASE WHEN period_end >= ? THEN 'comparison' ELSE 'baseline' END
             AS period_kind,
           reporter_key,
           TOTAL(CASE WHEN aligned = 1 THEN count ELSE 0 END)
             AS aligned_messages,
           TOTAL(count) AS evaluated_messages,
           ${messageTotalSql("CASE WHEN inclusion_origin = 'authentically-included' THEN count ELSE 0 END")}
             AS authentically_included_messages,
           ${messageTotalSql("CASE WHEN inclusion_origin = 'operator-included' THEN count ELSE 0 END")}
             AS operator_included_messages,
           ${messageTotalSql("CASE WHEN inclusion_origin = 'unassessed' THEN count ELSE 0 END")}
             AS unassessed_messages
         FROM scoped
         WHERE aligned IS NOT NULL
         GROUP BY tenant_id, period_kind, reporter_key
         ORDER BY period_kind, reporter_key
         LIMIT 1001`,
        [domain, range.baselineStartEpoch, range.endEpoch, range.comparisonStartEpoch],
      ).all();
      if (reporterRows.results.length > 1_000) {
        throw new Error("compliance regression reporter limit exceeded");
      }

      const sourceRows = await prepareTenantScoped(
        database,
        tenantId,
        `/* compliance-regression:sources */
         SELECT report.tenant_id, row.source_ip,
                ${messageTotalSql("row.count")} AS failed_messages
         FROM report
         INNER JOIN dmarc_row AS row
           ON row.tenant_id = report.tenant_id
          AND row.report_id = report.id
         WHERE report.tenant_id = ?
           AND report.policy_domain = ?
           AND report.report_type = 'dmarc-aggregate'
           AND report.period_end >= ?
           AND report.period_end < ?
           AND (report.authenticity_effective_disposition IS NULL
             OR report.authenticity_effective_disposition = 'include')
           AND lower(row.dkim_evaluated) = 'fail'
           AND lower(row.spf_evaluated) = 'fail'
         GROUP BY report.tenant_id, row.source_ip
         ORDER BY TOTAL(row.count) DESC, row.source_ip
         LIMIT 10`,
        [domain, range.comparisonStartEpoch, range.endEpoch],
      ).all();

      const assessmentRows = await prepareTenantScoped(
        database,
        tenantId,
        `/* compliance-regression:assessments */
         WITH ranked AS (
           SELECT
             tenant_id,
             id,
             score,
             CASE
               WHEN unixepoch(finished_at) >= ?3 THEN 'current'
               ELSE 'previous'
             END AS period_kind,
             ROW_NUMBER() OVER (
               PARTITION BY CASE
                 WHEN unixepoch(finished_at) >= ?3 THEN 'current'
                 ELSE 'previous'
               END
               ORDER BY unixepoch(finished_at) DESC, id DESC
             ) AS period_rank
           FROM assessment_run
           WHERE tenant_id = ?1
             AND domain = ?2
             AND score IS NOT NULL
             AND finished_at IS NOT NULL
             AND unixepoch(finished_at) >= ?4
             AND unixepoch(finished_at) <= ?5
         )
         SELECT tenant_id, id, score
         FROM ranked
         WHERE period_rank = 1
         ORDER BY CASE period_kind WHEN 'current' THEN 0 ELSE 1 END`,
        [domain, range.comparisonStartEpoch, range.baselineStartEpoch, range.endEpoch],
      ).all();

      const findingRows = await prepareTenantScoped(
        database,
        tenantId,
        `/* compliance-regression:findings */
         SELECT finding.tenant_id, finding.check_id
         FROM assessment_finding AS finding
         INNER JOIN assessment_run AS run
           ON run.tenant_id = finding.tenant_id
          AND run.id = finding.assessment_run_id
         WHERE finding.tenant_id = ?
           AND run.domain = ?
           AND finding.status IN ('fail', 'warn', 'error')
           AND finding.assessment_run_id = (
             SELECT latest.id
             FROM assessment_run AS latest
             WHERE latest.tenant_id = finding.tenant_id
               AND latest.domain = run.domain
               AND latest.score IS NOT NULL
               AND latest.finished_at IS NOT NULL
               AND unixepoch(latest.finished_at) >= ?
               AND unixepoch(latest.finished_at) <= ?
             ORDER BY unixepoch(latest.finished_at) DESC, latest.id DESC
             LIMIT 1
           )
         ORDER BY finding.check_id
         LIMIT 50`,
        [domain, range.comparisonStartEpoch, range.endEpoch],
      ).all();

      const periods = reporterPeriods(reporterRows.results, tenantId);
      const reportInclusionMessageCounts = reportInclusionCounts(reporterRows.results, tenantId);
      const assessments = assessmentScores(assessmentRows.results, tenantId);
      return {
        ...periods,
        currentAssessmentScore: assessments[0] ?? null,
        previousAssessmentScore: assessments[1] ?? null,
        responsibleSources: uniqueStrings(
          sourceRows.results,
          tenantId,
          "source_ip",
          "compliance regression source",
        ),
        responsibleFindings: uniqueStrings(
          findingRows.results,
          tenantId,
          "check_id",
          "compliance regression finding",
        ),
        reportInclusionMessageCounts,
      };
    },
  };
}

function reportInclusionCounts(
  values: readonly unknown[],
  tenantId: string,
): ReportInclusionMessageCounts {
  const counts = { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 };
  for (const value of values) {
    const row = tenantRow(value, tenantId, "compliance regression reporter");
    counts.authenticallyIncluded = addMessages(
      counts.authenticallyIncluded,
      optionalNonnegativeInteger(row.authentically_included_messages),
    );
    counts.operatorIncluded = addMessages(
      counts.operatorIncluded,
      optionalNonnegativeInteger(row.operator_included_messages),
    );
    counts.unassessed = addMessages(
      counts.unassessed,
      optionalNonnegativeInteger(row.unassessed_messages),
    );
  }
  return counts;
}

function reporterPeriods(
  values: readonly unknown[],
  tenantId: string,
): Pick<ComplianceRegressionData, "baseline" | "comparison"> {
  const baseline: ReporterMeasurement[] = [];
  const comparison: ReporterMeasurement[] = [];
  for (const value of values) {
    const row = tenantRow(value, tenantId, "compliance regression reporter");
    const measurement = {
      reporterKey: nonemptyString(row.reporter_key, "reporter key"),
      alignedMessages: nonnegativeMessageWeight(row.aligned_messages, "aligned messages"),
      evaluatedMessages: nonnegativeMessageWeight(row.evaluated_messages, "evaluated messages"),
    };
    if (measurement.alignedMessages > measurement.evaluatedMessages) {
      throw new Error("compliance regression reporter count is invalid");
    }
    if (row.period_kind === "baseline") baseline.push(measurement);
    else if (row.period_kind === "comparison") comparison.push(measurement);
    else throw new Error("compliance regression period kind is invalid");
  }
  const comparisonKeys = new Set(comparison.map((reporter) => reporter.reporterKey));
  const sharedKeys = new Set(
    baseline
      .map((reporter) => reporter.reporterKey)
      .filter((reporterKey) => comparisonKeys.has(reporterKey)),
  );
  return {
    baseline: asPeriod(boundedReporterMeasurements(baseline, sharedKeys)),
    comparison: asPeriod(boundedReporterMeasurements(comparison, sharedKeys)),
  };
}

function boundedReporterMeasurements(
  reporters: readonly ReporterMeasurement[],
  sharedKeys: ReadonlySet<string>,
): readonly ReporterMeasurement[] {
  const sharedEvaluated = reporters.reduce(
    (sum, reporter) =>
      sharedKeys.has(reporter.reporterKey) ? sum + reporter.evaluatedMessages : sum,
    0,
  );
  const sharedScale =
    sharedEvaluated > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER / sharedEvaluated : null;
  return reporters.map((reporter) => {
    if (sharedKeys.has(reporter.reporterKey)) {
      return sharedScale === null ? reporter : scaleReporterMeasurement(reporter, sharedScale);
    }
    if (reporter.evaluatedMessages <= Number.MAX_SAFE_INTEGER) return reporter;
    return scaleReporterMeasurement(reporter, Number.MAX_SAFE_INTEGER / reporter.evaluatedMessages);
  });
}

function scaleReporterMeasurement(
  reporter: ReporterMeasurement,
  scale: number,
): ReporterMeasurement {
  const evaluatedMessages = boundedMessageCount(Math.floor(reporter.evaluatedMessages * scale));
  const alignedMessages = Math.min(
    evaluatedMessages,
    boundedMessageCount(Math.round(reporter.alignedMessages * scale)),
  );
  return {
    reporterKey: reporter.reporterKey,
    alignedMessages,
    evaluatedMessages,
  };
}

function asPeriod(reporters: readonly ReporterMeasurement[]): ReporterPeriod | null {
  return reporters.length === 0 ? null : { reporters };
}

function assessmentScores(values: readonly unknown[], tenantId: string): number[] {
  return values.map((value) => {
    const row = tenantRow(value, tenantId, "compliance regression assessment");
    const score = row.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
      throw new Error("compliance regression assessment score is invalid");
    }
    return score;
  });
}

function uniqueStrings(
  values: readonly unknown[],
  tenantId: string,
  key: string,
  label: string,
): readonly string[] {
  return [
    ...new Set(
      values.map((value) => nonemptyString(tenantRow(value, tenantId, label)[key], label)),
    ),
  ];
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

function requiredDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (domain === "") throw new Error("compliance regression domain is required");
  return domain;
}

function validRange(range: ComplianceRegressionRange): void {
  if (
    !Number.isSafeInteger(range.baselineStartEpoch) ||
    !Number.isSafeInteger(range.comparisonStartEpoch) ||
    !Number.isSafeInteger(range.endEpoch) ||
    range.baselineStartEpoch >= range.comparisonStartEpoch ||
    range.comparisonStartEpoch >= range.endEpoch
  ) {
    throw new Error("compliance regression range is invalid");
  }
}

function windowDays(value: number | null, fallback: number, label: string): number {
  const days = value ?? fallback;
  if (!Number.isSafeInteger(days) || days < 1 || days > 90) {
    throw new Error(`${label} must be an integer between 1 and 90`);
  }
  return days;
}

function finiteParameter(
  value: string | number | boolean | undefined,
  fallback: number,
  label: string,
): number {
  const selected = value ?? fallback;
  if (typeof selected !== "number" || !Number.isFinite(selected) || selected < 0) {
    throw new Error(`${label} must be a nonnegative number`);
  }
  return selected;
}

function integerParameter(
  value: string | number | boolean | undefined,
  fallback: number,
  label: string,
): number {
  const selected = finiteParameter(value, fallback, label);
  if (!Number.isSafeInteger(selected)) {
    throw new Error(`${label} must be an integer`);
  }
  return selected;
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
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

function nonnegativeMessageWeight(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} is invalid`);
  }
  if (value <= Number.MAX_SAFE_INTEGER && !Number.isSafeInteger(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function optionalNonnegativeInteger(value: unknown): number {
  return value === undefined ? 0 : nonnegativeInteger(value, "inclusion message count");
}
