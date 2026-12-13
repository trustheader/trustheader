import type {
  OverviewActivityItem,
  OverviewAlertActivityInput,
  OverviewAssessmentActivityInput,
  OverviewAssessmentDayInput,
  OverviewAttentionItem,
  OverviewFeedItem,
  OverviewAuthenticityOrigins,
  OverviewDomainInput,
  OverviewInput,
  OverviewModel,
  OverviewReportActivityInput,
  OverviewRollupInput,
  OverviewTrafficPopulation,
} from "./model";

export interface OverviewTrafficSummary {
  readonly messageVolume: number;
  readonly alignedPassRate: number | null;
  readonly sendingSources: number;
  readonly authenticityOrigins: OverviewAuthenticityOrigins;
}

export type OverviewInputWithSummary = OverviewInput & {
  readonly rollupSummary?: OverviewTrafficSummary;
};

export function projectOverview(input: OverviewInputWithSummary): OverviewModel {
  const rollup =
    input.rollupSummary !== undefined
      ? freezeTrafficSummary(input.rollupSummary)
      : projectRollups(input.rollups);
  input.domains.forEach(validateDomainHealth);
  const undeliverableAlertRules = input.undeliverableAlertRules ?? 0;
  if (!Number.isSafeInteger(undeliverableAlertRules) || undeliverableAlertRules < 0) {
    throw new Error("overview undeliverable alert rule count is invalid");
  }
  const alerts = input.alerts.map(alertActivity).sort(newestFirst);
  const reportEvents = (input.reports ?? []).map(reportActivity).sort(newestFirst);
  const dailyAssessments = (input.assessmentDays ?? []).map(assessmentDay).sort(newestFirst);
  return Object.freeze({
    undeliverableAlertRules,
    monitoredDomains: input.domains.filter((domain) => domain.isActive).length,
    messageVolume: rollup.messageVolume,
    alignedPassRate: rollup.alignedPassRate,
    sendingSources: rollup.sendingSources,
    authenticityOrigins: rollup.authenticityOrigins,
    attention: Object.freeze(
      input.domains
        .filter((domain) => domain.isActive)
        .flatMap(attentionItem)
        .sort(compareAttention),
    ),
    recentActivity: Object.freeze(
      [...alerts, ...input.assessments.flatMap(assessmentActivity)].sort(newestFirst).slice(0, 10),
    ),
    alignmentTrend: Object.freeze([...(input.alignmentTrend ?? [])]),
    activityFeed: Object.freeze([
      ...[...alerts.slice(0, 3), ...reportEvents.slice(0, 3)].sort(newestFirst),
      ...dailyAssessments.slice(0, 4),
    ]),
  });
}

export function projectRollups(rows: readonly OverviewRollupInput[]): OverviewTrafficSummary {
  const total = populationAccumulator();
  const authenticallyIncluded = populationAccumulator();
  const operatorIncluded = populationAccumulator();
  const unassessed = populationAccumulator();
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row._sample_interval) ||
      row._sample_interval < 1 ||
      !Number.isSafeInteger(row.messageCount) ||
      row.messageCount < 0 ||
      row.sourceIp.trim() === "" ||
      (row.inclusionOrigin !== "authentically-included" &&
        row.inclusionOrigin !== "operator-included" &&
        row.inclusionOrigin !== "unassessed")
    ) {
      throw new Error("overview rollup row is invalid");
    }
    addRollup(total, row);
    addRollup(
      originAccumulator(row.inclusionOrigin, authenticallyIncluded, operatorIncluded, unassessed),
      row,
    );
  }
  const totalPopulation = projectPopulation(total);
  return Object.freeze({
    ...totalPopulation,
    authenticityOrigins: Object.freeze({
      authenticallyIncluded: projectPopulation(authenticallyIncluded),
      operatorIncluded: projectPopulation(operatorIncluded),
      unassessed: projectPopulation(unassessed),
    }),
  });
}

function freezeTrafficSummary(summary: OverviewTrafficSummary): OverviewTrafficSummary {
  return Object.freeze({
    messageVolume: summary.messageVolume,
    alignedPassRate: summary.alignedPassRate,
    sendingSources: summary.sendingSources,
    authenticityOrigins: Object.freeze({
      authenticallyIncluded: Object.freeze({
        ...summary.authenticityOrigins.authenticallyIncluded,
      }),
      operatorIncluded: Object.freeze({ ...summary.authenticityOrigins.operatorIncluded }),
      unassessed: Object.freeze({ ...summary.authenticityOrigins.unassessed }),
    }),
  });
}

function originAccumulator(
  origin: OverviewRollupInput["inclusionOrigin"],
  authenticallyIncluded: PopulationAccumulator,
  operatorIncluded: PopulationAccumulator,
  unassessed: PopulationAccumulator,
): PopulationAccumulator {
  if (origin === "authentically-included") return authenticallyIncluded;
  if (origin === "operator-included") return operatorIncluded;
  return unassessed;
}

interface PopulationAccumulator {
  messageVolume: number;
  evaluatedMessages: number;
  alignedMessages: number;
  readonly sources: Set<string>;
}

function populationAccumulator(): PopulationAccumulator {
  return {
    messageVolume: 0,
    evaluatedMessages: 0,
    alignedMessages: 0,
    sources: new Set(),
  };
}

function addRollup(population: PopulationAccumulator, row: OverviewRollupInput): void {
  const weightedMessages = row._sample_interval * row.messageCount;
  if (!Number.isSafeInteger(weightedMessages)) {
    throw new Error("overview weighted message count is unsafe");
  }
  population.messageVolume += weightedMessages;
  if (!Number.isSafeInteger(population.messageVolume)) {
    throw new Error("overview message volume is unsafe");
  }
  population.sources.add(row.sourceIp);

  const outcome = alignmentOutcome(
    evaluatedResult(row.dkimEvaluated),
    evaluatedResult(row.spfEvaluated),
  );
  if (outcome === "unknown") return;
  population.evaluatedMessages += weightedMessages;
  if (!Number.isSafeInteger(population.evaluatedMessages)) {
    throw new Error("overview evaluated message count is unsafe");
  }
  if (outcome === "pass") {
    population.alignedMessages += weightedMessages;
    if (!Number.isSafeInteger(population.alignedMessages)) {
      throw new Error("overview aligned message count is unsafe");
    }
  }
}

function projectPopulation(population: PopulationAccumulator): OverviewTrafficPopulation {
  return Object.freeze({
    messageVolume: population.messageVolume,
    alignedPassRate:
      population.evaluatedMessages === 0
        ? null
        : Math.round((population.alignedMessages / population.evaluatedMessages) * 10_000) / 100,
    sendingSources: population.sources.size,
  });
}

function attentionItem(domain: OverviewDomainInput): readonly OverviewAttentionItem[] {
  const href = `/domains/${encodeURIComponent(domain.domain)}`;
  if (domain.health === null) {
    return [
      Object.freeze({
        policyDomain: domain.domain,
        state: "unchecked",
        status: "unchecked",
        stale: false,
        observedAt: null,
        actionNeededCount: 0,
        uncheckedCount: 0,
        recordsToReview: domain.recordsToReview ?? [],
        href,
      }),
    ];
  }
  const health = domain.health;
  if (
    health.status === "verified" &&
    !health.isStale &&
    health.actionNeededCount === 0 &&
    health.uncheckedCount === 0
  ) {
    return [];
  }
  const state = health.isStale
    ? "stale"
    : health.status === "incomplete"
      ? "action-needed"
      : health.status === "unverifiable"
        ? "could-not-check"
        : health.actionNeededCount > 0
          ? "action-needed"
          : "could-not-check";
  return [
    Object.freeze({
      policyDomain: domain.domain,
      state,
      status: health.status,
      stale: health.isStale,
      observedAt: health.observedAt,
      actionNeededCount: health.actionNeededCount,
      uncheckedCount: health.uncheckedCount,
      recordsToReview: domain.recordsToReview ?? [],
      href,
    }),
  ];
}

const attentionRank = {
  "action-needed": 0,
  "could-not-check": 1,
  stale: 2,
  unchecked: 3,
} as const;

function compareAttention(left: OverviewAttentionItem, right: OverviewAttentionItem): number {
  return (
    attentionRank[left.state] - attentionRank[right.state] ||
    left.policyDomain.localeCompare(right.policyDomain)
  );
}

function alertActivity(alert: OverviewAlertActivityInput): OverviewActivityItem {
  timestampMillis(alert.createdAt, "overview activity");
  const domain = alert.policyDomain ?? "All monitored domains";
  return Object.freeze({
    id: `alert-${String(alert.eventId)}`,
    kind: "alert",
    title: humanize(alert.eventType),
    detail: alert.detail === null ? domain : `${domain} · ${alert.detail}`,
    occurredAt: alert.createdAt,
    href: "/alerts",
    tone: alert.severity,
  });
}

function newestFirst(left: OverviewFeedItem, right: OverviewFeedItem): number {
  return (
    timestampMillis(right.occurredAt, "overview activity") -
    timestampMillis(left.occurredAt, "overview activity")
  );
}

function reportActivity(report: OverviewReportActivityInput): OverviewFeedItem {
  timestampMillis(report.receivedAt, "overview activity");
  const title =
    report.reportType === "dmarc-aggregate"
      ? "DMARC aggregate report received"
      : report.reportType === "dmarc-failure"
        ? "DMARC failure report received"
        : report.reportType === "tlsrpt"
          ? "TLS report received"
          : "Report received";
  return Object.freeze({
    id: `report-${String(report.reportId)}`,
    kind: "report",
    title,
    detail: report.policyDomain,
    occurredAt: report.receivedAt,
    href: `/reports?policyDomain=${encodeURIComponent(report.policyDomain)}`,
    tone: "info",
  });
}

function assessmentDay(assessment: OverviewAssessmentDayInput): OverviewFeedItem {
  const { day, total, partial, failed, unknown } = assessment;
  const complete = total - partial - failed - unknown;
  if (total < 1 || complete < 0) throw new Error("overview assessment summary is invalid");
  const counts = [`${complete} complete`];
  if (partial > 0) counts.push(`${partial} partial`);
  if (failed > 0) counts.push(`${failed} failed`);
  if (unknown > 0) counts.push(`${unknown} outcome unknown`);
  return Object.freeze({
    id: `assessments-${day}`,
    kind: "assessment",
    title: `${total} ${total === 1 ? "assessment" : "assessments"} finished`,
    detail: counts.join(" · "),
    occurredAt: `${day}T00:00:00.000Z`,
    href: "/assessments",
    tone: failed > 0 || partial > 0 ? "warn" : "neutral",
  });
}

function assessmentActivity(
  assessment: OverviewAssessmentActivityInput,
): readonly OverviewActivityItem[] {
  if (assessment.finishedAt === null) return [];
  timestampMillis(assessment.finishedAt, "overview activity");
  const result = assessmentResult(assessment);
  return [
    Object.freeze({
      id: `assessment-${String(assessment.runId)}`,
      kind: "assessment",
      title: "Assessment completed",
      detail: `${assessment.policyDomain} · ${result}`,
      occurredAt: assessment.finishedAt,
      href: `/assessments?policyDomain=${encodeURIComponent(assessment.policyDomain)}&runId=${String(assessment.runId)}`,
      tone: assessment.outcome === "failed" ? "warn" : "neutral",
    }),
  ];
}

function assessmentResult(input: OverviewAssessmentActivityInput): string {
  if (input.outcome === "failed") return "Failed";
  if (input.score === null) return "Score unavailable";
  return `${String(input.score)}/100${input.grade === null ? "" : ` · Grade ${input.grade}`}`;
}

function evaluatedResult(value: string): "pass" | "fail" | "unknown" {
  const normalized = value.trim().toLowerCase();
  if (normalized === "pass") return "pass";
  if (normalized === "fail") return "fail";
  return "unknown";
}

function alignmentOutcome(
  dkim: "pass" | "fail" | "unknown",
  spf: "pass" | "fail" | "unknown",
): "pass" | "fail" | "unknown" {
  if (dkim === "pass" || spf === "pass") return "pass";
  if (dkim === "unknown" || spf === "unknown") return "unknown";
  return "fail";
}

function validateDomainHealth(domain: OverviewDomainInput): void {
  if (domain.health === null) return;
  timestampMillis(domain.health.observedAt, "overview domain health");
}

function timestampMillis(value: string, field: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${field} timestamp is invalid`);
  return timestamp;
}

function humanize(value: string): string {
  const words = value.trim().replaceAll(/[-_]+/gu, " ");
  return words === "" ? "Alert fired" : words.charAt(0).toUpperCase() + words.slice(1);
}
