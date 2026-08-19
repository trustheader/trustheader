export type ReportType =
  'dmarc-aggregate' | 'dmarc-failure' | 'tlsrpt' | 'unknown';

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
}

export type SchemaGeneration = 'rfc7489' | 'rfc9990' | 'rfc8460';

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

export type AssessmentContext = unknown;

export type CheckCategory =
  | 'spf'
  | 'dkim'
  | 'dmarc'
  | 'mx'
  | 'dnssec'
  | 'tls'
  | 'bimi'
  | 'arc'
  | 'hygiene';

export type FindingStatus =
  'pass' | 'fail' | 'warn' | 'info' | 'skipped' | 'error';

export interface Check {
  id: string;
  category: CheckCategory;
  severity: 'critical' | 'warn' | 'info';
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

export type LeaseKind =
  'assessment' | 'alert-evaluation' | 'index-refresh' | 'backfill';

export type RunOutcome = 'complete' | 'partial' | 'failed';
export type AlertSeverity = 'critical' | 'warn' | 'info';

export interface LeaseResult {
  acquired: boolean;
  leaseId: string | null;
  expiresAt: number;
}

export interface RunState {
  kind: LeaseKind;
  status: 'idle' | 'scheduled' | 'running';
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
  state: 'queued' | 'already-queued' | 'running';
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
  ingest_mode: string;
  report_token: string;
  is_active: 0 | 1;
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
  severity: 'critical' | 'warn' | 'info';
  observed: string | null;
  expected: string | null;
  detail: string | null;
}

export interface MtaStsPolicyRow extends TenantScopedRow {
  domain: string;
  policy_id: string;
  mode: string;
  mx_patterns: string;
  max_age: number;
  published_at: string;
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
  severity: 'critical' | 'warn' | 'info';
  detail: string | null;
  created_at: string;
  delivered_at: string | null;
  event_key?: string | null;
}
