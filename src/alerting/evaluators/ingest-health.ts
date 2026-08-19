import type {
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from '../evaluation';
import type { TriageDatabase } from '../../storage/triage';

export interface IngestHealthVolume {
  readonly baselineCount: number;
  readonly comparisonCount: number;
}

export interface IngestHealthVolumeProvider {
  measure(input: {
    readonly tenantId: string;
    readonly baselineStartsAt: string;
    readonly comparisonStartsAt: string;
    readonly endsAt: string;
  }): Promise<IngestHealthVolume>;
}

export interface IngestHealthEvaluatorOptions {
  readonly defaultBaselineWindowDays?: number;
  readonly defaultComparisonWindowDays?: number;
  readonly defaultSpikeMultiplier?: number;
  readonly minimumBaselineWindowDays?: number;
}

export function createIngestHealthEvaluator(
  provider: IngestHealthVolumeProvider,
  options: IngestHealthEvaluatorOptions = {},
): AlertRuleEvaluatorV1 {
  const defaultBaselineWindowDays = positiveInteger(
    options.defaultBaselineWindowDays ?? 7,
    'default baseline window',
  );
  const defaultComparisonWindowDays = positiveInteger(
    options.defaultComparisonWindowDays ?? 1,
    'default comparison window',
  );
  const defaultSpikeMultiplier = finiteAtLeastOne(
    options.defaultSpikeMultiplier ?? 2,
    'default spike multiplier',
  );
  const minimumBaselineWindowDays = positiveInteger(
    options.minimumBaselineWindowDays ?? 3,
    'minimum baseline window',
  );
  return {
    ruleType: 'ingest-pipeline-health',
    scopeKind: 'tenant',
    async evaluate(context: AlertRuleEvaluationContext) {
      if (context.policyDomain !== null) {
        throw new Error('ingest health evaluation must be tenant-wide');
      }
      const baselineDays =
        context.config.baselineWindowDays ?? defaultBaselineWindowDays;
      const comparisonDays =
        context.config.comparisonWindowDays ?? defaultComparisonWindowDays;
      if (baselineDays < minimumBaselineWindowDays || comparisonDays < 1) {
        return null;
      }
      const spikeMultiplier = parameterMultiplier(
        context.config.parameters.spikeMultiplier,
        defaultSpikeMultiplier,
      );
      const comparisonStartsAt = daysBefore(context.now, comparisonDays);
      const baselineStartsAt = daysBefore(
        context.now,
        baselineDays + comparisonDays,
      );
      const volume = await provider.measure({
        tenantId: context.tenantId,
        baselineStartsAt: baselineStartsAt.toISOString(),
        comparisonStartsAt: comparisonStartsAt.toISOString(),
        endsAt: context.now.toISOString(),
      });
      validCount(volume.baselineCount, 'baseline');
      validCount(volume.comparisonCount, 'comparison');
      const baselineDaily = volume.baselineCount / baselineDays;
      const comparisonDaily = volume.comparisonCount / comparisonDays;
      if (
        volume.comparisonCount < context.config.threshold ||
        comparisonDaily < baselineDaily * spikeMultiplier ||
        comparisonDaily === 0
      ) {
        return null;
      }
      return {
        value: volume.comparisonCount,
        eventType: 'unknown-payload-volume-spike',
        severity: context.rule.severity,
        detail: JSON.stringify({
          baselineCount: volume.baselineCount,
          baselineWindowDays: baselineDays,
          comparisonCount: volume.comparisonCount,
          comparisonWindowDays: comparisonDays,
          spikeMultiplier,
        }),
      };
    },
  };
}

export function createD1IngestHealthVolumeProvider(
  database: Pick<TriageDatabase, 'first'>,
): IngestHealthVolumeProvider {
  return {
    async measure(input) {
      if (input.tenantId.trim() === '') {
        throw new Error('tenantId must not be empty');
      }
      const row = await database.first<{
        baseline_count: number;
        comparison_count: number;
      }>({
        sql: `WITH input (
          tenant_id, baseline_starts_at, comparison_starts_at, ends_at
        ) AS (VALUES (?, ?, ?, ?))
        SELECT
          COALESCE(SUM(CASE
            WHEN first_seen_at >= (SELECT baseline_starts_at FROM input)
              AND first_seen_at < (SELECT comparison_starts_at FROM input)
            THEN 1 ELSE 0
          END), 0) AS baseline_count,
          COALESCE(SUM(CASE
            WHEN first_seen_at >= (SELECT comparison_starts_at FROM input)
              AND first_seen_at < (SELECT ends_at FROM input)
            THEN 1 ELSE 0
          END), 0) AS comparison_count
        FROM ingest_triage
        WHERE tenant_id = (SELECT tenant_id FROM input)
          AND kind IN ('unknown', 'malformed')`,
        params: [
          input.tenantId,
          input.baselineStartsAt,
          input.comparisonStartsAt,
          input.endsAt,
        ],
      });
      const baselineCount = row?.baseline_count ?? 0;
      const comparisonCount = row?.comparison_count ?? 0;
      validCount(baselineCount, 'baseline');
      validCount(comparisonCount, 'comparison');
      return { baselineCount, comparisonCount };
    },
  };
}

const DAY_MS = 86_400_000;

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

function parameterMultiplier(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  return finiteAtLeastOne(value, 'spikeMultiplier');
}

function finiteAtLeastOne(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new Error(`${name} must be a finite number of at least one`);
  }
  return value;
}

function positiveInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value as number;
}

function validCount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} unknown payload count is invalid`);
  }
}
