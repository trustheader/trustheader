import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { TLS_RPT_RESULT_TYPE_MEANINGS, TLS_RPT_RESULT_TYPES } from "../../ingest/parse/tlsrpt";
import type { ReportInclusionMessageCounts } from "../../shared/types";
import type {
  AlertEvaluationSignal,
  AlertRuleEvaluation,
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from "../evaluation";
import { detectFailureSpikeOrTlsIssue } from "../rules";
import { addPopulationDisclosure } from "./population-disclosure";

const MAX_QUERY_ROWS = 5_000;
const MAX_RESPONSIBLE_SOURCES = 100;
const MAX_TLS_MX_HOSTS = 100;
const TENANT_BOUNDARY_ERROR = "failure-spike read crossed its tenant boundary";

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
  readonly tlsMxHosts?: readonly string[];
  readonly tlsMxHostsTruncated?: boolean;
  readonly tlsEvaluationFailed?: boolean;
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
      const baselineResult = await boundedQuery(
        database,
        tenantId,
        authenticationRatesSql,
        [domain, baselineStart, comparisonStart],
        MAX_QUERY_ROWS,
      );
      const comparisonResult = await boundedQuery(
        database,
        tenantId,
        authenticationRatesSql,
        [domain, comparisonStart, comparisonEnd],
        MAX_QUERY_ROWS,
      );
      const sourceResult = await boundedQuery(
        database,
        tenantId,
        responsibleSourcesSql,
        [domain, comparisonStart, comparisonEnd],
        MAX_RESPONSIBLE_SOURCES,
      );

      let tlsFailures: FailureSpikeEvaluationInput["tlsFailures"] = [];
      let tlsMxHosts: readonly string[] = [];
      let tlsMxHostsTruncated = false;
      let tlsReportingSenders: number | null = null;
      let tlsEvaluationFailed = false;

      try {
        const tlsResult = await boundedQuery(
          database,
          tenantId,
          tlsFailuresSql,
          [domain, comparisonStart, comparisonEnd, ...TLS_RPT_RESULT_TYPES],
          MAX_QUERY_ROWS,
        );
        tlsFailures = tlsResult.rows.flatMap((value) => {
          const row = tenantRow(value, tenantId);
          const resultType = stringField(row, "result_type");
          if (!Object.hasOwn(TLS_RPT_RESULT_TYPE_MEANINGS, resultType)) return [];
          return [
            {
              resultType,
              failedSessions: saturatedIntegerField(row, "failed_sessions"),
              mxHost: null,
            },
          ];
        });

        const hasCertificateExpired = tlsFailures.some(
          (failure) => failure.resultType === "certificate-expired" && failure.failedSessions > 0,
        );
        const mxHostResultTypes = hasCertificateExpired
          ? ["certificate-expired"]
          : TLS_RPT_RESULT_TYPES;

        try {
          const mxHostResult = await boundedQuery(
            database,
            tenantId,
            tlsMxHostsSql(mxHostResultTypes.length),
            [domain, comparisonStart, comparisonEnd, ...mxHostResultTypes],
            MAX_TLS_MX_HOSTS,
          );
          tlsMxHostsTruncated = mxHostResult.truncated;
          tlsMxHosts = [
            ...new Set(
              mxHostResult.rows.map((value) =>
                stringField(tenantRow(value, tenantId), "receiving_mx_hostname"),
              ),
            ),
          ];
        } catch (error: unknown) {
          rethrowIfTenantBoundaryError(error);
          tlsMxHosts = [];
          tlsEvaluationFailed = true;
        }

        try {
          const tlsSenderResult = await boundedQuery(
            database,
            tenantId,
            tlsReportingSendersSql,
            [domain, comparisonStart, comparisonEnd],
            MAX_QUERY_ROWS,
          );
          tlsReportingSenders =
            tlsSenderResult.rows.length === 0
              ? null
              : nullablePositiveInteger(
                  saturatedIntegerField(
                    tenantRow(tlsSenderResult.rows[0], tenantId),
                    "reporting_senders",
                  ),
                );
        } catch (error: unknown) {
          rethrowIfTenantBoundaryError(error);
          tlsReportingSenders = null;
        }
      } catch (error: unknown) {
        rethrowIfTenantBoundaryError(error);
        tlsFailures = [];
        tlsMxHosts = [];
        tlsMxHostsTruncated = false;
        tlsReportingSenders = null;
        tlsEvaluationFailed = true;
      }

      const rawBaseline = baselineResult.rows.map((value) => rawRateRow(value, tenantId));
      const rawComparison = comparisonResult.rows.map((value) => rawRateRow(value, tenantId));
      const totalBaselineEvaluated = rawBaseline.reduce(
        (sum, row) => sum + row.evaluatedMessages,
        0,
      );
      const baselineScale =
        totalBaselineEvaluated > Number.MAX_SAFE_INTEGER
          ? Number.MAX_SAFE_INTEGER / totalBaselineEvaluated
          : 1;
      // Unknown-only days contribute to the population disclosure, not detector warm-up.
      const baseline = rawBaseline
        .filter((row) => row.evaluatedMessages > 0)
        .map((row) => ({
          ...scaleRateTotals(row.failedMessages, row.evaluatedMessages, baselineScale),
          authenticallyIncludedMessages: row.authenticallyIncludedMessages,
          operatorIncludedMessages: row.operatorIncludedMessages,
          unassessedMessages: row.unassessedMessages,
        }));

      const rawComparisonTotals = rawComparison.reduce(
        (total, measurement) => ({
          failedMessages: total.failedMessages + measurement.failedMessages,
          evaluatedMessages: total.evaluatedMessages + measurement.evaluatedMessages,
        }),
        { failedMessages: 0, evaluatedMessages: 0 },
      );
      const comparisonScale =
        rawComparisonTotals.evaluatedMessages > Number.MAX_SAFE_INTEGER
          ? Number.MAX_SAFE_INTEGER / rawComparisonTotals.evaluatedMessages
          : 1;
      const comparison = scaleRateTotals(
        rawComparisonTotals.failedMessages,
        rawComparisonTotals.evaluatedMessages,
        comparisonScale,
      );

      const reportInclusionMessageCounts = [...rawBaseline, ...rawComparison].reduce<{
        authenticallyIncluded: number;
        operatorIncluded: number;
        unassessed: number;
      }>(
        (counts, row) => ({
          authenticallyIncluded: saturatingAdd(
            counts.authenticallyIncluded,
            row.authenticallyIncludedMessages,
          ),
          operatorIncluded: saturatingAdd(counts.operatorIncluded, row.operatorIncludedMessages),
          unassessed: saturatingAdd(counts.unassessed, row.unassessedMessages),
        }),
        { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 },
      );

      return {
        baseline,
        comparison: rawComparison.length === 0 ? null : comparison,
        responsibleSources: sourceResult.rows.map((value) =>
          stringField(tenantRow(value, tenantId), "source_ip"),
        ),
        tlsFailures,
        ...(tlsReportingSenders === null ? {} : { tlsReportingSenders }),
        ...(tlsMxHosts.length === 0 ? {} : { tlsMxHosts }),
        ...(tlsMxHostsTruncated ? { tlsMxHostsTruncated: true } : {}),
        ...(tlsEvaluationFailed ? { tlsEvaluationFailed: true } : {}),
        reportInclusionMessageCounts,
      };
    },
  };
}

const alignmentFailureSql = `(lower(row.dkim_evaluated) = 'fail' AND lower(row.spf_evaluated) = 'fail')`;

const authenticationRatesSql = `
  SELECT
    report.tenant_id,
    date(report.period_end, 'unixepoch') AS bucket_day,
    TOTAL(CASE WHEN ${alignmentFailureSql} THEN row.count ELSE 0 END) AS failed_messages,
    TOTAL(CASE
      WHEN lower(row.dkim_evaluated) = 'pass' OR lower(row.spf_evaluated) = 'pass'
        OR ${alignmentFailureSql}
      THEN row.count ELSE 0 END) AS evaluated_messages
    , TOTAL(CASE WHEN report.authenticity_effective_disposition = 'include'
         AND (latest_override.decision IS NULL OR latest_override.decision <> 'include')
         THEN row.count ELSE 0 END) AS authentically_included_messages
    , TOTAL(CASE WHEN report.authenticity_effective_disposition = 'include'
         AND latest_override.decision = 'include' THEN row.count ELSE 0 END)
         AS operator_included_messages
    , TOTAL(CASE WHEN report.authenticity_effective_disposition IS NULL THEN row.count ELSE 0 END)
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
  SELECT report.tenant_id, row.source_ip, TOTAL(row.count) AS failed_messages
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
    AND ${alignmentFailureSql}
  GROUP BY report.tenant_id, row.source_ip
  ORDER BY failed_messages DESC, row.source_ip ASC
  LIMIT 100
`;

const tlsFailuresSql = `
  SELECT
    report.tenant_id,
    failure.result_type,
    TOTAL(failure.failed_session_count) AS failed_sessions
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
    AND failure.result_type IN (${placeholders(TLS_RPT_RESULT_TYPES.length)})
  GROUP BY
    report.tenant_id, failure.result_type
  ORDER BY failed_sessions DESC, failure.result_type ASC
  LIMIT 5001
`;

function tlsMxHostsSql(resultTypeCount: number): string {
  return `
    SELECT
      report.tenant_id,
      failure.receiving_mx_hostname,
      TOTAL(failure.failed_session_count) AS failed_sessions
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
      AND NULLIF(trim(failure.receiving_mx_hostname), '') IS NOT NULL
      AND failure.result_type IN (${placeholders(resultTypeCount)})
    GROUP BY
      report.tenant_id, failure.receiving_mx_hostname
    ORDER BY failed_sessions DESC, failure.receiving_mx_hostname ASC
    LIMIT ${String(MAX_TLS_MX_HOSTS + 1)}
  `;
}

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

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

async function boundedQuery(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: readonly unknown[],
  limit: number,
): Promise<{ readonly rows: readonly unknown[]; readonly truncated: boolean }> {
  const result = await prepareTenantScoped(database, tenantId, sql, [...values]).all();
  if (result.results.length > limit) {
    return {
      rows: result.results.slice(0, limit),
      truncated: true,
    };
  }
  return {
    rows: result.results,
    truncated: false,
  };
}

function rawRateRow(value: unknown, tenantId: string) {
  const row = tenantRow(value, tenantId);
  return {
    failedMessages: nonNegativeFiniteField(row, "failed_messages"),
    evaluatedMessages: nonNegativeFiniteField(row, "evaluated_messages"),
    authenticallyIncludedMessages: optionalIntegerField(row, "authentically_included_messages"),
    operatorIncludedMessages: optionalIntegerField(row, "operator_included_messages"),
    unassessedMessages: optionalIntegerField(row, "unassessed_messages"),
  };
}

function scaleRateTotals(
  failed: number,
  evaluated: number,
  scale: number,
): { readonly failedMessages: number; readonly evaluatedMessages: number } {
  if (scale >= 1) {
    return {
      failedMessages: failed,
      evaluatedMessages: evaluated,
    };
  }
  const scaledEvaluated = Math.min(Number.MAX_SAFE_INTEGER, Math.round(evaluated * scale));
  const scaledFailed =
    failed <= evaluated
      ? Math.min(scaledEvaluated, Math.round(failed * scale))
      : Math.round(failed * scale);
  return {
    failedMessages: scaledFailed,
    evaluatedMessages: scaledEvaluated,
  };
}

function optionalIntegerField(row: Readonly<Record<string, unknown>>, name: string): number {
  return row[name] === undefined ? 0 : saturatedIntegerField(row, name);
}

function nonNegativeFiniteField(row: Readonly<Record<string, unknown>>, name: string): number {
  const value = row[name];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`failure-spike ${name} is invalid`);
  }
  if (value <= Number.MAX_SAFE_INTEGER && !Number.isSafeInteger(value)) {
    throw new Error(`failure-spike ${name} is invalid`);
  }
  return value;
}

function tenantRow(value: unknown, tenantId: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("failure-spike row is invalid");
  }
  const row = value as Readonly<Record<string, unknown>>;
  if (row.tenant_id !== tenantId) {
    throw new Error(TENANT_BOUNDARY_ERROR);
  }
  return row;
}

function rethrowIfTenantBoundaryError(error: unknown): void {
  if (error instanceof Error && error.message === TENANT_BOUNDARY_ERROR) {
    throw error;
  }
}

function saturatedIntegerField(row: Readonly<Record<string, unknown>>, name: string): number {
  const value = row[name];
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    throw new Error(`failure-spike ${name} is invalid`);
  }
  if (value >= Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(`failure-spike ${name} is invalid`);
  }
  return value;
}

function saturatingAdd(left: number, right: number): number {
  const sum = left + right;
  return !Number.isFinite(sum) || sum >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function saturateNonNegativeInteger(value: number): number {
  return !Number.isFinite(value) || value >= Number.MAX_SAFE_INTEGER
    ? Number.MAX_SAFE_INTEGER
    : value;
}

function nullablePositiveInteger(value: number): number | null {
  return value === 0 ? null : value;
}

function stringField(row: Readonly<Record<string, unknown>>, name: string): string {
  return requiredValue(row[name], name);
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
      const detectorInput = {
        ...input,
        minimumBaselineDays: numericParameter(context, "minimumBaselineDays", 7),
        minimumSpikePercentagePoints: numericParameter(context, "minimumSpikePercentagePoints", 5),
        minimumComparedMessages: numericParameter(context, "minimumComparedMessages", 100),
      };
      let tlsEvaluationUnavailable = input.tlsEvaluationFailed === true;
      let signal: AlertRuleEvaluation | null;
      try {
        signal = await detectFailureSpikeOrTlsIssue(detectorInput);
      } catch (error: unknown) {
        if (input.tlsFailures.length === 0) throw error;
        // Isolate unexpected TLS evaluation errors so DMARC failure-spike evaluation still runs.
        tlsEvaluationUnavailable = true;
        signal = await detectFailureSpikeOrTlsIssue({
          ...detectorInput,
          tlsFailures: [],
        });
      }
      const decorated = decorateSignals(signal, {
        tlsMxHosts: input.tlsMxHosts,
        tlsMxHostsTruncated: input.tlsMxHostsTruncated === true,
        tlsEvaluationUnavailable,
      });
      return addPopulationDisclosure(decorated, input.reportInclusionMessageCounts);
    },
  };
}

function decorateSignals(
  signal: AlertRuleEvaluation | null,
  options: {
    readonly tlsMxHosts: readonly string[] | undefined;
    readonly tlsMxHostsTruncated: boolean;
    readonly tlsEvaluationUnavailable: boolean;
  },
): AlertRuleEvaluation | null {
  if (signal === null) return null;
  const decorate = (event: AlertEvaluationSignal): AlertEvaluationSignal => {
    const detail =
      event.detail === null ? {} : (JSON.parse(event.detail) as Record<string, unknown>);
    if (
      event.eventType === "tls-delivery-failure" ||
      event.eventType === "tls-certificate-expired"
    ) {
      const existingHosts = Array.isArray(detail.mxHosts)
        ? detail.mxHosts.filter((host): host is string => typeof host === "string")
        : [];
      const mergedHosts = [...new Set([...existingHosts, ...(options.tlsMxHosts ?? [])])];
      const truncated = options.tlsMxHostsTruncated || mergedHosts.length > MAX_TLS_MX_HOSTS;
      const boundedHosts = mergedHosts.slice(0, MAX_TLS_MX_HOSTS);
      const failedSessions =
        typeof detail.failedSessions === "number"
          ? saturateNonNegativeInteger(detail.failedSessions)
          : detail.failedSessions;
      return {
        ...event,
        value: saturateNonNegativeInteger(event.value),
        detail: JSON.stringify({
          ...detail,
          mxHosts: boundedHosts,
          ...(truncated ? { mxHostsTruncated: true } : {}),
          ...(options.tlsEvaluationUnavailable ? { tlsEvaluationUnavailable: true } : {}),
          failedSessions,
        }),
      };
    }
    if (!options.tlsEvaluationUnavailable) return event;
    return {
      ...event,
      detail: JSON.stringify({
        ...detail,
        tlsEvaluationUnavailable: true,
      }),
    };
  };
  return {
    ...decorate(signal),
    ...(signal.additionalSignal === undefined
      ? {}
      : { additionalSignal: decorate(signal.additionalSignal) }),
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
