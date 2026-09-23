import { DEFAULT_EXPORT_CLAIM_TIMEOUT_MS, type ScheduledExportRepository } from "./persistence";
import { calculateDueExportPeriod } from "./cadence";
import { runDueExportOccurrence } from "./runner";
import type {
  RunDueExportsOptions,
  RunDueExportsResult,
  ScheduledExportDataSource,
  ScheduledExportDelivery,
} from "./types";

export interface ScheduledExportProcessorOptions
  extends Pick<RunDueExportsOptions, "source" | "delivery"> {
  readonly schedules: RunDueExportsOptions["schedules"] &
    Pick<ScheduledExportRepository, "listDueSchedules">;
  readonly artifacts: RunDueExportsOptions["artifacts"];
  readonly now?: Date;
  readonly maxClaims?: number;
}

export interface ScheduledExportProcessorResult {
  readonly tenants: number;
  readonly results: Readonly<Record<string, RunDueExportsResult>>;
  readonly skippedInvalid: number;
  readonly skippedNotDue: number;
  readonly failures: readonly {
    readonly tenantId: string;
    readonly detail: string;
  }[];
}

export const MAX_SCHEDULED_EXPORT_CANDIDATES = 16;
export const MAX_SCHEDULED_EXPORT_CLAIMS = 1;
export const MAX_SCHEDULED_EXPORT_ELAPSED_MS = 15_000;

/**
 * Select due occurrences directly from the bounded cross-tenant queue. The
 * runner keeps its per-tenant wrapper for API and test use; this scheduler
 * advances one selected occurrence at a time so tenant rank stays effective.
 */
export async function runScheduledExports(
  options: ScheduledExportProcessorOptions,
): Promise<ScheduledExportProcessorResult> {
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("export clock time is invalid");
  const maxClaims = options.maxClaims ?? MAX_SCHEDULED_EXPORT_CLAIMS;
  if (
    !Number.isSafeInteger(maxClaims) ||
    maxClaims < 1 ||
    maxClaims > MAX_SCHEDULED_EXPORT_CLAIMS
  ) {
    throw new Error("scheduled export claim limit is invalid");
  }

  const startedAt = performance.now();
  const nowAt = now.toISOString();
  const claimStaleBefore = new Date(now.getTime() - DEFAULT_EXPORT_CLAIM_TIMEOUT_MS).toISOString();
  const listing = await options.schedules.listDueSchedules(
    nowAt,
    claimStaleBefore,
    MAX_SCHEDULED_EXPORT_CANDIDATES,
  );
  const results: Record<string, RunDueExportsResult> = {};
  const failures: { tenantId: string; detail: string }[] = [];
  const seen = new Set<string>();
  let skippedInvalid = listing.skippedInvalid;
  let skippedNotDue = 0;
  let remainingClaims = maxClaims;

  for (const candidate of listing.schedules) {
    if (remainingClaims === 0 || performance.now() - startedAt > MAX_SCHEDULED_EXPORT_ELAPSED_MS) {
      break;
    }
    try {
      if (calculateDueExportPeriod(candidate, now) === null) {
        skippedNotDue += 1;
        continue;
      }
    } catch {
      skippedInvalid += 1;
      continue;
    }
    const tenantId = candidate.tenantId.trim();
    if (tenantId === "") {
      skippedInvalid += 1;
      continue;
    }
    seen.add(tenantId);
    try {
      const result = await runDueExportOccurrence(candidate, {
        tenantId,
        schedules: options.schedules,
        artifacts: options.artifacts,
        source: options.source,
        now,
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
      });
      const previous = results[tenantId];
      results[tenantId] = previous === undefined ? result : combineResults(previous, result);
      remainingClaims -= result.claimed;
    } catch (error) {
      failures.push({
        tenantId,
        detail: error instanceof Error ? error.message : "Scheduled export failed.",
      });
    }
  }

  return { tenants: seen.size, results, skippedInvalid, skippedNotDue, failures };
}

export function createScheduledExportProcessor(options: {
  readonly schedules: ScheduledExportRepository;
  readonly source: ScheduledExportDataSource;
  readonly delivery?: ScheduledExportDelivery;
}): {
  run(now?: Date): Promise<ScheduledExportProcessorResult>;
} {
  return {
    run(now) {
      return runScheduledExports({
        schedules: options.schedules,
        artifacts: options.schedules,
        source: options.source,
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        ...(now === undefined ? {} : { now }),
      });
    },
  };
}

function combineResults(
  previous: RunDueExportsResult,
  next: RunDueExportsResult,
): RunDueExportsResult {
  return {
    inspected: previous.inspected + next.inspected,
    claimed: previous.claimed + next.claimed,
    generated: previous.generated + next.generated,
    skipped: previous.skipped + next.skipped,
    failures: [...previous.failures, ...next.failures],
  };
}
