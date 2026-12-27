import type {
  ParseWarning,
  ReportAuthenticityOverride,
  ReportAuthenticityReason,
  ReportInclusionMessageCounts,
  ReportInclusionOrigin,
  ReportType,
  ReportEvidence as StoredReportEvidence,
} from "../../shared/types";

export type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";

export interface SourceObservation {
  readonly sourceIp: string;
  readonly providerName: string | null;
  readonly count: number;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface SourceVolumeRow {
  readonly sourceIp: string;
  readonly providerName: string | null;
  readonly totalMessages: number;
  readonly passMessages: number;
  readonly failMessages: number;
  readonly unknownMessages: number;
  readonly alignedPassRate: number | null;
  readonly sourceHref: string | null;
  /** Message totals by the decision that admitted the source evidence. */
  readonly authenticityOrigins?: ReportInclusionMessageCounts;
}

export interface SourceVolumeProjection {
  readonly rows: readonly SourceVolumeRow[];
  readonly longTail: {
    readonly sourceCount: number;
    readonly totalMessages: number;
    readonly passMessages: number;
    readonly failMessages: number;
    readonly unknownMessages: number;
    readonly authenticityOrigins?: ReportInclusionMessageCounts;
  } | null;
}

/**
 * The detail-row read path is deliberately distinct from report summaries.
 * A retained report with no remaining positive-count detail rows indicates
 * the rolling detail window has elapsed; it is not evidence that no report
 * was received.
 */
export type EvidenceAvailability = "available" | "retention-expired" | "never-received";

export interface RawDkimResult {
  readonly domain: string | null;
  readonly selector: string | null;
  readonly result: string;
  readonly humanResult: string | null;
}

export interface RawSpfResult {
  readonly domain: string | null;
  readonly scope: string;
  readonly result: string;
}

export interface AlignmentObservation {
  readonly id: number;
  readonly sourceIp: string;
  readonly count: number;
  readonly headerFrom: string;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly rawDkim: readonly RawDkimResult[];
  readonly rawSpf: readonly RawSpfResult[];
  /** Legacy rows without the admission fields are represented as unassessed. */
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export type AlignmentBucketKey = "both" | "dkim-only" | "spf-only" | "neither" | "unknown";

export interface AlignmentBucket {
  readonly key: AlignmentBucketKey;
  readonly label: string;
  readonly messageCount: number;
  readonly percentage: number | null;
  readonly compliant: boolean | null;
}

export interface AlignmentDetail extends AlignmentObservation {
  readonly bucket: AlignmentBucketKey;
  readonly compliant: boolean | null;
  readonly explanation: string;
}

export interface AlignmentBreakdown {
  readonly totalMessages: number;
  readonly compliantMessages: number;
  readonly failedMessages: number;
  readonly unknownMessages: number;
  readonly alignedPassRate: number | null;
  readonly buckets: readonly AlignmentBucket[];
  readonly details: readonly AlignmentDetail[];
  /** Message totals by the decision that admitted the alignment evidence. */
  readonly authenticityOrigins?: ReportInclusionMessageCounts;
}

export type ReportWarningState =
  | { readonly state: "recorded"; readonly items: readonly ParseWarning[] }
  | { readonly state: "none"; readonly items: readonly [] }
  | {
      readonly state: "unavailable";
      readonly items: readonly [];
      readonly detail: string;
    };

export interface AuthenticityView {
  readonly state: "high" | "medium" | "low" | "unknown";
  readonly label: string;
  readonly detail: string;
  readonly evidenceRecorded?: boolean;
  readonly provenanceAvailable?: boolean;
  readonly reasons?: readonly ReportAuthenticityReason[];
  readonly override?: ReportAuthenticityOverride | null;
  readonly excludedFromAnalyticsByDefault?: boolean | null;
  readonly effectiveDisposition?: "include" | "exclude" | null;
}

export interface ArchiveDownloadView {
  readonly state: "available" | "unavailable" | "retention-expired";
  readonly objectKey: string | null;
  readonly downloadHref: string | null;
  readonly detail: string;
}

export interface ReportBrowserItem {
  readonly id: number;
  readonly reportType: ReportType;
  readonly policyDomain: string;
  readonly reporterName: string | null;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly receivedAt: string;
  readonly recordCount: number;
  readonly warnings: ReportWarningState;
  readonly authenticity: AuthenticityView;
  readonly archive: ArchiveDownloadView;
}

export interface ReportEvidenceFilters {
  readonly reporter?: string;
  readonly periodStart?: number;
  readonly periodEnd?: number;
}

export interface ReportBrowserFilters extends ReportEvidenceFilters {
  readonly policyDomain?: string;
  readonly reportType?: ReportType;
}

export interface ReportBrowserQuery extends ReportBrowserFilters {
  readonly policyDomain: string;
  readonly limit: number;
}

export interface TriageBrowserItem {
  readonly id: number;
  readonly objectKey: string;
  readonly reportTypeHint: ReportType;
  readonly detectedReportType: ReportType | null;
  readonly kind:
    | "unknown"
    | "malformed"
    | "processing-failure"
    | "unmonitored"
    | "unsupported"
    | "archive-missing"
    | "rollup-overflow"
    | "rollup-failed"
    | "dead-letter";
  readonly receivedAt: string;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly reprocessStatus: "pending" | "requested" | "processing" | "resolved";
}

export interface ReportArchiveReference {
  readonly reportId: number;
  readonly reportType: ReportType;
  readonly r2Key: string;
  /** True when any report in the same stored message, kept or in triage, is a failure report. */
  readonly holdsFailureReport: boolean;
  readonly rawDeletedAt?: string | null;
}

export interface ReportImportStatusReport {
  readonly id: number;
  readonly reportType: ReportType;
  readonly policyDomain: string;
  readonly reporterName: string | null;
  readonly receivedAt: string;
  readonly recordCount: number;
}

export interface ReportImportStatusTriageItem {
  readonly id: number;
  readonly kind: TriageBrowserItem["kind"] | "duplicate";
  readonly policyDomain: string | null;
  readonly reportTypeHint: ReportType;
  readonly detectedReportType: ReportType | null;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly reprocessStatus: TriageBrowserItem["reprocessStatus"];
}

export interface ReportImportStatusReceipt {
  readonly receivedAt: string;
  readonly parsedAt: string | null;
  readonly completedAt: string | null;
  readonly externalDependencyFailedAt: string | null;
  readonly deadLetteredAt: string | null;
}

export interface ReportImportStatus {
  readonly objectKey: string;
  readonly state: "pending" | "stored" | "duplicate" | "triage" | "failed";
  readonly reports: readonly ReportImportStatusReport[];
  readonly triageItems: readonly ReportImportStatusTriageItem[];
  readonly receipt: ReportImportStatusReceipt | null;
}

export type ReportEvidence = StoredReportEvidence;

export type MinimizedField =
  | { readonly state: "retained"; readonly value: string }
  | {
      readonly state: "redacted";
      readonly retainedValue: string | null;
      readonly reason: string;
    }
  | { readonly state: "not-present" };

export interface FailureReportInput {
  readonly id: number;
  readonly receivedAt: string;
  readonly feedbackType: string;
  readonly sourceIp: string | null;
  readonly authFailure: readonly string[];
  readonly identityAlignment: string | null;
  readonly deliveryResult: string | null;
  readonly reportedDomain: string | null;
  readonly arrivalDate: string | null;
  readonly originalEnvelopeId: string | null;
  readonly originalMailFromDomain: string | null;
  readonly originalRcptToDomain: string | null;
  readonly dkimDomain: string | null;
  readonly dkimSelector: string | null;
  readonly dkimIdentityDomain: string | null;
  readonly spfDns: string | null;
  readonly schemaGeneration: string;
  readonly aggregateCorrelation:
    | {
        readonly state: "matched";
        readonly reportId: number;
        readonly sourceIp: string;
        readonly messageCount: number;
      }
    | { readonly state: "not-found"; readonly detail: string }
    | { readonly state: "unavailable"; readonly detail: string };
}

export interface FailureReportProjection extends FailureReportInput {
  readonly title: string;
  readonly originalMailFrom: MinimizedField;
  readonly originalRecipient: MinimizedField;
  readonly messageBody: MinimizedField;
  readonly subject: MinimizedField;
  readonly unnamedHeaders: MinimizedField;
}

export interface ReportsFeatureRepository {
  getEvidenceAvailability?(
    tenantId: string,
    policyDomain: string,
    filters?: ReportEvidenceFilters,
  ): Promise<EvidenceAvailability>;
  getSourceVolume(
    tenantId: string,
    policyDomain: string,
    maxRows: number,
    filters?: ReportEvidenceFilters,
  ): Promise<SourceVolumeProjection>;
  listAlignmentObservations(
    tenantId: string,
    policyDomain: string,
    limit: number,
    filters?: ReportEvidenceFilters,
  ): Promise<readonly AlignmentObservation[]>;
  listReportBrowserItems(
    tenantId: string,
    query: ReportBrowserQuery,
  ): Promise<readonly ReportBrowserItem[]>;
  /**
   * Lists only triage rows recorded with this exact policy domain. Historical rows without a
   * domain key are deliberately excluded rather than inferred or exposed tenant-wide.
   */
  listTriageBrowserItems(
    tenantId: string,
    policyDomain: string,
    limit: number,
  ): Promise<readonly TriageBrowserItem[]>;
  findReportArchiveReference(
    tenantId: string,
    reportId: number,
  ): Promise<ReportArchiveReference | null>;
  findImportStatus?(tenantId: string, objectKey: string): Promise<ReportImportStatus>;
}

export interface FailureReportsRepository {
  listFailureReports(
    tenantId: string,
    policyDomain: string,
    limit: number,
  ): Promise<readonly FailureReportProjection[]>;
  countFailureReports(tenantId: string, policyDomain: string): Promise<number>;
  findFailureReport(tenantId: string, reportId: number): Promise<FailureReportProjection | null>;
}

export interface ReportEvidenceRepository {
  findReportEvidence(tenantId: string, reportId: number): Promise<ReportEvidence | null>;
}
