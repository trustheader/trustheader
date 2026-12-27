import type {
  ExportRepository,
  ExportRow,
  FindingExportRow,
  ReportExportRow,
  SourceExportRow,
} from "../../api/export";

import type {
  ExportRunState,
  ExportArtifactDescriptor as SharedExportArtifactDescriptor,
  ExportArtifactKind as SharedExportArtifactKind,
  ExportCadence as SharedExportCadence,
  ExportPeriod as SharedExportPeriod,
  ExportSchedule as SharedExportSchedule,
  ExportScope as SharedExportScope,
  StoredExportArtifact as SharedStoredExportArtifact,
} from "../../shared/types";

/** These aliases intentionally point at the frozen shared export contract. */
export type ExportScope = SharedExportScope;
export type ExportCadence = SharedExportCadence;
/** Omission preserves the historical bundle of every format. */
export type ExportSchedule = SharedExportSchedule &
  Readonly<{ outputFormat?: SharedExportArtifactKind }>;
export type ExportPeriod = SharedExportPeriod;

export function isExportArtifactKind(value: unknown): value is SharedExportArtifactKind {
  return value === "technical" || value === "stakeholder" || value === "csv" || value === "json";
}

export type DueExportSchedule = ExportSchedule & Readonly<{ dueAt: string }>;

export function scheduledExportNotificationId(scheduleId: string, periodKey: string): string {
  return `scheduled-export:${scheduleId}:${periodKey}`;
}

export interface DueExportPeriod {
  readonly period: ExportPeriod;
  readonly nextDueAt: string;
}

export type ExportDomainPosture =
  "healthy" | "action-needed" | "could-not-check" | "stale" | "unchecked";

export interface ExportTotals {
  readonly messageCount: number | null;
  readonly alignedMessageCount: number | null;
  readonly failedMessageCount: number | null;
  /** A fraction from 0 through 1, or null when no conclusion is possible. */
  readonly alignedPassRate?: number | null;
  readonly reportCount: number | null;
  readonly domainsTotal: number;
  readonly domainsChecked: number;
}

/**
 * Counts included report records by the decision that admitted them. Default
 * inclusion is not a statement that a report passed authenticity checks.
 */
export interface ExportReportInclusion {
  readonly defaultIncludedReportCount: number;
  readonly operatorIncludedReportCount: number;
}

export interface ExportDomainSnapshot {
  readonly policyDomain: string;
  readonly posture: ExportDomainPosture;
  readonly messageCount: number | null;
  /** A fraction from 0 through 1, or null when no conclusion is possible. */
  readonly alignedPassRate: number | null;
  readonly reportCount: number | null;
  readonly assessmentScore: number | null;
  readonly assessmentGrade: string | null;
  readonly criticalFindings: number;
  readonly warningFindings: number;
  readonly detail: string | null;
}

export type ExportFindingStatus = "pass" | "fail" | "warn" | "info" | "skipped" | "error";

export type ExportFindingSeverity = "critical" | "warn" | "info";

export interface ExportFindingSummary {
  readonly policyDomain: string | null;
  readonly title: string;
  readonly status: ExportFindingStatus;
  readonly severity: ExportFindingSeverity;
  readonly detail: string | null;
}

export interface ExportChangeSummary {
  readonly policyDomain: string | null;
  readonly at: string;
  readonly description: string;
}

export interface ExportComplianceTrend {
  readonly direction: "improved" | "declined" | "unchanged" | "unavailable";
  readonly startScore: number | null;
  readonly endScore: number | null;
  readonly domainsCompared: number;
}

export interface ExportSourceSummary {
  readonly name: string;
  readonly messageCount: number;
  readonly alignedMessageCount: number;
  /** A fraction from 0 through 1, or null when no conclusion is possible. */
  readonly alignedPassRate?: number | null;
}

export interface ExportPreviousPeriodSummary {
  readonly period: ExportPeriod;
  readonly messageCount: number | null;
  /** A fraction from 0 through 1, or null when no conclusion is possible. */
  readonly alignedPassRate: number | null;
  readonly reportCount: number | null;
}

export interface ExportSnapshot {
  readonly scope: ExportScope;
  readonly period: ExportPeriod;
  readonly generatedAt: string;
  readonly totals: ExportTotals;
  readonly reportInclusion: ExportReportInclusion;
  readonly complianceTrend: ExportComplianceTrend;
  readonly previousPeriod: ExportPreviousPeriodSummary;
  readonly topSources: readonly ExportSourceSummary[];
  readonly domains: readonly ExportDomainSnapshot[];
  readonly findings: readonly ExportFindingSummary[];
  readonly changes: readonly ExportChangeSummary[];
}

/**
 * The existing API export repository is deliberately the row source for a
 * scheduled bundle. A root wiring pass supplies a snapshot provider beside
 * this already-lazy repository; this feature does not introduce another D1
 * query implementation.
 */
export interface ScheduledExportDataSource extends Pick<ExportRepository, "streamExportRows"> {
  loadSnapshot(
    tenantId: string,
    scope: ExportScope,
    period: ExportPeriod,
    previousPeriod?: ExportPeriod,
  ): Promise<ExportSnapshot>;
}

export interface ExportDataStreams {
  readonly reports: AsyncIterable<ReportExportRow>;
  readonly sources: AsyncIterable<SourceExportRow>;
  readonly findings: AsyncIterable<FindingExportRow>;
}

export type ExportArtifactDescriptor = SharedExportArtifactDescriptor;
export type StoredExportArtifact = SharedStoredExportArtifact;

export interface DownloadableExportArtifact extends StoredExportArtifact {
  readonly body: ReadableStream<Uint8Array>;
}

export interface ExportPageRequest<Cursor> {
  readonly limit: number;
  readonly after?: Cursor;
}

export interface ExportRunCursor {
  readonly periodEnd: string;
  readonly periodKey: string;
}

export interface ExportArtifactCursor {
  readonly createdAt: string;
  readonly artifactId: string;
}

export interface ExportArtifactStore {
  put(
    tenantId: string,
    descriptor: ExportArtifactDescriptor,
    body: ReadableStream<Uint8Array>,
    claimToken: string,
  ): Promise<StoredExportArtifact>;
  get(tenantId: string, artifactId: string): Promise<DownloadableExportArtifact | null>;
  list?(
    tenantId: string,
    scheduleId: string,
    periodKey?: string,
    page?: ExportPageRequest<ExportArtifactCursor>,
  ): Promise<readonly StoredExportArtifact[]>;
}

export type ExportPeriodClaim =
  | Readonly<{ state: "claimed"; claimToken: string }>
  | Readonly<{ state: "already-running" | "already-completed" }>;

export interface ExportRun {
  readonly tenantId: string;
  readonly scheduleId: string;
  readonly periodKey: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly state: ExportRunState;
  readonly claimedAt: string;
  readonly completedAt: string | null;
  readonly failedAt: string | null;
  readonly failureDetail: string | null;
}

/**
 * Root wiring owns the durable implementation. `claimPeriod` must be backed
 * by a tenant-scoped uniqueness boundary over (schedule, period), not a
 * process-local set, because cron delivery is at-least-once.
 */
export interface ExportScheduleStore {
  listSchedules(
    tenantId: string,
    page?: ExportPageRequest<string>,
  ): Promise<readonly ExportSchedule[]>;
  listSchedulesForProcessing?(
    tenantId: string,
    now: string,
    claimStaleBefore: string,
  ): Promise<readonly ExportSchedule[]>;
  claimPeriod(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    claimedAt: string,
  ): Promise<ExportPeriodClaim>;
  completePeriod(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    claimToken: string,
    artifacts: readonly StoredExportArtifact[],
    completedAt: string,
  ): Promise<void>;
  failPeriod(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    claimToken: string,
    failedAt: string,
    detail: string,
  ): Promise<void>;
  /** Records a delivery result without changing a successfully generated run. */
  recordDeliveryFailure?(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    failedAt: string,
    detail: string,
  ): Promise<void>;
  /**
   * Append a parentless notification attempt. The notification ID is the
   * stable scheduled-export run identity, never a synthetic alert event.
   */
  recordDeliveryAttempt?(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    attemptedAt: string,
    attempt: ScheduledExportDeliveryAttempt,
  ): Promise<void>;
}

export interface ScheduledExportDeliveryAttempt extends ExportDeliveryResult {
  readonly eventId: null;
  readonly digestId: null;
  readonly notificationId: string;
  readonly channelId: string;
  readonly attemptNumber: number;
}

export interface GeneratedExportArtifact {
  readonly descriptor: ExportArtifactDescriptor;
  /** Opens a fresh lazy body. A plan may be opened exactly once by the runner. */
  open(): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
}

export interface GeneratedExportPlan {
  readonly scheduleId: string;
  readonly tenantId: string;
  readonly period: ExportPeriod;
  readonly snapshot: ExportSnapshot;
  readonly artifacts: readonly GeneratedExportArtifact[];
}

export interface RunDueExportsOptions {
  readonly tenantId: string;
  readonly now?: Date;
  readonly maxClaims?: number;
  readonly schedules: ExportScheduleStore;
  readonly artifacts: ExportArtifactStore;
  readonly source: ScheduledExportDataSource;
  readonly delivery?: ScheduledExportDelivery;
}

export interface ScheduledExportDelivery {
  deliver(
    tenantId: string,
    schedule: ExportSchedule,
    period: ExportPeriod,
    artifacts: readonly StoredExportArtifact[],
    snapshot: ExportSnapshot,
  ): Promise<ExportDeliveryResult>;
}

export type ExportDeliveryResult = Readonly<{
  outcome: "delivered" | "retryable-failure" | "permanent-failure";
  statusCode: number | null;
  detail: string | null;
  destinationVersion?: number;
}>;

export interface RunDueExportsFailure {
  readonly scheduleId: string;
  readonly periodKey: string;
  readonly detail: string;
}

export interface RunDueExportsResult {
  readonly inspected: number;
  readonly claimed: number;
  readonly generated: number;
  readonly skipped: number;
  readonly failures: readonly RunDueExportsFailure[];
}

export type { ExportRow };
