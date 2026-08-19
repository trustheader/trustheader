import { describe, expect, it, vi } from 'vitest';

import {
  AlertEvaluationEngine,
  type AlertEvaluationStore,
} from '../../src/alerting/evaluation';
import type { AlertRuleRecord } from '../../src/alerting/repository';

const now = new Date('2026-08-19T10:00:00.000Z');

describe('alert evaluation engine', () => {
  it('persists cadence so a fresh engine skips a rule that is not due', async () => {
    const store = evaluationStore([rule(1, 'synthetic')]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const dispatcher = { dispatch: vi.fn() };

    for (let run = 0; run < 2; run += 1) {
      const engine = new AlertEvaluationEngine({
        store,
        dispatcher,
        evaluators: [{ ruleType: 'synthetic', evaluate }],
        now: () => now,
      });
      await engine.evaluate({
        tenantId: 'default',
        policyDomains: ['example.invalid'],
        deadlineAt: now.getTime() + 60_000,
      });
    }

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.markEvaluated.mock.calls).toContainEqual([
      'default',
      1,
      'example.invalid',
      now.toISOString(),
    ]);
  });

  it('isolates one evaluator failure and dispatches a later eligible rule', async () => {
    const store = evaluationStore([
      rule(1, 'broken'),
      rule(2, 'working', { threshold: 5 }),
    ]);
    const dispatch = vi.fn(() =>
      Promise.resolve({ state: 'delivered' as const, delivered: 1 }),
    );
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: 'broken',
          evaluate: () => Promise.reject(new Error('synthetic failure')),
        },
        {
          ruleType: 'working',
          evaluate: () =>
            Promise.resolve({
              value: 7,
              eventType: 'threshold-crossed',
              severity: 'critical' as const,
              detail: 'Synthetic threshold crossed.',
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: 'default',
      policyDomains: ['example.invalid'],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(result.errors).toEqual([
      expect.objectContaining({
        ruleId: 1,
        policyDomain: 'example.invalid',
        stage: 'evaluate',
      }),
    ]);
    expect(dispatch).toHaveBeenCalledWith({
      tenantId: 'default',
      ruleId: 2,
      ruleType: 'working',
      eventKey: '2:example.invalid:threshold-crossed',
      policyDomain: 'example.invalid',
      eventType: 'threshold-crossed',
      severity: 'critical',
      detail: 'Synthetic threshold crossed.',
      delivery: 'immediate',
      channelIds: ['primary'],
      dedupeWindowSeconds: 300,
    });
    expect(result.dispatched).toBe(1);
  });

  it('does not evaluate a domain excluded by the rule scope', async () => {
    const store = evaluationStore([
      rule(1, 'synthetic', { scope: ['included.example.invalid'] }),
    ]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch: vi.fn() },
      evaluators: [{ ruleType: 'synthetic', evaluate }],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: 'default',
      policyDomains: ['excluded.example.invalid'],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(evaluate).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it('rejects an explicitly empty evaluator event key', async () => {
    const dispatch = vi.fn();
    const engine = new AlertEvaluationEngine({
      store: evaluationStore([rule(1, 'synthetic')]),
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: 'synthetic',
          evaluate: () =>
            Promise.resolve({
              value: 2,
              eventType: 'threshold-crossed',
              eventKey: '   ',
              severity: 'critical' as const,
              detail: null,
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: 'default',
      policyDomains: ['example.invalid'],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(result.errors).toEqual([
      expect.objectContaining({ stage: 'evaluate' }),
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('persists tenant-wide cadence independently from domain cadence', async () => {
    const store = evaluationStore([rule(1, 'tenant-health')]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch: vi.fn() },
      evaluators: [
        {
          ruleType: 'tenant-health',
          scopeKind: 'tenant',
          evaluate,
        },
      ],
      now: () => now,
    });

    for (let run = 0; run < 2; run += 1) {
      await engine.evaluate({
        tenantId: 'default',
        policyDomains: [null],
        deadlineAt: now.getTime() + 60_000,
      });
    }

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.markEvaluated.mock.calls).toContainEqual([
      'default',
      1,
      null,
      now.toISOString(),
    ]);
  });
});

function rule(
  ruleId: number,
  ruleType: string,
  overrides: Partial<AlertRuleRecord['config']> = {},
): AlertRuleRecord {
  return {
    ruleId,
    ruleType,
    enabled: true,
    severity: 'critical',
    config: {
      configVersion: 1,
      delivery: 'immediate',
      scope: 'all',
      channelIds: ['primary'],
      threshold: 1,
      evaluationIntervalSeconds: 3600,
      dedupeWindowSeconds: 300,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: {},
      ...overrides,
    },
  };
}

function evaluationStore(
  rules: readonly AlertRuleRecord[],
): AlertEvaluationStore & {
  markEvaluated: ReturnType<
    typeof vi.fn<AlertEvaluationStore['markEvaluated']>
  >;
} {
  const evaluated = new Map<string, string>();
  const markEvaluated = vi.fn<AlertEvaluationStore['markEvaluated']>(
    (tenantId, ruleId, policyDomain, evaluatedAt) => {
      evaluated.set(
        `${tenantId}:${String(ruleId)}:${policyDomain ?? 'tenant'}`,
        evaluatedAt,
      );
      return Promise.resolve();
    },
  );
  return {
    listRules: () => Promise.resolve(rules),
    lastEvaluatedAt(tenantId, ruleId, policyDomain) {
      return Promise.resolve(
        evaluated.get(
          `${tenantId}:${String(ruleId)}:${policyDomain ?? 'tenant'}`,
        ) ?? null,
      );
    },
    markEvaluated,
  };
}
