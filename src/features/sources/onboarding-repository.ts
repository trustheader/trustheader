import { addMessages, messageTotalSql } from "../../data/message-counts";
import {
  classificationOverrideFromTags,
  isSourceClassification,
  parseSourceDecisionTags,
  replaceClassificationOverrideTag,
} from "../../enrichment/classification-tags";
import {
  EFFECTIVE_SOURCE_DECIDED_AT,
  EFFECTIVE_SOURCE_DECISION,
  sourceDecisionFromStored,
  sourceDecisionJoins,
} from "./effective-decision";
import type { SourceClassification, SourceDecision, SourceDecisionMutationResult } from "./model";
import type {
  DurableSenderOnboardingEntry,
  SenderAuthenticationStatus,
  SenderInventoryInput,
  SenderInventorySource,
  SenderOnboardingDomainEvidence,
  SenderOnboardingResolution,
  SenderResolution,
} from "./onboarding";
import { applySourceDecision, loadSourceDecision, type SourceDatabase } from "./repository";

const NEEDS_INVESTIGATION_TAG = "sender-onboarding:needs-investigation";

interface OnboardingEvidenceRow {
  readonly tenant_id: string;
  readonly ip: string;
  readonly ptr: string | null;
  readonly fcrdns_ok: 0 | 1 | null;
  readonly asn: number | null;
  readonly as_org: string | null;
  readonly provider_key: string | null;
  readonly automatic_classification: string | null;
  readonly source_first_seen: string;
  readonly source_last_seen: string;
  /** The decision in force, which can come from the named source. */
  readonly decision: string | null;
  /** The decision stored for the address itself, in the words of that table. */
  readonly address_decision: string | null;
  readonly address_decided_at: string | null;
  readonly tags: string | null;
  readonly forwarding_verdict: string | null;
  readonly decided_at: string | null;
  readonly policy_domain: string | null;
  readonly period_start: number | null;
  readonly period_end: number | null;
  readonly periods_observed: number;
  readonly message_count: number;
  readonly dkim_pass_count: number;
  readonly dkim_fail_count: number;
  readonly spf_pass_count: number;
  readonly spf_fail_count: number;
  readonly auth_pass_count: number;
  readonly auth_fail_count: number;
}

interface InventoryEvidenceRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly automatic_classification: string | null;
  readonly decision: string | null;
  readonly tags: string | null;
  readonly period_start: number;
  readonly period_end: number;
  readonly periods_observed: number;
  readonly message_count: number;
  readonly auth_pass_count: number;
  readonly auth_fail_count: number;
}

interface MonitoredDomainRow {
  readonly tenant_id: string;
  readonly added_at: string;
}

export interface SenderOnboardingResolutionWrite {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly resolution: SenderOnboardingResolution;
  readonly decidedAt: string;
  readonly decidedBy: string;
}

/**
 * Projects every durable source for one tenant. Resolved rows remain visible,
 * so the detected-to-resolved lifecycle can be audited rather than inferred
 * from disappearance from a work list.
 */
export async function loadSenderOnboardingQueue(
  database: SourceDatabase,
  tenantIdInput: string,
  nowInput: string = new Date().toISOString(),
): Promise<readonly DurableSenderOnboardingEntry[]> {
  const tenantId = requiredText(tenantIdInput, "tenant");
  const now = canonicalTimestamp(nowInput, "queue read time");
  const rows = await database.all<OnboardingEvidenceRow>({
    sql: `
      SELECT
        source.tenant_id, source.ip, source.ptr, source.fcrdns_ok,
        source.asn, source.as_org, source.provider_key,
        source.classification AS automatic_classification,
        source.first_seen AS source_first_seen,
        source.last_seen AS source_last_seen,
        ${EFFECTIVE_SOURCE_DECISION} AS decision,
        decision.decision AS address_decision,
        decision.decided_at AS address_decided_at,
        decision.tags, decision.forwarding_verdict,
        ${EFFECTIVE_SOURCE_DECIDED_AT} AS decided_at, report.policy_domain,
        MIN(report.period_start) AS period_start,
        MAX(report.period_end) AS period_end,
        COUNT(DISTINCT
          CAST(report.period_start AS TEXT) || ':' ||
          CAST(report.period_end AS TEXT)
        ) AS periods_observed,
        ${messageTotalSql("row.count")} AS message_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'pass' THEN row.count ELSE 0
        END`)} AS dkim_pass_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'fail' THEN row.count ELSE 0
        END`)} AS dkim_fail_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.spf_evaluated) = 'pass' THEN row.count ELSE 0
        END`)} AS spf_pass_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.spf_evaluated) = 'fail' THEN row.count ELSE 0
        END`)} AS spf_fail_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'pass'
            OR LOWER(row.spf_evaluated) = 'pass'
          THEN row.count ELSE 0
        END`)} AS auth_pass_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'fail'
            AND LOWER(row.spf_evaluated) = 'fail'
          THEN row.count ELSE 0
        END`)} AS auth_fail_count
      FROM source
      ${sourceDecisionJoins("source.tenant_id", "source.ip")}
      LEFT JOIN dmarc_row AS row
        ON row.tenant_id = source.tenant_id
       AND row.source_ip = source.ip
      LEFT JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE source.tenant_id = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
      GROUP BY
        source.tenant_id, source.ip, source.ptr, source.fcrdns_ok,
        source.asn, source.as_org, source.provider_key, source.classification,
        source.first_seen, source.last_seen, decision.decision,
        decision.tags, decision.forwarding_verdict, decision.decided_at,
        named_decision.decision, named_decision.decided_at, report.policy_domain
      ORDER BY source.first_seen, source.ip, report.policy_domain
    `,
    params: [tenantId],
  });
  assertRowsTenant(rows, tenantId);
  return projectQueue(rows, now);
}

/**
 * Stores queue state and the B2 classification override in the existing
 * source_decision row and append-only history batch. No migration is needed.
 */
export async function applySenderOnboardingResolution(
  database: SourceDatabase,
  write: SenderOnboardingResolutionWrite,
): Promise<SourceDecisionMutationResult | null> {
  const tenantId = requiredText(write.tenantId, "tenant");
  const sourceIp = requiredText(write.sourceIp, "source address");
  const current = await loadSourceDecision(database, tenantId, sourceIp);
  if (current === null) return null;
  const mutation = resolutionMutation(write.resolution, current.tags, current.forwardingVerdict);
  return applySourceDecision(database, {
    tenantId,
    sourceIp,
    decision: mutation.decision,
    tags: mutation.tags,
    forwardingVerdict: mutation.forwardingVerdict,
    decidedAt: write.decidedAt,
    decidedBy: write.decidedBy,
  });
}

/**
 * Loads the unbounded, domain-specific source inventory consumed directly by
 * the rollout projection. This intentionally does not reuse the 100-row UI
 * inventory bound: an omitted low-volume sender makes enforcement unsafe.
 */
export async function loadSenderInventoryForRollout(
  database: SourceDatabase,
  tenantIdInput: string,
  domainInput: string,
): Promise<SenderInventoryInput | null> {
  const tenantId = requiredText(tenantIdInput, "tenant");
  const domain = requiredText(domainInput, "policy domain").toLowerCase();
  const monitored = await database.first<MonitoredDomainRow>({
    sql: `
      SELECT tenant_id, added_at
      FROM monitored_domain
      WHERE tenant_id = ? AND domain = ?
    `,
    params: [tenantId, domain],
  });
  if (monitored === null) return null;
  assertTenant(monitored.tenant_id, tenantId);
  const rows = await database.all<InventoryEvidenceRow>({
    sql: `
      SELECT
        row.tenant_id, row.source_ip,
        source.classification AS automatic_classification,
        ${EFFECTIVE_SOURCE_DECISION} AS decision, decision.tags,
        MIN(report.period_start) AS period_start,
        MAX(report.period_end) AS period_end,
        COUNT(DISTINCT
          CAST(report.period_start AS TEXT) || ':' ||
          CAST(report.period_end AS TEXT)
        ) AS periods_observed,
        ${messageTotalSql("row.count")} AS message_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'pass'
            OR LOWER(row.spf_evaluated) = 'pass'
          THEN row.count ELSE 0
        END`)} AS auth_pass_count,
        ${messageTotalSql(`CASE
          WHEN LOWER(row.dkim_evaluated) = 'fail'
            AND LOWER(row.spf_evaluated) = 'fail'
          THEN row.count ELSE 0
        END`)} AS auth_fail_count
      FROM dmarc_row AS row
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      INNER JOIN source
        ON source.tenant_id = row.tenant_id
       AND source.ip = row.source_ip
      ${sourceDecisionJoins("row.tenant_id", "row.source_ip")}
      WHERE row.tenant_id = ? AND report.policy_domain = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
      GROUP BY
        row.tenant_id, row.source_ip, source.classification,
        decision.decision, decision.tags, named_decision.decision
      ORDER BY message_count DESC, row.source_ip
    `,
    params: [tenantId, domain],
  });
  assertRowsTenant(rows, tenantId);
  if (rows.length === 0) {
    const observedAt = canonicalTimestamp(monitored.added_at, "domain observation start");
    return Object.freeze({
      domain,
      observedSince: observedAt,
      observedUntil: observedAt,
      sources: Object.freeze([]),
    });
  }
  const sources = Object.freeze(rows.map(inventorySourceFromRow));
  let earliestPeriod = rows[0]?.period_start;
  let latestPeriod = rows[0]?.period_end;
  if (earliestPeriod === undefined || latestPeriod === undefined) {
    throw new Error("Source inventory unexpectedly contains no rows.");
  }
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined) continue;
    earliestPeriod = Math.min(earliestPeriod, row.period_start);
    latestPeriod = Math.max(latestPeriod, row.period_end);
  }
  const observedSince = epochSecondsToTimestamp(earliestPeriod);
  const observedUntil = epochSecondsToTimestamp(latestPeriod);
  return Object.freeze({ domain, observedSince, observedUntil, sources });
}

function projectQueue(
  rows: readonly OnboardingEvidenceRow[],
  now: string,
): readonly DurableSenderOnboardingEntry[] {
  const grouped = new Map<
    string,
    {
      readonly first: OnboardingEvidenceRow;
      readonly domains: SenderOnboardingDomainEvidence[];
      messageCount: number;
      dkimPassCount: number;
      dkimFailCount: number;
      spfPassCount: number;
      spfFailCount: number;
    }
  >();
  for (const row of rows) {
    const current = grouped.get(row.ip) ?? {
      first: row,
      domains: [],
      messageCount: 0,
      dkimPassCount: 0,
      dkimFailCount: 0,
      spfPassCount: 0,
      spfFailCount: 0,
    };
    current.messageCount = addMessages(current.messageCount, row.message_count);
    current.dkimPassCount = addMessages(current.dkimPassCount, row.dkim_pass_count);
    current.dkimFailCount = addMessages(current.dkimFailCount, row.dkim_fail_count);
    current.spfPassCount = addMessages(current.spfPassCount, row.spf_pass_count);
    current.spfFailCount = addMessages(current.spfFailCount, row.spf_fail_count);
    if (row.policy_domain !== null && row.period_start !== null && row.period_end !== null) {
      current.domains.push(
        Object.freeze({
          domain: row.policy_domain,
          firstSeen: epochSecondsToTimestamp(row.period_start),
          lastSeen: epochSecondsToTimestamp(row.period_end),
          messageCount: row.message_count,
          periodsObserved: row.periods_observed,
          authentication: authenticationStatus(
            row.message_count,
            row.auth_pass_count,
            row.auth_fail_count,
          ),
        }),
      );
    }
    grouped.set(row.ip, current);
  }

  return Object.freeze(
    [...grouped.values()]
      .map(({ first, domains, ...evidence }) => {
        const tags = parseSourceDecisionTags(first.tags);
        const decision = queueDecision(first.decision);
        const reminded =
          tags.includes(NEEDS_INVESTIGATION_TAG) &&
          (first.address_decision === null ||
            sourceDecisionFromStored(first.address_decision) === "uncategorized");
        const lifecycle = lifecycleFromDecision(decision, reminded);
        const stateChangedAt = reminded ? first.address_decided_at : first.decided_at;
        const firstSeen = canonicalTimestamp(first.source_first_seen, "source first seen");
        return Object.freeze({
          sourceIp: first.ip,
          state: lifecycle.state,
          firstSeen,
          lastSeen: canonicalTimestamp(first.source_last_seen, "source last seen"),
          queueAgeDays: elapsedWholeDays(firstSeen, now),
          stateChangedAt:
            lifecycle.state === "detected" || stateChangedAt === null
              ? firstSeen
              : canonicalTimestamp(stateChangedAt, "onboarding decision"),
          decision,
          messageCount: evidence.messageCount,
          authentication: Object.freeze({
            dkim: authenticationStatus(
              evidence.messageCount,
              evidence.dkimPassCount,
              evidence.dkimFailCount,
            ),
            spf: authenticationStatus(
              evidence.messageCount,
              evidence.spfPassCount,
              evidence.spfFailCount,
            ),
          }),
          enrichment: Object.freeze({
            platformKey: first.provider_key,
            platformName: null,
            ptr: first.ptr,
            fcrdnsOk: first.fcrdns_ok === null ? null : first.fcrdns_ok === 1,
            asn: first.asn,
            networkOperator: first.as_org,
          }),
          policyDomains: Object.freeze(
            domains.sort((left, right) => left.domain.localeCompare(right.domain)),
          ),
          ...(lifecycle.resolution === null ? {} : { resolution: lifecycle.resolution }),
          classification: classificationFromEvidence(
            first.automatic_classification,
            first.decision,
            tags,
          ),
        });
      })
      .sort((left, right) => {
        const stateOrder = lifecycleOrder(left.state) - lifecycleOrder(right.state);
        if (stateOrder !== 0) return stateOrder;
        return (
          Date.parse(left.firstSeen) - Date.parse(right.firstSeen) ||
          left.sourceIp.localeCompare(right.sourceIp)
        );
      }),
  );
}

function resolutionMutation(
  resolution: SenderOnboardingResolution,
  currentTags: readonly string[],
  currentForwardingVerdict: "confirmed" | "rejected" | null,
): {
  readonly decision: SourceDecision;
  readonly tags: readonly string[];
  readonly forwardingVerdict: "confirmed" | "rejected" | null;
} {
  const withoutState = currentTags.filter((tag) => tag !== NEEDS_INVESTIGATION_TAG);
  if (resolution.kind === "needs-investigation") {
    return Object.freeze({
      decision: "uncategorized" as const,
      tags: Object.freeze(
        [...replaceClassificationOverrideTag(withoutState, null), NEEDS_INVESTIGATION_TAG].sort(),
      ),
      forwardingVerdict: currentForwardingVerdict,
    });
  }
  if (resolution.kind === "authorized") {
    return Object.freeze({
      decision: "authorized" as const,
      tags: replaceClassificationOverrideTag(withoutState, "authorised-sender"),
      forwardingVerdict: currentForwardingVerdict,
    });
  }
  if (resolution.kind === "forwarder") {
    return Object.freeze({
      decision: "forwarder" as const,
      tags: replaceClassificationOverrideTag(withoutState, "forwarder"),
      forwardingVerdict: "confirmed" as const,
    });
  }
  return Object.freeze({
    decision: "unauthorized" as const,
    // The classifier has no "malicious" state. Unknown is the conservative
    // feedback value; the durable unauthorized decision carries the judgement.
    tags: replaceClassificationOverrideTag(withoutState, "unknown"),
    forwardingVerdict: currentForwardingVerdict,
  });
}

function queueDecision(decision: string | null): SourceDecision {
  if (decision === null) return "uncategorized";
  if (
    decision === "uncategorized" ||
    decision === "authorized" ||
    decision === "forwarder" ||
    decision === "unauthorized"
  ) {
    return decision;
  }
  throw new Error("Sender onboarding contains an unknown decision.");
}

/**
 * A reminder on an address without its own decision keeps it in the queue. The decision of its
 * named source still applies meanwhile, but it does not answer the reminder.
 */
function lifecycleFromDecision(
  decision: SourceDecision,
  reminded: boolean,
): {
  readonly state: "detected" | "needs-investigation" | "resolved";
  readonly resolution: SenderResolution | null;
} {
  if (reminded) return { state: "needs-investigation", resolution: "needs-investigation" };
  return decision === "uncategorized"
    ? { state: "detected", resolution: null }
    : { state: "resolved", resolution: decision };
}

function inventorySourceFromRow(row: InventoryEvidenceRow): SenderInventorySource {
  return Object.freeze({
    sourceIp: row.source_ip,
    classification: classificationFromEvidence(
      row.automatic_classification,
      row.decision,
      parseSourceDecisionTags(row.tags),
    ),
    authentication: authenticationStatus(
      row.message_count,
      row.auth_pass_count,
      row.auth_fail_count,
    ),
    messageCount: row.message_count,
    periodsObserved: row.periods_observed,
  });
}

function classificationFromEvidence(
  automatic: string | null,
  decision: string | null,
  tags: readonly string[],
): SourceClassification {
  const override = classificationOverrideFromTags(tags);
  if (override !== null) return override;
  if (decision === "authorized") return "authorised-sender";
  if (decision === "forwarder") return "forwarder";
  if (decision === "unauthorized") return "unknown";
  if (automatic === null) return "unknown";
  return isSourceClassification(automatic) ? automatic : "unknown";
}

function authenticationStatus(
  total: number,
  passCount: number,
  failCount: number,
): SenderAuthenticationStatus {
  if (failCount > 0) return "fail";
  if (total > 0 && passCount === total) return "pass";
  return "unknown";
}

function lifecycleOrder(state: "detected" | "needs-investigation" | "resolved"): number {
  return state === "detected" ? 0 : state === "needs-investigation" ? 1 : 2;
}

function elapsedWholeDays(start: string, end: string): number {
  const difference = Date.parse(end) - Date.parse(start);
  return Math.floor(Math.max(0, difference) / 86_400_000);
}

function epochSecondsToTimestamp(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Source observation period is invalid.");
  }
  return new Date(Math.trunc(value) * 1000).toISOString();
}

function canonicalTimestamp(value: string, name: string): string {
  const normalized = value.trim();
  const parsed = new Date(normalized);
  if (normalized === "" || Number.isNaN(parsed.getTime())) {
    throw new Error(`Source ${name} is invalid.`);
  }
  return parsed.toISOString();
}

function requiredText(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`Source ${name} is required.`);
  return normalized;
}

function assertRowsTenant(rows: readonly { readonly tenant_id: string }[], tenantId: string): void {
  for (const row of rows) assertTenant(row.tenant_id, tenantId);
}

function assertTenant(actual: string, expected: string): void {
  if (actual !== expected) {
    throw new Error("Source onboarding rejected a cross-tenant result.");
  }
}
