import { describe, expect, it, vi } from 'vitest';

import {
  createD1IngestHealthVolumeProvider,
  createIngestHealthEvaluator,
  type IngestHealthVolumeProvider,
} from '../../../src/alerting/evaluators/ingest-health';
import type { AlertRuleEvaluationContext } from '../../../src/alerting/evaluation';
import type { TriageSqlCommand } from '../../../src/storage/triage';

const now = new Date('2026-08-19T12:00:00.000Z');

describe('ingest health evaluator', () => {
  it('reports a tenant-wide spike over the normalized baseline', async () => {
    const provider = volumeProvider({ baselineCount: 7, comparisonCount: 3 });
    const evaluator = createIngestHealthEvaluator(provider);

    const signal = await evaluator.evaluate(context());

    expect(evaluator.scopeKind).toBe('tenant');
    expect(signal).toMatchObject({
      value: 3,
      eventType: 'unknown-payload-volume-spike',
      severity: 'critical',
    });
    expect(provider.measure).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      baselineStartsAt: '2026-08-11T12:00:00.000Z',
      comparisonStartsAt: '2026-08-18T12:00:00.000Z',
      endsAt: now.toISOString(),
    });
    expect(signal?.detail).not.toBeNull();
    expect(signal?.detail?.length).toBeLessThan(256);
    expect(JSON.parse(signal?.detail ?? '')).toEqual({
      baselineCount: 7,
      baselineWindowDays: 7,
      comparisonCount: 3,
      comparisonWindowDays: 1,
      spikeMultiplier: 2,
    });
  });

  it('does not report normal variation', async () => {
    const provider = volumeProvider({ baselineCount: 14, comparisonCount: 1 });
    const evaluator = createIngestHealthEvaluator(provider);

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it('honours the rule threshold and a configured spike multiplier', async () => {
    const provider = volumeProvider({ baselineCount: 7, comparisonCount: 3 });
    const evaluator = createIngestHealthEvaluator(provider);

    await expect(
      evaluator.evaluate(context({ threshold: 4 })),
    ).resolves.toBeNull();
    await expect(
      evaluator.evaluate(
        context({
          threshold: 1,
          parameters: { spikeMultiplier: 4 },
        }),
      ),
    ).resolves.toBeNull();
  });

  it.each([0, 2])(
    'skips a missing or insufficient %i-day baseline',
    async (baselineWindowDays) => {
      const provider = volumeProvider({ baselineCount: 0, comparisonCount: 5 });
      const evaluator = createIngestHealthEvaluator(provider);

      await expect(
        evaluator.evaluate(context({ baselineWindowDays })),
      ).resolves.toBeNull();
      expect(provider.measure).not.toHaveBeenCalled();
    },
  );

  it('rejects a fabricated policy domain', async () => {
    const evaluator = createIngestHealthEvaluator(
      volumeProvider({ baselineCount: 0, comparisonCount: 5 }),
    );

    await expect(
      evaluator.evaluate({
        ...context(),
        policyDomain: 'example.invalid',
      }),
    ).rejects.toThrow('must be tenant-wide');
  });

  it('binds every volume query to exactly one tenant', async () => {
    const commands: TriageSqlCommand[] = [];
    const provider = createD1IngestHealthVolumeProvider({
      first<T>(command: TriageSqlCommand): Promise<T | null> {
        commands.push(command);
        const count = command.params[0] === 'tenant-a' ? 3 : 1;
        return Promise.resolve({
          baseline_count: 0,
          comparison_count: count,
        } as T);
      },
    });
    const window = {
      baselineStartsAt: '2026-08-11T12:00:00.000Z',
      comparisonStartsAt: '2026-08-18T12:00:00.000Z',
      endsAt: now.toISOString(),
    };

    await expect(
      provider.measure({ tenantId: 'tenant-a', ...window }),
    ).resolves.toEqual({ baselineCount: 0, comparisonCount: 3 });
    await expect(
      provider.measure({ tenantId: 'tenant-b', ...window }),
    ).resolves.toEqual({ baselineCount: 0, comparisonCount: 1 });
    expect(commands).toHaveLength(2);
    expect(commands[0]?.sql).toContain(
      'WHERE tenant_id = (SELECT tenant_id FROM input)',
    );
    expect(commands[0]?.sql).toContain("kind IN ('unknown', 'malformed')");
    expect(commands[0]?.params).toEqual([
      'tenant-a',
      window.baselineStartsAt,
      window.comparisonStartsAt,
      window.endsAt,
    ]);
    expect(commands[1]?.params[0]).toBe('tenant-b');
  });
});

function context(
  overrides: Partial<AlertRuleEvaluationContext['config']> = {},
): AlertRuleEvaluationContext {
  return {
    tenantId: 'tenant-a',
    policyDomain: null,
    now,
    rule: {
      ruleId: 5,
      ruleType: 'ingest-pipeline-health',
      enabled: true,
      severity: 'critical',
      config: {
        configVersion: 1,
        delivery: 'immediate',
        scope: 'all',
        channelIds: [],
        threshold: 1,
        evaluationIntervalSeconds: 3600,
        dedupeWindowSeconds: 86400,
        baselineWindowDays: null,
        comparisonWindowDays: null,
        suppressions: [],
        parameters: {},
        ...overrides,
      },
    },
    config: {
      configVersion: 1,
      delivery: 'immediate',
      scope: 'all',
      channelIds: [],
      threshold: 1,
      evaluationIntervalSeconds: 3600,
      dedupeWindowSeconds: 86400,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: {},
      ...overrides,
    },
  };
}

function volumeProvider(volume: {
  baselineCount: number;
  comparisonCount: number;
}): {
  readonly measure: ReturnType<
    typeof vi.fn<IngestHealthVolumeProvider['measure']>
  >;
} {
  return {
    measure: vi.fn(() => Promise.resolve(volume)),
  };
}
