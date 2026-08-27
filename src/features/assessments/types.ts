import type { ComplianceTrendPoint } from "../../analytics/compliance-trend";
import type {
  CheckCategory,
  FindingStatus,
  ReportInclusionMessageCounts,
  RunOutcome,
} from "../../shared/types";
import type { SelectorSnapshotEvidence } from "./selector-health";

export type AssessmentFindingCategory = CheckCategory | "unknown";
export type AssessmentFindingSeverity = "critical" | "warn" | "info";

export interface AssessmentHistoryItem {
  readonly runId: number;
  readonly policyDomain: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly score: number | null;
  readonly grade: string | null;
  readonly outcome: RunOutcome | "unknown";
  readonly errorCode: string | null;
  readonly scoreChange: number | null;
  readonly repeatCount: number;
}

export interface AssessmentScoreComponentView {
  readonly checkId: string;
  readonly status: FindingStatus;
  readonly severity: AssessmentFindingSeverity;
  readonly weight: number;
  readonly earnedWeight: number;
  readonly included: boolean;
}

export interface AssessmentScoreView {
  readonly recordedScore: number | null;
  readonly derivedScore: number | null;
  readonly grade: string | null;
  readonly earnedWeight: number;
  readonly availableWeight: number;
  readonly skippedCount: number;
  readonly components: readonly AssessmentScoreComponentView[];
}

export interface AssessmentFindingView {
  readonly checkId: string;
  readonly category: AssessmentFindingCategory;
  readonly title: string;
  readonly status: FindingStatus;
  readonly severity: AssessmentFindingSeverity;
  readonly observed: string | null;
  readonly expected: string | null;
  readonly detail: string | null;
  readonly skipReason: string | null;
  readonly remediation: string;
  readonly catalogueAnchor: string;
}

export interface AssessmentFindingGroup {
  readonly category: AssessmentFindingCategory;
  readonly findings: readonly AssessmentFindingView[];
}

export interface AssessmentCatalogueView {
  readonly checkId: string;
  readonly anchor: string;
  readonly category: AssessmentFindingCategory;
  readonly title: string;
  readonly severity: AssessmentFindingSeverity;
  readonly rationale: string;
  readonly remediation: string;
  readonly prerequisites: readonly string[];
}

export interface AssessmentDetailView {
  readonly runId: number;
  readonly policyDomain: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: RunOutcome | "unknown";
  readonly errorCode: string | null;
  readonly score: AssessmentScoreView;
  readonly groups: readonly AssessmentFindingGroup[];
  readonly catalogue: readonly AssessmentCatalogueView[];
}

export type SelectorDiscoverySource = "report-observed" | "catalogue-probe" | "operator";

export type SelectorDnsState =
  | "pass"
  | "weak"
  | "critical"
  | "missing"
  | "revoked"
  | "testing"
  | "invalid"
  | "error"
  | "present"
  | "absent"
  | "unresolved"
  | "ambiguous"
  | "not-assessed";

export interface SelectorAssessmentInput {
  readonly domain: string;
  readonly selector: string;
  readonly sourceIps: readonly string[];
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly posture: Exclude<SelectorDnsState, "present" | "not-assessed">;
  readonly key: {
    readonly status: string;
    readonly keyType: string;
    readonly bits: number | null;
  } | null;
  readonly stale: boolean;
  readonly detail: string;
  readonly remediation: string | null;
}

export interface SelectorPassRatePoint {
  readonly date: string;
  readonly passMessages: number;
  readonly totalMessages: number;
  readonly passRate: number | null;
}

export interface SelectorKeyStrength {
  readonly keyType: string | null;
  readonly bits: number | null;
  readonly label: string;
}

export interface SelectorHealthItem {
  readonly selector: string;
  readonly dnsName: string;
  readonly discoverySources: readonly SelectorDiscoverySource[];
  readonly catalogueOperator: string | null;
  readonly sourceIps: readonly string[];
  readonly firstSeen: number | null;
  readonly lastSeen: number | null;
  readonly passMessages: number;
  readonly totalMessages: number;
  readonly reportInclusionMessageCounts: ReportInclusionMessageCounts;
  readonly passRate: number | null;
  readonly passRateHistory: readonly SelectorPassRatePoint[];
  readonly dnsState: SelectorDnsState;
  readonly dnsRecordMissing: boolean;
  readonly snapshotEvidence: SelectorSnapshotEvidence | null;
  readonly keyStrength: SelectorKeyStrength;
  readonly rotationStale: boolean | null;
  readonly detail: string;
  readonly remediation: string | null;
}

export interface SelectorCatalogueCoverageView {
  readonly method: "selector-catalogue";
  readonly bestEffort: true;
  readonly complete: false;
  readonly limitation: string;
  readonly contributionGuide: string;
}

export interface SelectorHealthResponse {
  readonly policyDomain: string;
  readonly catalogueCoverage: SelectorCatalogueCoverageView;
  readonly selectors: readonly SelectorHealthItem[];
}

export interface ComplianceTrendResponse {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
  readonly endDate: string;
  readonly coverage: {
    readonly bestEffort: true;
    readonly limitation: string;
    readonly reportInclusionMessageCounts: ReportInclusionMessageCounts;
    readonly operatorIncludedNotAuthentic: string;
  };
  readonly points: readonly ComplianceTrendPoint[];
}
