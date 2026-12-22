import { prepareTenantScoped } from "../../data/tenant";
import {
  EFFECTIVE_SOURCE_DECISION,
  sourceDecisionJoins,
} from "../../features/sources/effective-decision";
import type { SourceDecision } from "../../features/sources/model";
import type { ReportInclusionMessageCounts } from "../../shared/types";
import type {
  AlertEvaluationSignal,
  AlertRuleEvaluation,
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from "../evaluation";

const NEW_SENDER_BATCH_LIMIT = 50;

/**
 * Five aggregate-report messages is deliberately conservative: DMARC rows
 * carry message volume, so this ignores the single-message forwarding noise
 * called out by the rule while still surfacing a small synthetic sender.
 * The seeded rule stores this value in `threshold`, where operators can tune it.
 * @public
 */
export const DEFAULT_NEW_SENDER_VOLUME_FLOOR = 5;
export const DEFAULT_NEW_SENDER_COMPARISON_DAYS = 1;

export interface NewSenderProvider {
  load(context: AlertRuleEvaluationContext): Promise<NewSenderObservation | null>;
  loadAll?(context: AlertRuleEvaluationContext): Promise<readonly NewSenderObservation[]>;
}

export interface NewSenderObservation {
  readonly sourceIp: string;
  readonly messageCount: number;
  readonly seenBeforeWindow: boolean;
  readonly decision: SourceDecision;
  readonly mutedUntil: string | null;
  readonly ptr: string | null;
  readonly fcrdnsOk: boolean | null;
  readonly asn: number | null;
  readonly asOrg: string | null;
  readonly providerKey: string | null;
  readonly classification: string | null;
  readonly dkimPassMessages: number;
  readonly spfPassMessages: number;
  readonly reportInclusionMessageCounts?: ReportInclusionMessageCounts;
}

interface NewSenderRow {
  readonly source_ip: string;
  readonly message_count: number;
  readonly ptr: string | null;
  readonly fcrdns_ok: 0 | 1 | null;
  readonly asn: number | null;
  readonly as_org: string | null;
  readonly provider_key: string | null;
  readonly classification: string | null;
  readonly decision: NewSenderObservation["decision"];
  readonly muted_until: string | null;
  readonly dkim_pass_messages: number;
  readonly spf_pass_messages: number;
  readonly authentically_included_messages?: number;
  readonly operator_included_messages?: number;
  readonly unassessed_messages?: number;
}

export function createD1NewSenderProvider(database: D1Database): NewSenderProvider {
  return {
    async load(context) {
      if (context.policyDomain === null) return null;
      const params = newSenderQueryParams(context);
      const row = (await prepareTenantScoped(
        database,
        context.tenantId,
        NEW_SENDER_QUERY,
        params,
      ).first()) as NewSenderRow | null;
      return row === null ? null : observationFromRow(row);
    },
    async loadAll(context) {
      if (context.policyDomain === null) return [];
      const params = newSenderQueryParams(context);
      const result = await prepareTenantScoped(
        database,
        context.tenantId,
        NEW_SENDER_BATCH_QUERY,
        params,
      ).all();
      return (result.results as NewSenderRow[]).map(observationFromRow);
    },
  };
}

function newSenderQueryParams(context: AlertRuleEvaluationContext): unknown[] {
  const days = comparisonDays(context.config);
  const comparisonStart = new Date(context.now.getTime() - days * 86_400_000);
  return [
    context.policyDomain,
    comparisonStart.toISOString(),
    context.now.toISOString(),
    context.config.threshold,
    context.rule.ruleId,
  ];
}

export function createNewSenderEvaluator(provider: NewSenderProvider): AlertRuleEvaluatorV1 {
  return {
    ruleType: "new-sender",
    async evaluate(context) {
      if (context.policyDomain === null) return null;
      const observations =
        provider.loadAll !== undefined
          ? await provider.loadAll(context)
          : await (async () => {
              const single = await provider.load(context);
              return single === null ? [] : [single];
            })();
      const signals: AlertEvaluationSignal[] = [];
      for (const observation of observations) {
        validateObservation(observation);
        if (
          observation.seenBeforeWindow ||
          observation.messageCount < context.config.threshold ||
          observation.decision === "authorized" ||
          isActivelyMuted(observation.mutedUntil, context.now)
        ) {
          continue;
        }
        signals.push({
          value: observation.messageCount,
          eventType: "new-sender",
          eventKey: `${String(context.rule.ruleId)}:${context.policyDomain}:new-sender:${observation.sourceIp}`,
          severity: context.rule.severity,
          detail: JSON.stringify({
            sourceIp: observation.sourceIp,
            messageCount: observation.messageCount,
            enrichment: {
              ptr: observation.ptr,
              fcrdnsOk: observation.fcrdnsOk,
              asn: observation.asn,
              asOrg: observation.asOrg,
              providerKey: observation.providerKey,
              classification: observation.classification,
            },
            authentication: {
              dkimPassMessages: observation.dkimPassMessages,
              spfPassMessages: observation.spfPassMessages,
            },
            reportInclusion: reportInclusionDetail(observation.reportInclusionMessageCounts),
            observationHours: comparisonDays(context.config) * 24,
            previouslyObserved: observation.seenBeforeWindow,
            onboardingUrl: onboardingUrl(observation.sourceIp),
          }),
        });
      }
      const [first, ...rest] = signals;
      if (first === undefined) return null;
      const evaluation: AlertRuleEvaluation =
        rest.length === 0 ? first : { ...first, additionalSignals: rest };
      return evaluation;
    },
  };
}

const NEW_SENDER_QUERY_BASE = `
  WITH candidate AS (
    SELECT
      row.tenant_id,
      report.policy_domain,
      row.source_ip,
      SUM(row.count) AS message_count,
      SUM(CASE WHEN lower(row.dkim_evaluated) = 'pass' THEN row.count ELSE 0 END)
        AS dkim_pass_messages,
      SUM(CASE WHEN lower(row.spf_evaluated) = 'pass' THEN row.count ELSE 0 END)
        AS spf_pass_messages,
      SUM(CASE WHEN report.authenticity_effective_disposition = 'include'
        AND (latest_override.decision IS NULL OR latest_override.decision <> 'include')
        THEN row.count ELSE 0 END) AS authentically_included_messages,
      SUM(CASE WHEN report.authenticity_effective_disposition = 'include'
        AND latest_override.decision = 'include' THEN row.count ELSE 0 END)
        AS operator_included_messages,
      SUM(CASE WHEN report.authenticity_effective_disposition IS NULL THEN row.count ELSE 0 END)
        AS unassessed_messages
    FROM dmarc_row AS row
    JOIN report
      ON report.tenant_id = row.tenant_id
     AND report.id = row.report_id
    LEFT JOIN report_authenticity_override AS latest_override
      ON latest_override.tenant_id = report.tenant_id
     AND latest_override.report_id = report.id
     AND latest_override.commit_order = (
       SELECT MAX(history.commit_order)
       FROM report_authenticity_override AS history
       WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id
     )
    WHERE row.tenant_id = ?1
      AND report.policy_domain = ?2
      AND report.received_at >= ?3
      AND report.received_at < ?4
      AND (report.authenticity_effective_disposition IS NULL
        OR report.authenticity_effective_disposition = 'include')
    GROUP BY row.tenant_id, report.policy_domain, row.source_ip
  )
  SELECT
    candidate.source_ip,
    candidate.message_count,
    source.ptr,
    source.fcrdns_ok,
    source.asn,
    source.as_org,
    source.provider_key,
    source.classification,
    ${EFFECTIVE_SOURCE_DECISION} AS decision,
    decision.muted_until,
    candidate.dkim_pass_messages,
    candidate.spf_pass_messages,
    candidate.authentically_included_messages,
    candidate.operator_included_messages,
    candidate.unassessed_messages
  FROM candidate
  LEFT JOIN source
    ON source.tenant_id = candidate.tenant_id
   AND source.ip = candidate.source_ip
  ${sourceDecisionJoins("candidate.tenant_id", "candidate.source_ip")}
  WHERE candidate.message_count >= ?5
    AND ${EFFECTIVE_SOURCE_DECISION} <> 'authorized'
    AND (decision.muted_until IS NULL OR decision.muted_until <= ?4)
    AND NOT EXISTS (
      SELECT 1
      FROM dmarc_row AS prior_row
      JOIN report AS prior_report
        ON prior_report.tenant_id = prior_row.tenant_id
       AND prior_report.id = prior_row.report_id
      WHERE prior_row.tenant_id = candidate.tenant_id
        AND prior_report.policy_domain = candidate.policy_domain
        AND prior_row.source_ip = candidate.source_ip
        AND prior_report.received_at < ?3
        AND (prior_report.authenticity_effective_disposition IS NULL
          OR prior_report.authenticity_effective_disposition = 'include')
    )
    AND NOT EXISTS (
      SELECT 1
      FROM alert_event AS event
      WHERE event.tenant_id = candidate.tenant_id
        AND event.alert_rule_id = ?6
        AND event.domain = candidate.policy_domain
        AND event.event_key =
          CAST(?6 AS TEXT) || ':' || candidate.policy_domain ||
          ':new-sender:' || candidate.source_ip
    )
  ORDER BY candidate.message_count DESC, candidate.source_ip
`;

const NEW_SENDER_QUERY = `${NEW_SENDER_QUERY_BASE}  LIMIT 1`;
const NEW_SENDER_BATCH_QUERY = `${NEW_SENDER_QUERY_BASE}  LIMIT ${String(NEW_SENDER_BATCH_LIMIT)}`;

function observationFromRow(row: NewSenderRow): NewSenderObservation {
  return {
    sourceIp: row.source_ip,
    messageCount: row.message_count,
    seenBeforeWindow: false,
    decision: row.decision,
    mutedUntil: row.muted_until,
    ptr: row.ptr,
    fcrdnsOk: row.fcrdns_ok === null ? null : row.fcrdns_ok === 1,
    asn: row.asn,
    asOrg: row.as_org,
    providerKey: row.provider_key,
    classification: row.classification,
    dkimPassMessages: row.dkim_pass_messages,
    spfPassMessages: row.spf_pass_messages,
    reportInclusionMessageCounts: {
      authenticallyIncluded: row.authentically_included_messages ?? 0,
      operatorIncluded: row.operator_included_messages ?? 0,
      unassessed: row.unassessed_messages ?? 0,
    },
  };
}

function validateObservation(observation: NewSenderObservation): void {
  if (
    observation.sourceIp.trim() === "" ||
    !validCount(observation.messageCount) ||
    !validCount(observation.dkimPassMessages) ||
    !validCount(observation.spfPassMessages) ||
    observation.dkimPassMessages > observation.messageCount ||
    observation.spfPassMessages > observation.messageCount
  ) {
    throw new Error("new-sender observation is invalid");
  }
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isActivelyMuted(mutedUntil: string | null, now: Date): boolean {
  if (mutedUntil === null) return false;
  const end = Date.parse(mutedUntil);
  if (!Number.isFinite(end)) {
    throw new Error("new-sender mute timestamp is invalid");
  }
  return end > now.getTime();
}

function comparisonDays(config: AlertRuleEvaluationContext["config"]): number {
  const value = config.comparisonWindowDays ?? DEFAULT_NEW_SENDER_COMPARISON_DAYS;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("new-sender comparison window must be a positive integer");
  }
  return value;
}

function onboardingUrl(sourceIp: string): string {
  return `/sources/${encodeURIComponent(sourceIp)}`;
}

function reportInclusionDetail(counts: ReportInclusionMessageCounts | undefined) {
  return {
    authenticallyIncluded: counts?.authenticallyIncluded ?? 0,
    operatorIncluded: counts?.operatorIncluded ?? 0,
    unassessed: counts?.unassessed ?? 0,
    operatorIncludedNotAuthentic:
      "Operator-included reports are review decisions, not authentic receipt verdicts.",
  };
}
