import type {
  ExportPersistenceDatabase,
  ScheduledExportRepository,
} from './persistence';
import { runDueExportSchedules } from './runner';
import type {
  RunDueExportsOptions,
  RunDueExportsResult,
  ScheduledExportDataSource,
  ScheduledExportDelivery,
} from './types';

export interface ScheduledExportProcessorOptions extends Pick<
  RunDueExportsOptions,
  'source' | 'delivery'
> {
  readonly listTenantIds: () => Promise<readonly string[]>;
  readonly schedules: RunDueExportsOptions['schedules'];
  readonly artifacts: RunDueExportsOptions['artifacts'];
  readonly now?: Date;
}

export interface ScheduledExportProcessorResult {
  readonly tenants: number;
  readonly results: Readonly<Record<string, RunDueExportsResult>>;
  readonly failures: readonly {
    readonly tenantId: string;
    readonly detail: string;
  }[];
}

/**
 * Mount this function from the existing processor cron. It deliberately does
 * not create another timer: the processor owns cadence, while D1 owns each
 * schedule's durable claim and period history.
 */
export async function runScheduledExports(
  options: ScheduledExportProcessorOptions,
): Promise<ScheduledExportProcessorResult> {
  const tenantIds = await options.listTenantIds();
  const results: Record<string, RunDueExportsResult> = {};
  const failures: { tenantId: string; detail: string }[] = [];
  const seen = new Set<string>();

  for (const rawTenantId of tenantIds) {
    const tenantId = rawTenantId.trim();
    if (tenantId === '' || seen.has(tenantId)) continue;
    seen.add(tenantId);
    try {
      results[tenantId] = await runDueExportSchedules({
        tenantId,
        schedules: options.schedules,
        artifacts: options.artifacts,
        source: options.source,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.delivery === undefined
          ? {}
          : { delivery: options.delivery }),
      });
    } catch (error) {
      failures.push({
        tenantId,
        detail:
          error instanceof Error ? error.message : 'Scheduled export failed.',
      });
    }
  }

  return { tenants: seen.size, results, failures };
}

export function createScheduledExportProcessor(options: {
  readonly listTenantIds: () => Promise<readonly string[]>;
  readonly schedules: ScheduledExportRepository;
  readonly source: ScheduledExportDataSource;
  readonly delivery?: ScheduledExportDelivery;
}): {
  run(now?: Date): Promise<ScheduledExportProcessorResult>;
} {
  return {
    run(now) {
      return runScheduledExports({
        listTenantIds: options.listTenantIds,
        schedules: options.schedules,
        artifacts: options.schedules,
        source: options.source,
        ...(options.delivery === undefined
          ? {}
          : { delivery: options.delivery }),
        ...(now === undefined ? {} : { now }),
      });
    },
  };
}

export function createD1ExportTenantLister(
  database: ExportPersistenceDatabase,
): () => Promise<readonly string[]> {
  return async () => {
    const rows = await database.all({
      sql: 'SELECT tenant_id FROM tenant ORDER BY tenant_id LIMIT ?1',
      params: [1_000],
    });
    return rows.flatMap((row) =>
      typeof row.tenant_id === 'string' && row.tenant_id.trim() !== ''
        ? [row.tenant_id]
        : [],
    );
  };
}
