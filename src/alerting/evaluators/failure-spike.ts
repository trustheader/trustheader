import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { TLS_RPT_RESULT_TYPE_MEANINGS } from "../../ingest/parse/tlsrpt";
import type { ReportInclusionMessageCounts } from "../../shared/types";
import type {
  AlertEvaluationSignal,
  AlertRuleEvaluation,
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from "../evaluation";
import { detectFailureSpikeOrTlsIssue } from "../rules";

export interface FailureSpikeEvaluationInput {
  readonly baseline: readonly {
    readonly failedMessages: number;
    readonly evaluatedMessages: number;
  }[];
  readonly comparison: {
    readonly failedMessages: number;
    readonly evaluatedMessages: number;
  } | null;
  readonly tlsFailures: readonly {
    readonly resultType: string;
    readonly failedSessions: number;
    readonly mxHost: string | null;
  }[];
  readonly responsibleSources: readonly string[];
  readonly tlsReportingSenders?: number | null;
  readonly reportInclusionMessageCounts?: ReportInclusionMessageCounts;
}

export interface FailureSpikeProvider {
  load(
    tenantId: string,
    policyDomain: string,
    window: {
      readonly baselineStart: Date;
      readonly comparisonStart: Date;
      readonly comparisonEnd: Date;
    },
  ): Promise<FailureSpikeEvaluationInput>;
}

export function createD1FailureSpikeProvider(database: TenantDatabase): FailureSpikeProvider {
  return {
    async load(tenantId, policyDomain, window) {
      const domain = requiredValue(policyDomain, "policy domain");
      const baselineStart = epochSeconds(window.baselineStart);
      const comparisonStart = epochSeconds(window.comparisonStart);
      const comparisonEnd = epochSeconds(window.comparisonEnd);
      if (baselineStart >= comparisonStart || comparisonStart >= comparisonEnd) {
        throw new Error("failure-spike window is invalid");
      }

      // Keep D1 operations sequential: platform I/O shares a six-connection cap.
      const baselineRows = await query(database, tenantId, authenticationRatesSql, [
        domain,
        baselineStart,
        comparisonStart,
      ]);
      const comparisonRows = await query(database, tenantId, authenticationRatesSql, [
        domain,
        comparisonStart,
        comparisonEnd,
      ]);
      const sourceRows = await query(database, tenantId, responsibleSourcesSql, [
        domain,
        comparisonStart,
        comparisonEnd,
      ]);
      const tlsRows = await query(database, tenantId, tlsFailuresSql, [
        domain,
        comparisonStart,
        comparisonEnd,
      ]);
      const tlsSenderRows = await query(database, tenantId, tlsReportingSendersSql, [
        domain,
        comparisonStart,
        comparisonEnd,
      ]);

      const baseline = baselineRows.map((value) => rateRow(value, tenantId));
      const comparisonMeasurements = comparisonRows.map((value) => rateRow(value, tenantId));
      const comparison = comparisonMeasurements.reduce(
        (total, measurement) => ({
          failedMessages: total.failedMessages + measurement.failedMessages,
          evaluatedMessages: total.evaluatedMessages + measurement.evaluatedMessages,
        }),
        { failedMessages: 0, evaluatedMessages: 0 },
      );
      const reportInclusionMessageCounts = [...baselineRows, ...comparisonRows].reduce<{
        authenticallyIncluded: number;
        operatorIncluded: number;
        unassessed: number;
      }>(
        (counts, value) => {
          const row = rateRow(value, tenantId);
          counts.authenticallyIncluded += row.authenticallyIncludedMessages;
          counts.operatorIncluded += row.operatorIncludedMessages;
          counts.unassessed += row.unassessedMessages;
          return counts;
        },
        { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 },
      );
      const tlsReportingSenders =
        tlsSenderRows.length === 0
          ? null
          : nullablePositiveInteger(
              integerField(tenantRow(tlsSenderRows[0], tenantId), "reporting_senders"),
            );
      return {
        baseline,
        comparison: comparisonMeasurements.length === 0 ? null : comparison,
        responsibleSources: sourceRows.map((value) =>
          stringField(tenantRow(value, tenantId), "source_ip"),
        ),
        tlsFailures: tlsRows.flatMap((value) => {
          const row = tenantRow(value, tenantId);
          const resultType = stringField(row, "result_type");
          if (!Object.hasOwn(TLS_RPT_RESULT_TYPE_MEANINGS, resultType)) return [];
          return [
            {
              resultType,
              failedSessions: integerField(row, "failed_sessions"),
              mxHost: nullableStringField(row, "receiving_mx_hostname"),
            },
          ];
        }),
        ...(tlsReportingSenders === null ? {} : { tlsReportingSenders }),
        reportInclusionMessageCounts,
      };
    },
  };
}

const authenticationRatesSql = `
  SELECT
    report.tenant_id,
    date(report.period_end, 'unixepoch') AS bucket_day,
    SUM(CASE
      WHEN lower(row.dkim_evaluated) <> 'pass'
       AND lower(row.spf_evaluated) <> 'pass'
      THEN row.count ELSE 0 END) AS failed_messages,
    SUM(row.count) AS evaluated_messages
    , SUM(CASE WHEN report.authenticity_effective_disposition = 'include'
         AND (latest_override.decision IS NULL OR latest_override.decision <> 'include')
         THEN row.count ELSE 0 END) AS authentically_included_messages
    , SUM(CASE WHEN report.authenticity_effective_disposition = 'include'
         AND latest_override.decision = 'include' THEN row.count ELSE 0 END)
         AS operator_included_messages
    , SUM(CASE WHEN report.authenticity_effective_disposition IS NULL THEN row.count ELSE 0 END)
         AS unassessed_messages
  FROM report
  INNER JOIN dmarc_row AS row
    ON row.tenant_id = report.tenant_id AND row.report_id = report.id
  LEFT JOIN report_authenticity_override AS latest_override
    ON latest_override.tenant_id = report.tenant_id
   AND latest_override.report_id = report.id
   AND latest_override.commit_order = (
     SELECT MAX(history.commit_order) FROM report_authenticity_override AS history
     WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id
   )
  WHERE report.tenant_id = ?
    AND report.policy_domain = ?
    AND report.report_type = 'dmarc-aggregate'
    AND report.period_end >= ?
    AND report.period_end < ?
    AND (report.authenticity_effective_disposition IS NULL
      OR report.authenticity_effective_disposition = 'include')
  GROUP BY report.tenant_id, bucket_day
  ORDER BY bucket_day ASC
  LIMIT 5001
`;

const responsibleSourcesSql = `
  SELECT report.tenant_id, row.source_ip, SUM(row.count) AS failed_messages
  FROM report
  INNER JOIN dmarc_row AS row
    ON row.tenant_id = report.tenant_id AND row.report_id = report.id
  WHERE report.tenant_id = ?
    AND report.policy_domain = ?
    AND report.report_type = 'dmarc-aggregate'
    AND report.period_end >= ?
    AND report.period_end < ?
    AND (report.authenticity_effective_disposition IS NULL
      OR report.authenticity_effective_disposition = 'include')
    AND lower(row.dkim_evaluated) <> 'pass'
    AND lower(row.spf_evaluated) <> 'pass'
  GROUP BY report.tenant_id, row.source_ip
  ORDER BY failed_messages DESC, row.source_ip ASC
  LIMIT 100
`;

const tlsFailuresSql = `
  SELECT
    report.tenant_id,
    failure.result_type,
    failure.receiving_mx_hostname,
    SUM(failure.failed_session_count) AS failed_sessions
  FROM report
  INNER JOIN tlsrpt_policy AS policy
    ON policy.tenant_id = report.tenant_id AND policy.report_id = report.id
  INNER JOIN tlsrpt_failure AS failure
    ON failure.tenant_id = policy.tenant_id
   AND failure.tlsrpt_policy_id = policy.id
  WHERE report.tenant_id = ?
    AND policy.policy_domain = ?
    AND report.report_type = 'tlsrpt'
    AND report.period_end >= ?
    AND report.period_end < ?
  GROUP BY
    report.tenant_id, failure.result_type, failure.receiving_mx_hostname
  ORDER BY failed_sessions DESC, failure.result_type ASC
  LIMIT 5001
`;

const tlsReportingSendersSql = `
  SELECT
    report.tenant_id,
    COUNT(DISTINCT NULLIF(lower(trim(report.reporter_email)), ''))
      AS reporting_senders
  FROM report
  INNER JOIN tlsrpt_policy AS policy
    ON policy.tenant_id = report.tenant_id AND policy.report_id = report.id
  INNER JOIN tlsrpt_failure AS failure
    ON failure.tenant_id = policy.tenant_id
   AND failure.tlsrpt_policy_id = policy.id
  WHERE report.tenant_id = ?
    AND policy.policy_domain = ?
    AND report.report_type = 'tlsrpt'
    AND report.period_end >= ?
    AND report.period_end < ?
    AND failure.failed_session_count > 0
  GROUP BY report.tenant_id
`;

async function query(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: readonly unknown[],
): Promise<readonly unknown[]> {
  const result = await prepareTenantScoped(database, tenantId, sql, [...values]).all();
  if (result.results.length > 5_000) {
    throw new Error("failure-spike query row limit exceeded");
  }
  return result.results;
}

function rateRow(value: unknown, tenantId: string) {
  const row = tenantRow(value, tenantId);
  return {
    failedMessages: integerField(row, "failed_messages"),
    evaluatedMessages: integerField(row, "evaluated_messages"),
    authenticallyIncludedMessages: optionalIntegerField(row, "authentically_included_messages"),
    operatorIncludedMessages: optionalIntegerField(row, "operator_included_messages"),
    unassessedMessages: optionalIntegerField(row, "unassessed_messages"),
  };
}

function optionalIntegerField(row: Readonly<Record<string, unknown>>, name: string): number {
  return row[name] === undefined ? 0 : integerField(row, name);
}

function tenantRow(value: unknown, tenantId: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("failure-spike row is invalid");
  }
  const row = value as Readonly<Record<string, unknown>>;
  if (row.tenant_id !== tenantId) {
    throw new Error("failure-spike read crossed its tenant boundary");
  }
  return row;
}

function integerField(row: Readonly<Record<string, unknown>>, name: string): number {
  const value = row[name];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`failure-spike ${name} is invalid`);
  }
  return value as number;
}

function nullablePositiveInteger(value: number): number | null {
  return value === 0 ? null : value;
}

function stringField(row: Readonly<Record<string, unknown>>, name: string): string {
  return requiredValue(row[name], name);
}

function nullableStringField(row: Readonly<Record<string, unknown>>, name: string): string | null {
  const value = row[name];
  if (value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  return requiredValue(value, name);
}

function requiredValue(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`failure-spike ${name} is required`);
  }
  return value.trim();
}

function epochSeconds(value: Date): number {
  const timestamp = value.getTime();
  if (!Number.isFinite(timestamp)) throw new Error("failure-spike date is invalid");
  return Math.floor(timestamp / 1_000);
}

export function createFailureSpikeEvaluator(provider: FailureSpikeProvider): AlertRuleEvaluatorV1 {
  return {
    ruleType: "failure-spike-delivery-health",
    async evaluate(context: AlertRuleEvaluationContext) {
      if (context.policyDomain === null) return null;
      const baselineDays = windowDays(context.config.baselineWindowDays, 14, "baselineWindowDays");
      const comparisonDays = windowDays(
        context.config.comparisonWindowDays,
        1,
        "comparisonWindowDays",
      );
      const comparisonStart = daysBefore(context.now, comparisonDays);
      const input = await provider.load(context.tenantId, context.policyDomain, {
        baselineStart: daysBefore(comparisonStart, baselineDays),
        comparisonStart,
        comparisonEnd: context.now,
      });
      const signal = await detectFailureSpikeOrTlsIssue({
        ...input,
        minimumBaselineDays: numericParameter(context, "minimumBaselineDays", 7),
        minimumSpikePercentagePoints: numericParameter(context, "minimumSpikePercentagePoints", 5),
        minimumComparedMessages: numericParameter(context, "minimumComparedMessages", 100),
      });
      return addPopulationDisclosure(signal, input.reportInclusionMessageCounts);
    },
  };
}

function addPopulationDisclosure(
  signal: AlertRuleEvaluation | null,
  counts: ReportInclusionMessageCounts | undefined,
): AlertRuleEvaluation | null {
  if (signal === null) return null;
  return {
    ...withPopulationDisclosure(signal, counts),
    ...(signal.additionalSignal === undefined
      ? {}
      : { additionalSignal: withPopulationDisclosure(signal.additionalSignal, counts) }),
  };
}

function withPopulationDisclosure(
  signal: AlertEvaluationSignal,
  counts: ReportInclusionMessageCounts | undefined,
): AlertEvaluationSignal {
  return {
    ...signal,
    detail: JSON.stringify({
      ...(signal.detail === null ? {} : JSON.parse(signal.detail)),
      reportInclusion: {
        authenticallyIncluded: counts?.authenticallyIncluded ?? 0,
        operatorIncluded: counts?.operatorIncluded ?? 0,
        unassessed: counts?.unassessed ?? 0,
        operatorIncludedNotAuthentic:
          "Operator-included reports are review decisions, not authentic receipt verdicts.",
      },
    }),
  };
}

function windowDays(configured: number | null, fallback: number, name: string): number {
  const value = configured ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function numericParameter(
  context: AlertRuleEvaluationContext,
  name: string,
  fallback: number,
): number {
  const value = context.config.parameters[name] ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return value;
}

function daysBefore(at: Date, days: number): Date {
  return new Date(at.getTime() - days * 86_400_000);
}
