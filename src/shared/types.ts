export type ReportType = "dmarc-aggregate" | "dmarc-failure" | "tlsrpt" | "unknown";

/**
 * How an aggregate report was admitted to a downstream analytics population.
 * This is deliberately separate from receipt-time authentication: an operator
 * can include a report after reviewing it, but that decision never becomes an
 * authentic receipt verdict.
 */
export type ReportInclusionOrigin = "authentically-included" | "operator-included" | "unassessed";

export interface ReportInclusionMessageCounts {
  readonly authenticallyIncluded: number;
  readonly operatorIncluded: number;
  readonly unassessed: number;
}

export interface IngestMessage {
  tenantId: string;
  r2Key: string;
  reportTypeHint: ReportType;
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string | null;
  receivedAt: string;
  rawSize: number;
  sha256: string;
  /** Trusted queue producer channel. Missing legacy values are treated as SMTP. */
  ingestOrigin?: "smtp" | "operator-upload" | "http-tlsrpt";
  recipientIdentity?: IngestRecipientIdentity;
  /** Authority sealed by the pre-Queue inbox and re-resolved before parsing. */
  admissionAuthority?: IngestAdmissionAuthority;
}

export interface IngestAdmissionAuthority {
  readonly tenantId: string;
  readonly recipientId: string;
  readonly revision: string;
}

export type IngestRecipientIdentity =
  | {
      kind: "central-token";
      reportToken: string;
      recipientDomain: string;
    }
  | {
      kind: "per-zone-domain";
      reportToken: null;
      recipientDomain: string;
    };

export type IngestAddressDirectoryResult =
  | {
      status: "resolved";
      tenantId: string;
      policyDomain: string;
      ingestMode: "central" | "per-zone";
    }
  | { status: "unknown" | "inactive" | "removed" | "ambiguous" }
  | { status: "unavailable"; detail: string };

export type SchemaGeneration = "rfc7489" | "rfc9990" | "rfc9991" | "rfc8460";

export interface ParseWarning {
  code: string;
  message: string;
  path: string | null;
}

export interface ParseResult<T> {
  ok: boolean;
  schemaGeneration: SchemaGeneration;
  data: T | null;
  warnings: ParseWarning[];
  error: string | null;
}

export type ParsedWarning = ParseWarning;

export type AssessmentContext = unknown;

export type CheckCategory = "spf" | "dkim" | "dmarc" | "mx" | "dnssec" | "tls" | "bimi" | "hygiene";

export type FindingStatus = "pass" | "fail" | "warn" | "info" | "skipped" | "error";

export interface Check {
  id: string;
  category: CheckCategory;
  severity: "critical" | "warn" | "info";
  title: string;
  rationale: string;
  remediation: string;
  run(ctx: AssessmentContext): Promise<Finding>;
}

export interface Finding {
  checkId: string;
  status: FindingStatus;
  observed: string | null;
  expected: string | null;
  detail: string | null;
}

export type ReportEvidence = RecordedReportEvidence | UnrecordedReportEvidence;

export interface RecordedReportEvidence {
  evidenceRecorded: true;
  reportId: number;
  objectKey: string;
  receivedAt: string;
  rawSize: number;
  sha256: string;
  detectedFormat: ReportType;
  schemaGeneration: string;
  warnings: readonly ParsedWarning[];
  authenticity: ReportAuthenticity;
}

export interface UnrecordedReportEvidence {
  evidenceRecorded: false;
  reportId: number;
  objectKey: string;
  receivedAt: string;
  detectedFormat: ReportType;
  schemaGeneration: string;
  reason: "predates-evidence-capture";
  rawSize: null;
  sha256: null;
  warnings: null;
  authenticity: null;
}

export interface ReportAuthenticity {
  envelopeFrom: string;
  spfAligned: boolean | null;
  dkimAligned: boolean | null;
  assessedAt: string | null;
  detail: string | null;
  provenance: ReportAuthenticationProvenance | null;
  confidenceScore: number | null;
  flagged: boolean | null;
  excludedFromAnalyticsByDefault: boolean | null;
  reasons: readonly ReportAuthenticityReason[] | null;
  override: ReportAuthenticityOverride | null;
}

export interface ReportAuthenticationProvenance {
  source: "arc-sealed-receipt" | "operator-upload";
  sourceEventId: string | null;
  observedAt: string;
}

export interface ReportAuthenticityReason {
  code: string;
  signal: "supporting" | "concerning" | "unknown";
  detail: string;
}

export interface ReportAuthenticityOverride {
  decision: "include" | "exclude";
  reason: string;
  actor: string;
  at: string;
  replayState: "not-required" | "pending" | "completed" | "failed";
}

export interface FailureReportRecord {
  reportId: number;
  feedbackType: string;
  authFailure: readonly string[];
  identityAlignment: string | null;
  deliveryResult: string | null;
  reportedDomain: string | null;
  sourceIp: string | null;
  arrivalDate: string | null;
  originalEnvelopeId: string | null;
  originalMailFromDomain: string | null;
  originalRcptToDomain: string | null;
  dkimDomain: string | null;
  dkimSelector: string | null;
  dkimIdentityDomain: string | null;
  spfDns: string | null;
  schemaGeneration: string;
}

export type MtaStsPolicyMode = "none" | "testing" | "enforce";

export interface MtaStsPolicyDocument {
  domain: string;
  policyId: string;
  mode: MtaStsPolicyMode;
  mxPatterns: readonly string[];
  maxAge: number;
  body: string;
}

/**
 * Durable scheduled-export shapes shared by processor generation and the
 * authenticated API/download surface. Email delivery names an existing alert
 * channel so there is one delivery seam rather than a second mail path.
 */
export type ExportScope =
  | {
      readonly kind: "policy-domain";
      readonly policyDomain: string;
    }
  | { readonly kind: "all-domains" };

export type ExportCadenceUnit = "day" | "week" | "month";

export interface ExportCadence {
  readonly unit: ExportCadenceUnit;
  readonly interval: number;
  readonly atUtc: string;
  readonly weekday?: number;
  readonly dayOfMonth?: number;
}

export interface ExportSchedule {
  readonly scheduleId: string;
  readonly tenantId: string;
  readonly scope: ExportScope;
  readonly cadence: ExportCadence;
  readonly anchorAt: string;
  readonly enabled: boolean;
  readonly lastCompletedPeriodEnd: string | null;
  readonly emailChannelId: string | null;
}

export interface ExportPeriod {
  readonly key: string;
  readonly start: string;
  readonly end: string;
}

export type ExportArtifactKind = "technical" | "stakeholder" | "csv" | "json";

export interface ExportArtifactDescriptor {
  readonly tenantId: string;
  readonly scheduleId: string;
  readonly periodKey: string;
  readonly kind: ExportArtifactKind;
  readonly filename: string;
  readonly contentType: string;
  readonly createdAt: string;
}

export interface StoredExportArtifact extends ExportArtifactDescriptor {
  readonly artifactId: string;
  readonly byteLength: number | null;
}

export type LeaseKind = "assessment" | "alert-evaluation" | "index-refresh" | "backfill";

export type RunOutcome = "complete" | "partial" | "failed";
export type AlertSeverity = "critical" | "warn" | "info";
export interface LeaseResult {
  acquired: boolean;
  leaseId: string | null;
  expiresAt: number;
}

export interface RunState {
  kind: LeaseKind;
  status: "idle" | "scheduled" | "running";
  leaseHolder: string | null;
  leaseExpiresAt: number | null;
  nextRunAt: number | null;
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  lastOutcome: RunOutcome | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
  cursor: string | null;
}

export interface ClaimResult {
  claimed: boolean;
  claimToken: string | null;
  suppressedUntil: number | null;
}

export interface EnqueueResult {
  enqueued: boolean;
  state: "queued" | "already-queued" | "running";
  scheduledFor: number | null;
}

export interface CoordinatorFailure {
  tenantId: string;
  kind: LeaseKind;
  errorCode: string;
  retryCount: number;
  cursor: string | null;
  occurredAt: string;
}

export interface ChunkResult {
  outcome: RunOutcome;
  cursor: string | null;
  errorCode: string | null;
}

export interface LeaseKindHandler {
  readonly kind: LeaseKind;
  runChunk(ctx: CoordinatorRunContext): Promise<ChunkResult>;
}

export interface CoordinatorRunContext {
  readonly triggeredAt?: Readonly<Record<string, number>>;
  readonly interruptedStartedAt?: number;
  tenantId: string;
  leaseId: string;
  cursor: string | null;
  deadlineAt: number;
}

export interface TenantScopedRow {
  tenant_id: string;
}

export interface MonitoredDomainRow extends TenantScopedRow {
  domain: string;
  added_at: string;
  /** Start of the current active DMARC aggregate-report expectation epoch. */
  report_expectation_started_at?: string | null;
  ingest_mode: string;
  report_token: string;
  is_active: 0 | 1;
  /**
   * Operator assertion introduced by migration 0019. Missing and null both
   * mean that sending intent has not been established.
   */
  intentionally_non_sending?: 0 | 1 | null;
}

export interface ReportRow extends TenantScopedRow {
  id: number;
  report_type: ReportType;
  reporter_org: string | null;
  reporter_email: string;
  external_report_id: string;
  policy_domain: string;
  period_start: number;
  period_end: number;
  r2_key: string;
  schema_generation: SchemaGeneration;
  received_at: string;
  record_count: number;
}

export interface SourceRow extends TenantScopedRow {
  ip: string;
  ptr: string | null;
  fcrdns_ok: 0 | 1 | null;
  asn: number | null;
  as_org: string | null;
  provider_key: string | null;
  classification: string | null;
  first_seen: string;
  last_seen: string;
}

export interface AssessmentFindingRow extends TenantScopedRow {
  assessment_run_id: number;
  check_id: string;
  status: FindingStatus;
  severity: "critical" | "warn" | "info";
  observed: string | null;
  expected: string | null;
  detail: string | null;
}

export type ExportRunState = "running" | "completed" | "failed";

export interface ExportArtifactRow extends TenantScopedRow {
  artifact_id: string;
  schedule_id: string;
  period_key: string;
  kind: ExportArtifactKind;
  r2_key: string;
  filename: string;
  content_type: string;
  byte_length: number | null;
  created_at: string;
}
