import { prepareTenantScoped } from "../../data/tenant";
import type { AlertRuleEvaluationContext, AlertRuleEvaluatorV1 } from "../evaluation";
import {
  MAX_EXPECTED_REPORT_INTERVAL_SECONDS,
  MIN_EXPECTED_REPORT_INTERVAL_SECONDS,
} from "./no-report";

export const INGEST_PIPELINE_QUIET_RULE_TYPE = "ingest-pipeline-quiet";
export const INGEST_PIPELINE_QUIET_EVENT_TYPE = "ingest-pipeline-quiet";

interface PipelineQuietRow {
  readonly report_expectation_started_at: string;
  readonly last_smtp_received_at: string | null;
  readonly expected_report_interval_seconds: number;
}

export interface PipelineQuietObservation {
  readonly applicableDomainCount: number;
  readonly quietSinceAt: string;
  readonly lastSmtpReceivedAt: string | null;
  readonly deadlineAt: string;
}

export interface PipelineQuietProvider {
  load(tenantId: string): Promise<PipelineQuietObservation | null>;
}

export function createD1PipelineQuietProvider(database: D1Database): PipelineQuietProvider {
  return {
    async load(tenantId) {
      const result = await prepareTenantScoped(database, tenantId, PIPELINE_QUIET_QUERY).all();
      const rows = result.results as unknown as PipelineQuietRow[];
      if (rows.length === 0) return null;

      let earliestDeadline = Number.POSITIVE_INFINITY;
      let earliestDeadlineAnchor = Number.POSITIVE_INFINITY;
      let latestReceipt: string | null = null;
      for (const row of rows) {
        const expectationEpoch = timestamp(row.report_expectation_started_at, "expectation epoch");
        const receiptEpoch =
          row.last_smtp_received_at === null
            ? null
            : timestamp(row.last_smtp_received_at, "SMTP receipt");
        const interval = intervalSeconds(row.expected_report_interval_seconds);
        const anchor = Math.max(expectationEpoch, receiptEpoch ?? expectationEpoch);
        const deadline = anchor + interval * 1_000;
        if (deadline < earliestDeadline) {
          earliestDeadline = deadline;
          earliestDeadlineAnchor = anchor;
        }
        if (
          row.last_smtp_received_at !== null &&
          (latestReceipt === null || row.last_smtp_received_at > latestReceipt)
        ) {
          latestReceipt = row.last_smtp_received_at;
        }
      }

      return {
        applicableDomainCount: rows.length,
        quietSinceAt: new Date(earliestDeadlineAnchor).toISOString(),
        lastSmtpReceivedAt: latestReceipt,
        deadlineAt: new Date(earliestDeadline).toISOString(),
      };
    },
  };
}

export function createPipelineQuietEvaluator(
  provider: PipelineQuietProvider,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: INGEST_PIPELINE_QUIET_RULE_TYPE,
    scopeKind: "tenant",
    async evaluate(context: AlertRuleEvaluationContext) {
      if (context.policyDomain !== null) {
        throw new Error("pipeline quiet evaluation must be tenant-wide");
      }
      const observation = await provider.load(context.tenantId);
      if (observation === null) return null;
      const deadline = timestamp(observation.deadlineAt, "pipeline quiet deadline");
      if (context.now.getTime() < deadline) return null;
      return {
        value: 1,
        eventType: INGEST_PIPELINE_QUIET_EVENT_TYPE,
        severity: context.rule.severity,
        detail: JSON.stringify(observation),
      };
    },
  };
}

const PIPELINE_QUIET_QUERY = `
  SELECT
    domain.report_expectation_started_at,
    (
      SELECT MAX(receipt.received_at)
      FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = domain.tenant_id
        AND receipt.ingest_origin = 'smtp'
        AND receipt.received_at >= domain.report_expectation_started_at
    ) AS last_smtp_received_at,
    json_extract(
      rule.config_json,
      '$.parameters.expectedReportIntervalSeconds'
    ) AS expected_report_interval_seconds
  FROM monitored_domain AS domain
  INNER JOIN alert_rule AS rule
    ON rule.tenant_id = domain.tenant_id
   AND rule.rule_type = 'no-report'
   AND rule.subject_domain = domain.domain
  WHERE domain.tenant_id = ?1
    AND domain.is_active = 1
    AND domain.intentionally_non_sending IS NOT 1
    AND (
      SELECT COUNT(*)
      FROM ingest_address AS address
      WHERE address.tenant_id = domain.tenant_id
        AND address.policy_domain = domain.domain
        AND address.state = 'active'
    ) = 1
    AND (
      SELECT COUNT(*)
      FROM ingest_address AS address
      WHERE address.tenant_id = domain.tenant_id
        AND address.policy_domain = domain.domain
        AND address.state = 'active'
        AND address.ingest_mode = domain.ingest_mode
        AND address.address_kind = CASE domain.ingest_mode
          WHEN 'central' THEN 'central-token'
          ELSE 'per-zone-domain'
        END
        AND address.address_key = CASE domain.ingest_mode
          WHEN 'central' THEN domain.report_token
          ELSE domain.domain
        END
    ) = 1
    AND (
      SELECT COUNT(*)
      FROM alert_rule AS candidate
      WHERE candidate.tenant_id = domain.tenant_id
        AND candidate.rule_type = 'no-report'
        AND candidate.subject_domain = domain.domain
    ) = 1
`;

function timestamp(value: string, label: string): number {
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) throw new Error(`${label} is invalid`);
  return epoch;
}

function intervalSeconds(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_EXPECTED_REPORT_INTERVAL_SECONDS ||
    value > MAX_EXPECTED_REPORT_INTERVAL_SECONDS
  ) {
    throw new Error("pipeline quiet domain interval is invalid");
  }
  return value;
}
