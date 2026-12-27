import type { DmarcPolicy, ParsedDmarcRecord } from "../../assessment/checks/dmarc/record";
import type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";
import type { EvidenceAvailability } from "../reports/models";
import type { SourceEntity } from "../sources/entities";
import type { SourceDecision } from "../sources/model";
import type { SenderInventory, SenderInventoryInput } from "../sources/onboarding";

/** The minimum observation window used by the enforcement recommendation. */
export const ENFORCEMENT_OBSERVATION_DAYS = 30;

/** A stage that has not moved for this long is surfaced as stalled. */
export const DEFAULT_STALLED_STAGE_DAYS = 30;

export type RolloutInventory = SenderInventory | SenderInventoryInput;

export type RolloutPolicyRecord = string | ParsedDmarcRecord;

export interface RolloutPolicyObservation {
  readonly record: RolloutPolicyRecord;
  readonly observedAt: string;
  /** True only for a stored DNS observation explicitly reporting absence. */
  readonly absent?: boolean;
  /** Optional durable stage boundary supplied by a policy history store. */
  readonly stageSince?: string;
}

export interface RolloutObservationWindowInput {
  readonly observedSince: string;
  readonly observedUntil: string;
}

/**
 * One real aggregate-report row (or a row projected from the retained detail
 * window). No sample or synthetic rows are accepted by the projection.
 */
export interface RolloutReportObservation {
  readonly sourceIp: string;
  readonly sender?: string | null;
  readonly providerName?: string | null;
  readonly messageCount?: number;
  /** `count` is accepted as the source-report spelling of messageCount. */
  readonly count?: number;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly periodStart: number | string;
  readonly periodEnd: number | string;
  readonly disposition?: string | null;
  /** Missing injected values remain explicitly unassessed, never authentic. */
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface RolloutDelegation {
  /** True only when the existing delegated-policy seam is configured. */
  readonly configured: boolean;
  readonly recordName?: string;
}

export type RolloutStageKind =
  | "monitoring"
  | "unpublished"
  | "legacy-sampling"
  | "testing"
  | "quarantine"
  | "reject"
  | "unavailable";

export type RolloutStageMechanism = "none" | "legacy-pct" | "current-t";

export interface RolloutStage {
  readonly kind: RolloutStageKind;
  readonly label: string;
  readonly policy: DmarcPolicy | null;
  /** The policy a receiver applies to a failing message, when binary. */
  readonly effectivePolicy: DmarcPolicy | null;
  readonly mechanism: RolloutStageMechanism;
  readonly pct: number | null;
  readonly testing: "y" | "n" | null;
  readonly observedAt: string;
  readonly enteredAt: string | null;
  readonly daysInStage: number | null;
  readonly isStalled: boolean;
}

export type RolloutStepKind =
  "advance-policy" | "exit-testing" | "replace-legacy-sampling" | "publish-monitoring";

export interface RolloutPolicyStep {
  readonly kind: RolloutStepKind;
  readonly fromPolicy: DmarcPolicy | null;
  readonly targetPolicy: DmarcPolicy;
  readonly targetTesting: "n";
  readonly recordName: string;
  readonly recordValue: string;
  readonly reason: string;
  readonly prerequisites: readonly string[];
}

export type RolloutNextAction =
  | {
      readonly kind: "apply-delegated-policy";
      readonly mode: "delegated";
      readonly recordName: string;
      readonly recordType: "TXT";
      readonly recordValue: string;
      readonly targetPolicy: DmarcPolicy;
      readonly blocked: boolean;
      readonly blockedBy: readonly string[];
    }
  | {
      readonly kind: "publish-dns-record";
      readonly mode: "dns";
      readonly recordName: string;
      readonly recordType: "TXT";
      readonly recordValue: string;
      readonly targetPolicy: DmarcPolicy;
      readonly blocked: boolean;
      readonly blockedBy: readonly string[];
    };

export type RolloutBlockerKind =
  | "empty-inventory"
  | "observation-window"
  | "unidentified-sender"
  | "unauthenticated-sender"
  | "low-frequency-sender"
  | "source-entity-decision"
  | "source-entity-authentication"
  | "source-entity-low-frequency"
  | "inventory-incomplete"
  | "report-evidence-unavailable"
  | "unevaluated-report-data"
  | "invalid-policy"
  | "stalled-stage";

export interface RolloutBlocker {
  readonly id: string;
  readonly kind: RolloutBlockerKind;
  readonly severity: "warn" | "critical";
  readonly sourceIp: string | null;
  readonly sender: string | null;
  readonly messageCount: number | null;
  readonly sourceEntityKey?: string | null;
  readonly sourceEntityName?: string | null;
  readonly detail: string;
  readonly remediation: string;
  readonly remediationHref?: string;
}

export interface RolloutImpactSender {
  readonly sourceIp: string;
  readonly sender: string;
  readonly messageCount: number;
  readonly reason: string;
}

export interface RolloutPolicyImpact {
  readonly targetPolicy: "quarantine" | "reject";
  readonly evidenceAvailability: EvidenceAvailability;
  readonly evidenceState: "available" | "unavailable";
  readonly observedMessages: number;
  readonly evaluatedMessages: number;
  readonly failedMessages: number;
  readonly unknownMessages: number;
  /** Operator inclusion is a review decision, never an authenticity verdict. */
  readonly reportInclusionMessageCounts: ReportInclusionMessageCounts;
  readonly operatorIncludedNotAuthentic: string;
  /** Null means no real report evidence was available, not zero impact. */
  readonly affectedMessages: number | null;
  readonly affectedSenders: readonly RolloutImpactSender[];
  readonly detail: string;
}

export interface RolloutObservationWindow {
  readonly evidenceAvailability: EvidenceAvailability;
  readonly observedSince: string | null;
  readonly observedUntil: string | null;
  readonly observedDays: number;
  readonly minimumDays: 30;
  readonly adequate: boolean;
  readonly detail: string;
}

export interface RolloutReadiness {
  readonly state?: "ready" | "not-ready" | "cannot-evaluate" | "maintain-and-verify";
  readonly suitableForEnforcement: boolean;
  readonly conservative: true;
  readonly hasObservedSources: boolean;
  /** Named entities awaiting an authorized or forwarder decision, per the C1 seam. */
  readonly blockingSourceCount?: number;
  readonly basis: string;
  readonly blockers: readonly RolloutBlocker[];
}

export interface RolloutPlatformRemediationEvidence {
  readonly platformKey: string;
  readonly platformName: string;
  readonly guidanceUrl: string | null;
  readonly spfInclude: string | null;
  readonly snapshotRefreshedAt: string;
  readonly verifiedAtRuntime: boolean;
}

export interface RolloutDkimRemediationEvidence {
  readonly recordName: string;
  readonly recordValue: string;
  readonly observedAt: string;
}

export interface RolloutSenderRemediationEvidence {
  readonly sourceIp: string;
  readonly decision: SourceDecision;
  readonly platform: RolloutPlatformRemediationEvidence | null;
  readonly dkimRecords: readonly RolloutDkimRemediationEvidence[];
}

export type RolloutSenderRemediationProgress =
  "needs-review" | "in-progress" | "resolved" | "dismissed-illegitimate";

export type RolloutSenderRemediationAvailability = "exact" | "guidance-only" | "unavailable";

export interface RolloutRemediationRecord {
  readonly kind: "spf-include" | "dkim-record";
  readonly recordName: string;
  readonly recordType: "TXT";
  readonly value: string;
  readonly instruction: string;
  readonly provenance: "versioned-platform-spf" | "stored-dkim-snapshot";
  readonly observedAt: string;
}

export interface RolloutRemediationPlatform {
  readonly platformKey: string;
  readonly platformName: string;
  readonly guidanceUrl: string | null;
}

export interface RolloutSenderRemediation {
  /** Active blockers are volume-ranked; resolved/dismissed rows have no rank. */
  readonly rank: number | null;
  readonly blocking: boolean;
  readonly sourceIp: string;
  readonly sender: string | null;
  readonly messageCount: number;
  readonly blockerKinds: readonly RolloutBlockerKind[];
  readonly decision: SourceDecision;
  readonly progress: RolloutSenderRemediationProgress;
  readonly availability: RolloutSenderRemediationAvailability;
  readonly platform: RolloutRemediationPlatform | null;
  readonly exactRecords: readonly RolloutRemediationRecord[];
  readonly detail: string;
  readonly reportInclusionOrigins?: readonly ReportInclusionOrigin[];
}

export type RolloutRecommendation = "advance" | "hold" | "complete" | "unavailable";

export interface RolloutProjectionInput {
  readonly policyDomain: string;
  readonly inventory: RolloutInventory;
  readonly reportObservations: readonly RolloutReportObservation[];
  /** The detail-row availability independent of the retained report summary. */
  readonly reportEvidenceAvailability?: EvidenceAvailability;
  readonly currentPolicy: RolloutPolicyObservation;
  /** Configured ingest address, never inferred from observed DNS. */
  readonly reportingAddress?: string;
  readonly policyHistory?: readonly RolloutPolicyObservation[];
  readonly observationWindow?: RolloutObservationWindowInput;
  readonly now?: string;
  readonly stalledAfterDays?: number;
  readonly delegation?: RolloutDelegation;
  readonly remediationEvidence?: readonly RolloutSenderRemediationEvidence[];
  /** Domain-relevant named source entities projected from the C1 entity model. */
  readonly sourceEntities?: readonly SourceEntity[];
}

export interface RolloutBlockedSpoofing {
  readonly sourceIp: string;
  readonly messageCount: number;
  /** Actual receiver dispositions, not the published policy's requested action. */
  readonly blockedMessages: number;
}

export interface RolloutAssessment {
  readonly policyDomain: string;
  /** Raw TXT value of the single observed DMARC record, or null when absent/multiple. */
  readonly observedRecord?: string | null;
  readonly observationWindow: RolloutObservationWindow;
  readonly currentStage: RolloutStage;
  readonly nextStep: RolloutPolicyStep | null;
  readonly nextAction: RolloutNextAction | null;
  readonly recommendation: RolloutRecommendation;
  readonly recommendationDetail: string;
  readonly readiness: RolloutReadiness;
  readonly blockers: readonly RolloutBlocker[];
  readonly senderRemediations: readonly RolloutSenderRemediation[];
  readonly blockedSpoofing?: readonly RolloutBlockedSpoofing[];
  readonly impacts: readonly RolloutPolicyImpact[];
  readonly warnings: readonly string[];
}
