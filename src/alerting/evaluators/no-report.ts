import { prepareTenantScoped } from "../../data/tenant";
import type { AlertRuleEvaluationContext, AlertRuleEvaluatorV1 } from "../evaluation";

export const DEFAULT_EXPECTED_REPORT_INTERVAL_SECONDS = 86_400;
export const MIN_EXPECTED_REPORT_INTERVAL_SECONDS = 1;
export const MAX_EXPECTED_REPORT_INTERVAL_SECONDS = 31_536_000;

export interface NoReportObservation {
  readonly expectationStartedAt: string;
  readonly lastQualifyingReceivedAt: string | null;
}

export interface NoReportProvider {
  load(context: AlertRuleEvaluationContext): Promise<NoReportObservation | null>;
}

interface NoReportRow {
  readonly is_active: 0 | 1;
  readonly intentionally_non_sending: 0 | 1 | null;
  readonly report_expectation_started_at: string | null;
  readonly matching_active_addresses: number;
  readonly all_active_addresses: number;
  readonly last_qualifying_received_at: string | null;
}

export function createD1NoReportProvider(database: D1Database): NoReportProvider {
  return {
    async load(context) {
      if (context.policyDomain === null) {
        throw new Error("no-report evaluation must be domain-scoped");
      }
      const row = (await prepareTenantScoped(database, context.tenantId, NO_REPORT_QUERY, [
        context.policyDomain,
      ]).first()) as NoReportRow | null;
      if (row === null || row.is_active !== 1 || row.intentionally_non_sending === 1) {
        return null;
      }
      if (row.matching_active_addresses !== 1 || row.all_active_addresses !== 1) {
        throw new Error("no-report domain has no single matching active ingest address");
      }
      const expectationStartedAt = requiredTimestamp(
        row.report_expectation_started_at,
        "no-report expectation epoch",
      );
      const lastQualifyingReceivedAt =
        row.last_qualifying_received_at === null
          ? null
          : requiredTimestamp(row.last_qualifying_received_at, "no-report receipt");
      return { expectationStartedAt, lastQualifyingReceivedAt };
    },
  };
}

export function createNoReportEvaluator(provider: NoReportProvider): AlertRuleEvaluatorV1 {
  return {
    ruleType: "no-report",
    async evaluate(context) {
      if (context.policyDomain === null) {
        throw new Error("no-report evaluation must be domain-scoped");
      }
      if (context.rule.subjectDomain !== context.policyDomain) {
        throw new Error("no-report rule subject does not match its evaluation domain");
      }
      const intervalSeconds = expectedIntervalSeconds(context);
      const observation = await provider.load(context);
      if (observation === null) return null;
      const expectationStartedAt = Date.parse(observation.expectationStartedAt);
      const lastQualifyingReceivedAt =
        observation.lastQualifyingReceivedAt === null
          ? null
          : Date.parse(observation.lastQualifyingReceivedAt);
      if (
        !Number.isFinite(expectationStartedAt) ||
        (lastQualifyingReceivedAt !== null && !Number.isFinite(lastQualifyingReceivedAt))
      ) {
        throw new Error("no-report observation timestamp is invalid");
      }
      const anchor = Math.max(
        expectationStartedAt,
        lastQualifyingReceivedAt ?? expectationStartedAt,
      );
      if (context.now.getTime() < anchor + intervalSeconds * 1_000) return null;
      return {
        value: 1,
        eventType: "no-report",
        severity: context.rule.severity,
        detail: JSON.stringify({
          expectedReportIntervalSeconds: intervalSeconds,
          expectationStartedAt: observation.expectationStartedAt,
          lastQualifyingReceivedAt: observation.lastQualifyingReceivedAt,
        }),
      };
    },
  };
}

const NO_REPORT_QUERY = `
  SELECT
    domain.is_active,
    domain.intentionally_non_sending,
    domain.report_expectation_started_at,
    (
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
    ) AS matching_active_addresses,
    (
      SELECT COUNT(*)
      FROM ingest_address AS address
      WHERE address.tenant_id = domain.tenant_id
        AND address.policy_domain = domain.domain
        AND address.state = 'active'
    ) AS all_active_addresses,
    (
      SELECT MAX(report.received_at)
      FROM report
      WHERE report.tenant_id = domain.tenant_id
        AND report.policy_domain = domain.domain
        AND report.report_type = 'dmarc-aggregate'
        AND report.authenticity_effective_disposition = 'include'
        AND report.authenticity_provenance_source <> 'operator-upload'
        AND report.received_at >= domain.report_expectation_started_at
    ) AS last_qualifying_received_at
  FROM monitored_domain AS domain
  WHERE domain.tenant_id = ?1 AND domain.domain = ?2
`;

function expectedIntervalSeconds(context: AlertRuleEvaluationContext): number {
  const value = context.config.parameters.expectedReportIntervalSeconds;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < MIN_EXPECTED_REPORT_INTERVAL_SECONDS ||
    value > MAX_EXPECTED_REPORT_INTERVAL_SECONDS
  ) {
    throw new Error("expectedReportIntervalSeconds must be a whole number from 1 through 31536000");
  }
  return value;
}

function requiredTimestamp(value: string | null, field: string): string {
  if (value === null || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} is invalid`);
  }
  return value;
}
