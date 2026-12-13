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

export type SelectorKeyType = "rsa" | "ed25519" | "unknown";

export type SelectorState = "present" | "absent" | "unresolved" | "ambiguous";

export type SelectorDiscoverySource = "catalogue" | "observed-in-report" | "operator";

export interface SelectorEvidence {
  selector: string;
  state: SelectorState;
  answerCount: number;
  observedAt: string;
  keyType: SelectorKeyType;
  keyBits: number | null;
  isRevoked: boolean;
  isTestMode: boolean;
  flags: readonly string[];
  firstObservedAt: string | null;
  lastChangedAt: string | null;
  discoveredBy: SelectorDiscoverySource;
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
 * Hosted-policy lifecycle shared by the authenticated provisioning surface,
 * the public Host router, and scheduled certificate/quota reconciliation.
 * Provider status strings remain separate because they are evidence and must
 * not be collapsed into the product lifecycle state.
 */
export type HostedHostnameDesiredState = "active" | "deleted";

export type HostedHostnameLifecycleState =
  | "provisioning"
  | "pending"
  | "ready"
  | "conflict"
  | "blocked"
  | "moved"
  | "retiring"
  | "deleted"
  | "failed";

export type HostedHostnameValidationMethod = "delegated" | "http" | "txt" | "email";

export type HostedHostnameValidationPurpose = "ownership" | "certificate";

export interface HostedHostnameDnsValidationInstruction {
  readonly kind: "dns";
  readonly purpose: HostedHostnameValidationPurpose;
  readonly method: "delegated" | "txt";
  readonly recordType: "CNAME" | "TXT";
  readonly name: string;
  readonly value: string;
}

export interface HostedHostnameHttpValidationInstruction {
  readonly kind: "http";
  readonly purpose: HostedHostnameValidationPurpose;
  readonly method: "http";
  readonly url: string;
  readonly body: string;
}

export interface HostedHostnameEmailValidationInstruction {
  readonly kind: "email";
  readonly purpose: HostedHostnameValidationPurpose;
  readonly method: "email";
  readonly destination: string;
}

export type HostedHostnameValidationInstruction =
  | HostedHostnameDnsValidationInstruction
  | HostedHostnameHttpValidationInstruction
  | HostedHostnameEmailValidationInstruction;

export interface HostedCustomHostname {
  readonly tenantId: string;
  readonly policyDomain: string;
  readonly hostname: string;
  readonly providerId: string | null;
  readonly desiredState: HostedHostnameDesiredState;
  readonly lifecycleState: HostedHostnameLifecycleState;
  readonly validationMethod: HostedHostnameValidationMethod;
  readonly ownershipStatus: string | null;
  readonly sslStatus: string | null;
  readonly validationInstructions: readonly HostedHostnameValidationInstruction[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextPollAt: string | null;
  readonly lastError: string | null;
}

export type HostedPolicyHostnameResolution =
  | {
      readonly status: "ready";
      readonly tenantId: string;
      readonly policyDomain: string;
    }
  | { readonly status: "unknown" | "unprovisioned" | "retiring" }
  | { readonly status: "unavailable"; readonly detail: string };

export interface HostedHostnameQuotaSnapshot {
  readonly used: number;
  readonly included: number;
  readonly maximum: number;
  readonly additionalMonthlyUsd: number;
  readonly observedAt: string;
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
export type AlertDeliveryMode = "immediate" | "digest";
export type AlertChannelKind = "webhook" | "email" | "slack" | "teams";
export type AlertAttemptOutcome = "delivered" | "retryable-failure" | "permanent-failure";
export type AlertEventDeliveryState = "pending" | "delivered" | "digested" | "failed";
export type AlertChannelObligationState =
  "pending" | "delivered" | "permanently-failed" | "exhausted";
export type AlertDigestState = "open" | "pending" | "delivered" | "failed";

export interface AlertSuppression {
  startsAt: string;
  endsAt: string;
  domains?: readonly string[];
}

export interface AlertRuleConfigV1 {
  configVersion: 1;
  delivery: AlertDeliveryMode;
  scope: "all" | readonly string[];
  channelIds: readonly string[];
  threshold: number;
  evaluationIntervalSeconds: number;
  dedupeWindowSeconds: number;
  baselineWindowDays: number | null;
  comparisonWindowDays: number | null;
  suppressions: readonly AlertSuppression[];
  parameters: Readonly<Record<string, string | number | boolean>>;
}

export interface AlertChannelRecord {
  channelId: string;
  kind: AlertChannelKind;
  enabled: boolean;
  target: string;
  targetPreview: string;
  createdAt: string;
  lastAttemptAt: string | null;
  lastOutcome: AlertAttemptOutcome | null;
}

export interface AlertDeliveryAttempt {
  attemptId: string;
  eventId: number | null;
  digestId: string | null;
  channelId: string;
  attemptNumber: number;
  at: string;
  outcome: AlertAttemptOutcome;
  statusCode: number | null;
  detail: string | null;
}

export interface AlertChannelObligation {
  eventId: number;
  channelId: string;
  state: AlertChannelObligationState;
  attemptCount: number;
  resolvedAt: string | null;
}

export interface AlertHistoryEntry {
  eventId: number;
  ruleId: number;
  ruleType: string;
  eventKey: string | null;
  policyDomain: string | null;
  eventType: string;
  severity: AlertSeverity;
  detail: string | null;
  createdAt: string;
  deliveryState: AlertEventDeliveryState;
  obligations: readonly AlertChannelObligation[];
  attempts: readonly AlertDeliveryAttempt[];
}

export interface AlertDigestRecord {
  digestId: string;
  channelId: string;
  periodStart: string;
  periodEnd: string | null;
  eventIds: readonly number[];
  state: AlertDigestState;
  attemptCount: number;
  attempts: readonly AlertDeliveryAttempt[];
}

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

export interface AlertEvent {
  tenantId: string;
  alertRuleId: number;
  domain: string | null;
  eventType: string;
  severity: AlertSeverity;
  detail: string | null;
  eventKey: string | null;
  createdAt: string;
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
  tenantId: string;
  leaseId: string;
  cursor: string | null;
  deadlineAt: number;
}

export interface TenantScopedRow {
  tenant_id: string;
}

export interface TenantRow extends TenantScopedRow {
  name: string;
  created_at: string;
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

export interface DmarcRow extends TenantScopedRow {
  id: number;
  report_id: number;
  source_ip: string;
  count: number;
  disposition: string;
  dkim_evaluated: string;
  spf_evaluated: string;
  header_from: string;
  envelope_from: string | null;
  envelope_to: string | null;
}

export interface DmarcAuthDkimRow extends TenantScopedRow {
  dmarc_row_id: number;
  domain: string;
  selector: string | null;
  result: string;
  human_result: string | null;
}

export interface DmarcAuthSpfRow extends TenantScopedRow {
  dmarc_row_id: number;
  domain: string;
  scope: string;
  result: string;
}

export interface DmarcOverrideRow extends TenantScopedRow {
  dmarc_row_id: number;
  reason_type: string;
  comment: string | null;
}

export interface TlsrptPolicyRow extends TenantScopedRow {
  id: number;
  report_id: number;
  policy_type: string;
  policy_domain: string;
  mx_host: string | null;
  success_count: number;
  failure_count: number;
}

export interface TlsrptFailureRow extends TenantScopedRow {
  tlsrpt_policy_id: number;
  result_type: string;
  sending_mta_ip: string | null;
  receiving_mx_hostname: string | null;
  receiving_mx_helo: string | null;
  receiving_ip: string | null;
  failed_session_count: number;
  additional_information: string | null;
  failure_reason_code: string | null;
}

export interface DmarcFailureReportRow extends TenantScopedRow {
  report_id: number;
  feedback_type: string;
  auth_failure: string;
  identity_alignment: string | null;
  delivery_result: string | null;
  reported_domain: string | null;
  source_ip: string | null;
  arrival_date: string | null;
  original_envelope_id: string | null;
  original_mail_from_domain: string | null;
  original_rcpt_to_domain: string | null;
  dkim_domain: string | null;
  dkim_selector: string | null;
  dkim_identity_domain: string | null;
  spf_dns: string | null;
  schema_generation: string;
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

export interface AssessmentRunRow extends TenantScopedRow {
  id: number;
  domain: string;
  started_at: string;
  finished_at: string | null;
  score: number | null;
  grade: string | null;
  kind: string | null;
  outcome: RunOutcome | null;
  error_code: string | null;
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

export interface MtaStsPolicyRow extends TenantScopedRow {
  domain: string;
  policy_id: string;
  mode: MtaStsPolicyMode;
  mx_patterns: string;
  max_age: number;
  published_at: string;
}

export interface MtaStsPolicyVersionRow extends TenantScopedRow {
  id: number;
  domain: string;
  policy_id: string;
  mode: MtaStsPolicyMode;
  mx_patterns: string;
  max_age: number;
  body: string;
  created_at: string;
  published_at: string | null;
}

export interface HostedCustomHostnameRow extends TenantScopedRow {
  policy_domain: string;
  hostname: string;
  provider_id: string | null;
  desired_state: HostedHostnameDesiredState;
  lifecycle_state: HostedHostnameLifecycleState;
  validation_method: HostedHostnameValidationMethod;
  ownership_status: string | null;
  ssl_status: string | null;
  validation_instructions_json: string;
  created_at: string;
  updated_at: string;
  next_poll_at: string | null;
  last_error: string | null;
}

export interface ExportScheduleRow extends TenantScopedRow {
  schedule_id: string;
  scope_kind: ExportScope["kind"];
  policy_domain: string | null;
  cadence_unit: ExportCadenceUnit;
  cadence_interval: number;
  at_utc: string;
  weekday: number | null;
  day_of_month: number | null;
  anchor_at: string;
  enabled: 0 | 1;
  last_completed_period_end: string | null;
  email_channel_id: string | null;
  created_at: string;
  updated_at: string;
}

export type ExportRunState = "running" | "completed" | "failed";

export interface ExportRunRow extends TenantScopedRow {
  schedule_id: string;
  period_key: string;
  period_start: string;
  period_end: string;
  state: ExportRunState;
  claimed_at: string;
  completed_at: string | null;
  failed_at: string | null;
  failure_detail: string | null;
}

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

export interface SourceLabelRow extends TenantScopedRow {
  source_ip: string;
  label: string;
  note: string | null;
  is_approved: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface AlertRuleRow extends TenantScopedRow {
  id: number;
  rule_type: string;
  config_json: string;
  is_enabled: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface AlertEventRow extends TenantScopedRow {
  id: number;
  alert_rule_id: number;
  domain: string | null;
  event_type: string;
  severity: "critical" | "warn" | "info";
  detail: string | null;
  created_at: string;
  delivered_at: string | null;
  event_key?: string | null;
}
