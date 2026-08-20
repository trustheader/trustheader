import type {
  ExportQuery,
  ExportRepository,
  ExportRow,
  FindingExportRow,
  ReportExportRow,
  SourceExportRow,
} from '../../api/export';

export type ExportScope =
  | {
      readonly kind: 'policy-domain';
      readonly policyDomain: string;
    }
  | { readonly kind: 'all-domains' };

export type ExportCadenceUnit = 'day' | 'week' | 'month';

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
  /** The first period boundary. It is also the cadence's calendar anchor. */
  readonly anchorAt: string;
  readonly enabled: boolean;
  /** The end boundary of the last period committed by the durable store. */
  readonly lastCompletedPeriodEnd: string | null;
}

export interface ExportPeriod {
  readonly key: string;
  readonly start: string;
  readonly end: string;
}

export interface DueExportPeriod {
  readonly period: ExportPeriod;
  readonly nextDueAt: string;
}

export type ExportDomainPosture =
  'healthy' | 'action-needed' | 'could-not-check' | 'stale' | 'unchecked';

export interface ExportTotals {
  readonly messageCount: number | null;
  readonly alignedMessageCount: number | null;
  readonly failedMessageCount: number | null;
  readonly reportCount: number | null;
  readonly domainsTotal: number;
  readonly domainsChecked: number;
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

export type ExportFindingStatus =
  'pass' | 'fail' | 'warn' | 'info' | 'skipped' | 'error';

export type ExportFindingSeverity = 'critical' | 'warn' | 'info';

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

export interface ExportSnapshot {
  readonly scope: ExportScope;
  readonly period: ExportPeriod;
  readonly generatedAt: string;
  readonly totals: ExportTotals;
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
export interface ScheduledExportDataSource extends Pick<
  ExportRepository,
  'streamExportRows'
> {
  loadSnapshot(
    tenantId: string,
    scope: ExportScope,
    period: ExportPeriod,
  ): Promise<ExportSnapshot>;
}

export interface ExportDataStreams {
  readonly reports: AsyncIterable<ReportExportRow>;
  readonly sources: AsyncIterable<SourceExportRow>;
  readonly findings: AsyncIterable<FindingExportRow>;
}

export type ExportArtifactKind = 'technical' | 'stakeholder' | 'csv' | 'json';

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

export interface DownloadableExportArtifact extends StoredExportArtifact {
  readonly body: ReadableStream<Uint8Array>;
}

export interface ExportArtifactStore {
  put(
    tenantId: string,
    descriptor: ExportArtifactDescriptor,
    body: ReadableStream<Uint8Array>,
  ): Promise<StoredExportArtifact>;
  get(
    tenantId: string,
    artifactId: string,
  ): Promise<DownloadableExportArtifact | null>;
}

export type ExportPeriodClaimState =
  'claimed' | 'already-running' | 'already-completed';

export interface ExportPeriodClaim {
  readonly state: ExportPeriodClaimState;
}

/**
 * Root wiring owns the durable implementation. `claimPeriod` must be backed
 * by a tenant-scoped uniqueness boundary over (schedule, period), not a
 * process-local set, because cron delivery is at-least-once.
 */
export interface ExportScheduleStore {
  listSchedules(tenantId: string): Promise<readonly ExportSchedule[]>;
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
    artifacts: readonly StoredExportArtifact[],
    completedAt: string,
  ): Promise<void>;
  failPeriod(
    tenantId: string,
    scheduleId: string,
    periodKey: string,
    failedAt: string,
    detail: string,
  ): Promise<void>;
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
  readonly artifacts: readonly GeneratedExportArtifact[];
}

export interface RunDueExportsOptions {
  readonly tenantId: string;
  readonly now?: Date;
  readonly schedules: ExportScheduleStore;
  readonly artifacts: ExportArtifactStore;
  readonly source: ScheduledExportDataSource;
}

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

export type { ExportQuery, ExportRow };
