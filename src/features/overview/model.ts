import type { RecordKind, RecordStatus } from "../../domains/records";
import type { AlertSeverity } from "../../shared/types";

export type DomainVerificationStatus = "verified" | "incomplete" | "unverifiable";

export interface OverviewDomainHealth {
  readonly status: DomainVerificationStatus;
  readonly observedAt: string;
  readonly isStale: boolean;
  readonly staleAfterHours: number;
  readonly actionNeededCount: number;
  readonly uncheckedCount: number;
}

export interface OverviewDomainInput {
  readonly domain: string;
  readonly isActive: boolean;
  readonly health: OverviewDomainHealth | null;
  readonly recordsToReview?: readonly OverviewRecordReview[];
}

/** Stored record identity and state, without record values or reporting addresses. */
export interface OverviewRecordReview {
  readonly kind: RecordKind;
  readonly name: string;
  readonly status: RecordStatus | "not-checked";
}

export interface OverviewRollupInput {
  readonly _sample_interval: number;
  readonly messageCount: number;
  readonly sourceIp: string;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly inclusionOrigin: OverviewInclusionOrigin;
}

export type OverviewInclusionOrigin = "authentically-included" | "operator-included" | "unassessed";

export interface OverviewTrafficPopulation {
  readonly messageVolume: number;
  readonly alignedPassRate: number | null;
  readonly sendingSources: number;
}

export interface OverviewAuthenticityOrigins {
  readonly authenticallyIncluded: OverviewTrafficPopulation;
  readonly operatorIncluded: OverviewTrafficPopulation;
  readonly unassessed: OverviewTrafficPopulation;
}

export interface OverviewAlertActivityInput {
  readonly eventId: number;
  readonly eventType: string;
  readonly policyDomain: string | null;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
}

export interface OverviewAssessmentActivityInput {
  readonly runId: number;
  readonly policyDomain: string;
  readonly score: number | null;
  readonly grade: string | null;
  readonly outcome: "complete" | "partial" | "failed" | "unknown";
  readonly finishedAt: string | null;
}

export interface OverviewAlignmentDay {
  readonly day: string;
  readonly evaluatedMessages: number;
  readonly alignedPassRate: number | null;
}

export interface OverviewReportActivityInput {
  readonly reportId: number;
  readonly reportType: string;
  readonly policyDomain: string;
  readonly receivedAt: string;
}

export interface OverviewAssessmentDayInput {
  readonly day: string;
  readonly total: number;
  readonly partial: number;
  readonly failed: number;
  readonly unknown: number;
}

export interface OverviewInput {
  readonly undeliverableAlertRules?: number;
  readonly domains: readonly OverviewDomainInput[];
  /** Pre-projection rollup rows; every row carries its sampling weight. */
  readonly rollups: readonly OverviewRollupInput[];
  readonly alerts: readonly OverviewAlertActivityInput[];
  readonly assessments: readonly OverviewAssessmentActivityInput[];
  readonly alignmentTrend?: readonly OverviewAlignmentDay[];
  readonly reports?: readonly OverviewReportActivityInput[];
  readonly assessmentDays?: readonly OverviewAssessmentDayInput[];
}

export type OverviewAttentionState = "action-needed" | "could-not-check" | "stale" | "unchecked";

export interface OverviewAttentionItem {
  readonly policyDomain: string;
  readonly state: OverviewAttentionState;
  readonly status: DomainVerificationStatus | "unchecked";
  readonly stale: boolean;
  readonly observedAt: string | null;
  readonly actionNeededCount: number;
  readonly uncheckedCount: number;
  readonly recordsToReview: readonly OverviewRecordReview[];
  readonly href: string;
}

export interface OverviewActivityItem {
  readonly id: string;
  readonly kind: "alert" | "assessment";
  readonly title: string;
  readonly detail: string;
  readonly occurredAt: string;
  readonly href: string;
  readonly tone: "critical" | "warn" | "info" | "neutral";
}

export interface OverviewFeedItem extends Omit<OverviewActivityItem, "kind"> {
  readonly kind: OverviewActivityItem["kind"] | "report";
}

export interface OverviewModel {
  readonly undeliverableAlertRules: number;
  readonly monitoredDomains: number;
  readonly messageVolume: number;
  readonly alignedPassRate: number | null;
  readonly sendingSources: number;
  readonly authenticityOrigins: OverviewAuthenticityOrigins;
  readonly attention: readonly OverviewAttentionItem[];
  readonly recentActivity: readonly OverviewActivityItem[];
  readonly alignmentTrend: readonly OverviewAlignmentDay[];
  readonly activityFeed: readonly OverviewFeedItem[];
}
