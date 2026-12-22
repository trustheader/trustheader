import {
  type ExportRow,
  type FindingExportRow,
  MAX_EXPORT_LIMIT,
  type ReportExportRow,
  type SourceExportRow,
} from "../../api/export";
import {
  calculateDueExportPeriod,
  canonicalExportPeriod,
  previousExportPeriod,
  validateExportSchedule,
} from "./cadence";
import { renderStakeholderSummary, renderTechnicalReport } from "./formats";
import { createCsvBundleStream, createJsonBundleStream } from "./streaming";
import { DEFAULT_EXPORT_CLAIM_TIMEOUT_MS } from "./persistence";
import type {
  ExportArtifactDescriptor,
  ExportDataStreams,
  ExportPeriod,
  ExportSchedule,
  ExportScope,
  ExportSnapshot,
  GeneratedExportArtifact,
  GeneratedExportPlan,
  RunDueExportsOptions,
  RunDueExportsResult,
  ScheduledExportDelivery,
  StoredExportArtifact,
} from "./types";
import { scheduledExportNotificationId } from "./types";

const REPORT_CONTENT_TYPE = "text/markdown; charset=utf-8";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export async function runDueExportSchedules(
  options: RunDueExportsOptions,
): Promise<RunDueExportsResult> {
  const tenantId = requiredTenant(options.tenantId);
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("export clock time is invalid");
  const maxClaims = options.maxClaims ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxClaims) || maxClaims < 1) {
    throw new Error("export claim limit is invalid");
  }

  const claimStaleBefore = new Date(now.getTime() - DEFAULT_EXPORT_CLAIM_TIMEOUT_MS).toISOString();
  const schedules = await (options.schedules.listSchedulesForProcessing?.(
    tenantId,
    now.toISOString(),
    claimStaleBefore,
  ) ?? options.schedules.listSchedules(tenantId));
  let inspected = 0;
  let claimed = 0;
  let generated = 0;
  let skipped = 0;
  const failures: {
    readonly scheduleId: string;
    readonly periodKey: string;
    readonly detail: string;
  }[] = [];

  for (const candidate of schedules) {
    if (claimed >= maxClaims) break;
    const result = await runDueExportOccurrence(candidate, options);
    inspected += result.inspected;
    claimed += result.claimed;
    generated += result.generated;
    skipped += result.skipped;
    failures.push(...result.failures);
  }

  return {
    inspected,
    claimed,
    generated,
    skipped,
    failures,
  };
}

export async function runDueExportOccurrence(
  candidate: ExportSchedule,
  options: RunDueExportsOptions,
): Promise<RunDueExportsResult> {
  const tenantId = requiredTenant(options.tenantId);
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("export clock time is invalid");
  let schedule: ExportSchedule;
  try {
    schedule = validateExportSchedule(candidate);
    if (schedule.tenantId !== tenantId) {
      throw new Error("export schedule crossed its tenant boundary");
    }
  } catch (error) {
    return {
      inspected: 1,
      claimed: 0,
      generated: 0,
      skipped: 0,
      failures: [
        {
          scheduleId: candidate.scheduleId,
          periodKey: "invalid",
          detail: errorMessage(error),
        },
      ],
    };
  }
  const due = calculateDueExportPeriod(schedule, now);
  if (due === null) {
    return { inspected: 1, claimed: 0, generated: 0, skipped: 1, failures: [] };
  }

  let claim;
  try {
    claim = await options.schedules.claimPeriod(
      tenantId,
      schedule.scheduleId,
      due.period.key,
      now.toISOString(),
    );
  } catch (error) {
    return {
      inspected: 1,
      claimed: 0,
      generated: 0,
      skipped: 0,
      failures: [
        {
          scheduleId: schedule.scheduleId,
          periodKey: due.period.key,
          detail: errorMessage(error),
        },
      ],
    };
  }
  if (claim.state !== "claimed") {
    return { inspected: 1, claimed: 0, generated: 0, skipped: 1, failures: [] };
  }

  let stored: StoredExportArtifact[];
  let snapshot: ExportSnapshot;
  try {
    const plan = await createGeneratedExportPlan({
      schedule,
      period: due.period,
      source: options.source,
      createdAt: now.toISOString(),
    });
    snapshot = plan.snapshot;
    stored = [];
    for (const artifact of plan.artifacts) {
      stored.push(
        await options.artifacts.put(
          tenantId,
          artifact.descriptor,
          await artifact.open(),
          claim.claimToken,
        ),
      );
    }
    await options.schedules.completePeriod(
      tenantId,
      schedule.scheduleId,
      due.period.key,
      claim.claimToken,
      stored,
      now.toISOString(),
    );
  } catch (error) {
    const detail = errorMessage(error);
    const failures: RunDueExportsResult["failures"][number][] = [
      { scheduleId: schedule.scheduleId, periodKey: due.period.key, detail },
    ];
    try {
      await options.schedules.failPeriod(
        tenantId,
        schedule.scheduleId,
        due.period.key,
        claim.claimToken,
        now.toISOString(),
        detail,
      );
    } catch (failureError) {
      failures.push({
        scheduleId: schedule.scheduleId,
        periodKey: due.period.key,
        detail: `failed to record export failure: ${errorMessage(failureError)}`,
      });
    }
    return { inspected: 1, claimed: 1, generated: 0, skipped: 0, failures };
  }

  const failures: RunDueExportsResult["failures"][number][] = [];
  if (schedule.emailChannelId !== null) {
    const deliveryFailure = await deliverCompletedExport(
      options,
      tenantId,
      schedule,
      due.period,
      stored,
      snapshot,
      now.toISOString(),
    );
    if (deliveryFailure !== null) {
      failures.push({
        scheduleId: schedule.scheduleId,
        periodKey: due.period.key,
        detail: `email: ${deliveryFailure}`,
      });
    }
  }
  return { inspected: 1, claimed: 1, generated: 1, skipped: 0, failures };
}

async function deliverCompletedExport(
  options: RunDueExportsOptions,
  tenantId: string,
  schedule: ExportSchedule,
  period: ExportPeriod,
  artifacts: readonly StoredExportArtifact[],
  snapshot: ExportSnapshot,
  attemptedAt: string,
): Promise<string | null> {
  const channelId = schedule.emailChannelId;
  if (channelId === null) return "Scheduled export email delivery channel is not configured.";
  const delivery = await deliverScheduledExport(
    options.delivery,
    tenantId,
    schedule,
    period,
    artifacts,
    snapshot,
  );
  const notificationId = scheduledExportNotificationId(schedule.scheduleId, period.key);
  const attempt = {
    eventId: null,
    digestId: null,
    notificationId,
    channelId,
    attemptNumber: 1,
    ...delivery,
  } as const;
  if (options.schedules.recordDeliveryAttempt === undefined) {
    return recordExportDeliveryFailure(
      options,
      tenantId,
      schedule,
      period,
      attemptedAt,
      "Scheduled export delivery attempt recorder is not configured.",
    );
  }
  try {
    await options.schedules.recordDeliveryAttempt(
      tenantId,
      schedule.scheduleId,
      period.key,
      attemptedAt,
      attempt,
    );
  } catch {
    return recordExportDeliveryFailure(
      options,
      tenantId,
      schedule,
      period,
      attemptedAt,
      "Scheduled export delivery attempt could not be recorded.",
    );
  }
  if (delivery.outcome === "delivered") return null;
  return recordExportDeliveryFailure(
    options,
    tenantId,
    schedule,
    period,
    attemptedAt,
    persistedDeliveryFailureDetail(delivery),
  );
}

async function recordExportDeliveryFailure(
  options: RunDueExportsOptions,
  tenantId: string,
  schedule: ExportSchedule,
  period: ExportPeriod,
  attemptedAt: string,
  detail: string,
): Promise<string> {
  if (options.schedules.recordDeliveryFailure !== undefined) {
    try {
      await options.schedules.recordDeliveryFailure(
        tenantId,
        schedule.scheduleId,
        period.key,
        attemptedAt,
        detail,
      );
    } catch {
      return "Scheduled export delivery failed and its run outcome could not be recorded.";
    }
  }
  return detail;
}

function persistedDeliveryFailureDetail(delivery: {
  readonly outcome: "delivered" | "retryable-failure" | "permanent-failure";
  readonly statusCode: number | null;
}): string {
  if (delivery.outcome === "delivered") {
    throw new Error("delivered scheduled export has no delivery failure detail");
  }
  if (delivery.statusCode !== null) {
    return `Scheduled export delivery failed with HTTP ${String(delivery.statusCode)}.`;
  }
  return delivery.outcome === "permanent-failure"
    ? "Scheduled export delivery failed permanently."
    : "Scheduled export delivery failed and may be retried.";
}

async function deliverScheduledExport(
  delivery: ScheduledExportDelivery | undefined,
  tenantId: string,
  schedule: ExportSchedule,
  period: ExportPeriod,
  artifacts: readonly StoredExportArtifact[],
  snapshot: ExportSnapshot,
): Promise<{
  readonly outcome: "delivered" | "retryable-failure" | "permanent-failure";
  readonly statusCode: number | null;
  readonly detail: string | null;
}> {
  if (delivery === undefined) {
    return {
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Scheduled export email delivery is not configured.",
    };
  }
  try {
    return await delivery.deliver(tenantId, schedule, period, artifacts, snapshot);
  } catch {
    return {
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Scheduled export email delivery failed.",
    };
  }
}

export async function createGeneratedExportPlan(options: {
  readonly schedule: ExportSchedule;
  readonly period: ExportPeriod;
  readonly source: RunDueExportsOptions["source"];
  readonly createdAt: string;
}): Promise<GeneratedExportPlan> {
  const schedule = validateExportSchedule(options.schedule);
  const period = canonicalExportPeriod(options.period);
  if (schedule.tenantId.trim() === "") throw new Error("export schedule tenant ID is invalid");

  const snapshot = await options.source.loadSnapshot(
    schedule.tenantId,
    schedule.scope,
    period,
    previousExportPeriod(schedule, period),
  );
  if (snapshot.period.key !== period.key) {
    throw new Error("scheduled export snapshot period does not match claim");
  }
  const formats = {
    technical: () =>
      staticArtifact(
        schedule,
        period,
        "technical",
        `scheduled-technical-${periodStamp(period)}.md`,
        REPORT_CONTENT_TYPE,
        () => textStream(renderTechnicalReport(snapshot)),
        options.createdAt,
      ),
    stakeholder: () =>
      staticArtifact(
        schedule,
        period,
        "stakeholder",
        `scheduled-summary-${periodStamp(period)}.html`,
        HTML_CONTENT_TYPE,
        () => textStream(renderStakeholderSummary(snapshot)),
        options.createdAt,
      ),
    csv: () => ({
      descriptor: descriptor(
        schedule,
        period,
        "csv",
        `scheduled-data-${periodStamp(period)}.csv`,
        CSV_CONTENT_TYPE,
        options.createdAt,
      ),
      async open() {
        return createCsvBundleStream(
          await dataStreams(options.source, schedule.tenantId, schedule.scope, period),
          snapshot.reportInclusion,
        );
      },
    }),
    json: () => ({
      descriptor: descriptor(
        schedule,
        period,
        "json",
        `scheduled-data-${periodStamp(period)}.json`,
        JSON_CONTENT_TYPE,
        options.createdAt,
      ),
      async open() {
        return createJsonBundleStream(
          await dataStreams(options.source, schedule.tenantId, schedule.scope, period),
          snapshot.reportInclusion,
        );
      },
    }),
  };
  return {
    scheduleId: schedule.scheduleId,
    tenantId: schedule.tenantId,
    period,
    snapshot,
    artifacts:
      schedule.outputFormat === undefined
        ? Object.values(formats).map((plan) => plan())
        : [formats[schedule.outputFormat]()],
  };
}

async function dataStreams(
  source: RunDueExportsOptions["source"],
  tenantId: string,
  scope: ExportScope,
  period: ExportPeriod,
): Promise<ExportDataStreams> {
  const policyDomain = scope.kind === "policy-domain" ? scope.policyDomain : undefined;
  const filters = {
    from: period.start,
    // The existing export seam treats an instant upper bound as inclusive;
    // subtract one millisecond to retain this feature's half-open period.
    to: previousInstant(period.end),
    ...(policyDomain === undefined ? {} : { policyDomain }),
  };
  const reports = await source.streamExportRows(tenantId, {
    resource: "reports",
    format: "json",
    limit: MAX_EXPORT_LIMIT,
    ...filters,
  });
  const sources = await source.streamExportRows(tenantId, {
    resource: "sources",
    format: "json",
    limit: MAX_EXPORT_LIMIT,
    ...filters,
  });
  const findings = await source.streamExportRows(tenantId, {
    resource: "findings",
    format: "json",
    limit: MAX_EXPORT_LIMIT,
    ...filters,
  });
  return {
    reports: reportRows(reports),
    sources: sourceRows(sources),
    findings: findingRows(findings),
  };
}

async function* reportRows(rows: AsyncIterable<ExportRow>): AsyncIterable<ReportExportRow> {
  for await (const row of rows) {
    if (!("report_type" in row)) {
      throw new Error("Scheduled report row does not match reports query");
    }
    yield {
      id: row.id,
      report_type: row.report_type,
      reporter_org: row.reporter_org,
      reporter_email: row.reporter_email,
      external_report_id: row.external_report_id,
      policy_domain: row.policy_domain,
      period_start: row.period_start,
      period_end: row.period_end,
      r2_key: row.r2_key,
      schema_generation: row.schema_generation,
      received_at: row.received_at,
      record_count: row.record_count,
    };
  }
}

async function* sourceRows(rows: AsyncIterable<ExportRow>): AsyncIterable<SourceExportRow> {
  for await (const row of rows) {
    if (!("ip" in row)) {
      throw new Error("Scheduled source row does not match sources query");
    }
    yield {
      ip: row.ip,
      ptr: row.ptr,
      fcrdns_ok: row.fcrdns_ok,
      asn: row.asn,
      as_org: row.as_org,
      provider_key: row.provider_key,
      classification: row.classification,
      first_seen: row.first_seen,
      last_seen: row.last_seen,
    };
  }
}

async function* findingRows(rows: AsyncIterable<ExportRow>): AsyncIterable<FindingExportRow> {
  for await (const row of rows) {
    if (!("assessment_run_id" in row)) {
      throw new Error("Scheduled finding row does not match findings query");
    }
    yield {
      assessment_run_id: row.assessment_run_id,
      check_id: row.check_id,
      status: row.status,
      severity: row.severity,
      observed: row.observed,
      expected: row.expected,
      detail: row.detail,
    };
  }
}

function staticArtifact(
  schedule: ExportSchedule,
  period: ExportPeriod,
  kind: "technical" | "stakeholder",
  filename: string,
  contentType: string,
  openBody: () => ReadableStream<Uint8Array>,
  createdAt: string,
): GeneratedExportArtifact {
  return {
    descriptor: descriptor(schedule, period, kind, filename, contentType, createdAt),
    open() {
      return openBody();
    },
  };
}

function descriptor(
  schedule: ExportSchedule,
  period: ExportPeriod,
  kind: "technical" | "stakeholder" | "csv" | "json",
  filename: string,
  contentType: string,
  createdAt: string,
): ExportArtifactDescriptor {
  return {
    tenantId: schedule.tenantId,
    scheduleId: schedule.scheduleId,
    periodKey: period.key,
    kind,
    filename,
    contentType,
    createdAt,
  };
}

function textStream(value: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function periodStamp(period: ExportPeriod): string {
  return period.end.slice(0, 10);
}

function previousInstant(value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    throw new Error("scheduled export period end is invalid");
  }
  return new Date(milliseconds - 1).toISOString();
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("export tenant ID is invalid");
  return tenant;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "scheduled export failed";
}
