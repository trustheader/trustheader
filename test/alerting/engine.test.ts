import { expect, it } from 'vitest';

import type { AlertEventRow, AlertRuleRow } from '../../src/shared/types';
import {
  AlertRuleEngine,
  parseAlertRuleConfig,
  type AlertClock,
  type AlertDelivery,
  type AlertEvaluator,
  type AlertHistoryQuery,
  type AlertRuleConfig,
  type AlertStorage,
  type NewAlertEvent,
  type RecentAlertQuery,
} from '../../src/alerting/engine';

it('reads frozen version 1 and legacy rule configuration without rewriting rows', () => {
  const parameters: Record<string, string | number | boolean> = {
    includeForwarders: false,
  };
  Object.defineProperty(parameters, '__proto__', {
    value: 'retained',
    enumerable: true,
  });
  const frozen = parseAlertRuleConfig(
    JSON.stringify({
      configVersion: 1,
      delivery: 'immediate',
      scope: ['example.invalid'],
      channelIds: [],
      threshold: 4,
      evaluationIntervalSeconds: 60,
      dedupeWindowSeconds: 300,
      suppressions: [],
      parameters,
    }),
    'critical',
  );
  expect(frozen).toEqual({
    configVersion: 1,
    delivery: 'immediate',
    scope: ['example.invalid'],
    channelIds: [],
    threshold: 4,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 300,
    suppressions: [],
    parameters,
  });
  expect(Object.hasOwn(frozen.parameters, '__proto__')).toBe(true);
  expect(frozen.parameters.__proto__).toBe('retained');

  expect(
    parseAlertRuleConfig(
      JSON.stringify({
        threshold: 2,
        channels: ['operations'],
        evaluationIntervalSeconds: 120,
        dedupeWindowSeconds: 600,
        suppressions: [],
      }),
      'warn',
    ),
  ).toEqual({
    configVersion: 1,
    delivery: 'digest',
    scope: 'all',
    channelIds: ['operations'],
    threshold: 2,
    evaluationIntervalSeconds: 120,
    dedupeWindowSeconds: 600,
    suppressions: [],
    parameters: {},
  });
});

it('deduplicates a repeated condition inside the per-rule window', async () => {
  const clock = new FakeClock('2026-08-18T03:00:00.000Z');
  const storage = new FakeStorage([
    rule(1, 'message-spike', {
      threshold: 10,
      channels: ['operations'],
      evaluationIntervalSeconds: 1,
      dedupeWindowSeconds: 60,
      suppressions: [],
    }),
  ]);
  const delivery = new FakeDelivery();
  const engine = new AlertRuleEngine({
    storage,
    delivery,
    clock,
    evaluators: [measurement('message-spike', 12)],
  });

  const first = await engine.evaluate({
    tenantId: 'default',
    domains: ['example.invalid'],
    deadlineMs: 1_000,
  });
  clock.advance(2_000);
  const replay = await engine.evaluate({
    tenantId: 'default',
    domains: ['example.invalid'],
    deadlineMs: 1_000,
  });

  expect(first.eventsCreated).toBe(1);
  expect(replay.deduplicated).toBe(1);
  expect(storage.events).toHaveLength(1);
  expect(delivery.deliveries).toEqual([{ channel: 'operations', eventId: 1 }]);
});

it('isolates one failing rule and still routes another rule to its channels', async () => {
  const storage = new FakeStorage([
    rule(1, 'broken-rule', config(1, ['discarded'])),
    rule(2, 'working-rule', config(5, ['operations', 'audit'])),
  ]);
  const delivery = new FakeDelivery();
  const engine = new AlertRuleEngine({
    storage,
    delivery,
    clock: new FakeClock('2026-08-18T03:00:00.000Z'),
    evaluators: [
      {
        ruleType: 'broken-rule',
        evaluate: () => Promise.reject(new Error('synthetic failure')),
      },
      measurement('working-rule', 6),
    ],
  });

  const result = await engine.evaluate({
    tenantId: 'default',
    domains: ['example.invalid'],
    deadlineMs: 1_000,
  });

  expect(result.errors).toEqual([
    expect.objectContaining({
      ruleId: 1,
      domain: 'example.invalid',
      stage: 'evaluate',
    }),
  ]);
  expect(storage.events).toHaveLength(1);
  expect(storage.events[0]).toMatchObject({
    alert_rule_id: 2,
    event_type: 'working-rule',
  });
  expect(delivery.deliveries).toEqual([
    { channel: 'operations', eventId: 1 },
    { channel: 'audit', eventId: 1 },
  ]);
});

it('stops bounded many-domain evaluation at the configured deadline', async () => {
  const clock = new FakeClock('2026-08-18T03:00:00.000Z');
  const evaluator: AlertEvaluator = {
    ruleType: 'slow-rule',
    evaluate(): Promise<{
      value: number;
      severity: 'warn';
      detail: string;
    }> {
      clock.advance(10);
      return Promise.resolve({ value: 0, severity: 'warn', detail: 'quiet' });
    },
  };
  const engine = new AlertRuleEngine({
    storage: new FakeStorage([rule(1, 'slow-rule', config(10, ['ops']))]),
    delivery: new FakeDelivery(),
    clock,
    evaluators: [evaluator],
    maxEvaluationsPerRun: 100,
  });

  const result = await engine.evaluate({
    tenantId: 'default',
    domains: Array.from(
      { length: 100 },
      (_, index) => `domain-${String(index)}.example.invalid`,
    ),
    deadlineMs: 25,
  });

  expect(result.evaluated).toBe(3);
  expect(result.deadlineReached).toBe(true);
  expect(result.eventsCreated).toBe(0);
});

it('suppresses a configured domain during a known noisy window', async () => {
  let evaluations = 0;
  const storage = new FakeStorage([
    rule(1, 'suppressed-rule', {
      ...config(1, ['operations']),
      suppressions: [
        {
          startsAt: '2026-08-18T02:59:00.000Z',
          endsAt: '2026-08-18T03:01:00.000Z',
          domains: ['example.invalid'],
        },
      ],
    }),
  ]);
  const engine = new AlertRuleEngine({
    storage,
    delivery: new FakeDelivery(),
    clock: new FakeClock('2026-08-18T03:00:00.000Z'),
    evaluators: [
      {
        ruleType: 'suppressed-rule',
        evaluate(): Promise<null> {
          evaluations += 1;
          return Promise.resolve(null);
        },
      },
    ],
  });

  const result = await engine.evaluate({
    tenantId: 'default',
    domains: ['example.invalid'],
    deadlineMs: 1_000,
  });

  expect(result.suppressed).toBe(1);
  expect(evaluations).toBe(0);
  expect(storage.events).toHaveLength(0);
});

it('defines rules in the existing row shape and exposes retained history', async () => {
  const storage = new FakeStorage([]);
  const engine = new AlertRuleEngine({
    storage,
    delivery: new FakeDelivery(),
    clock: new FakeClock('2026-08-18T03:00:00.000Z'),
    evaluators: [],
  });
  const ruleRow = rule(7, 'history-rule', config(2, ['operations']));

  await engine.defineRule(ruleRow, config(3, ['audit']));
  await storage.createEventIfNotRecent(
    {
      tenant_id: 'default',
      alert_rule_id: 7,
      domain: 'example.invalid',
      event_type: 'history-rule',
      severity: 'info',
      detail: 'synthetic retained event',
      created_at: '2026-08-18T03:00:00.000Z',
    },
    {
      tenantId: 'default',
      ruleId: 7,
      domain: 'example.invalid',
      eventType: 'history-rule',
      since: '2026-08-18T02:00:00.000Z',
    },
  );

  const saved = await storage.listRules('default');
  expect(JSON.parse(saved[0]?.config_json ?? '{}')).toMatchObject({
    threshold: 3,
    channels: ['audit'],
  });
  await expect(
    engine.history({
      tenantId: 'default',
      domain: 'example.invalid',
      limit: 25,
    }),
  ).resolves.toEqual([
    expect.objectContaining({
      alert_rule_id: 7,
      domain: 'example.invalid',
      detail: 'synthetic retained event',
    }),
  ]);
});

class FakeClock implements AlertClock {
  private timestamp: number;

  constructor(now: string) {
    this.timestamp = Date.parse(now);
  }

  now(): Date {
    return new Date(this.timestamp);
  }

  advance(milliseconds: number): void {
    this.timestamp += milliseconds;
  }
}

class FakeDelivery implements AlertDelivery {
  readonly deliveries: { channel: string; eventId: number }[] = [];

  deliver(channel: string, event: AlertEventRow): Promise<void> {
    this.deliveries.push({ channel, eventId: event.id });
    return Promise.resolve();
  }
}

class FakeStorage implements AlertStorage {
  readonly events: AlertEventRow[] = [];
  private readonly evaluations = new Map<string, string>();

  constructor(private readonly rules: AlertRuleRow[]) {}

  listRules(tenantId: string): Promise<readonly AlertRuleRow[]> {
    return Promise.resolve(
      this.rules.filter((candidate) => candidate.tenant_id === tenantId),
    );
  }

  saveRule(ruleRow: AlertRuleRow): Promise<AlertRuleRow> {
    const index = this.rules.findIndex(
      (candidate) =>
        candidate.tenant_id === ruleRow.tenant_id &&
        candidate.id === ruleRow.id,
    );
    if (index === -1) this.rules.push(ruleRow);
    else this.rules[index] = ruleRow;
    return Promise.resolve(ruleRow);
  }

  lastEvaluatedAt(
    tenantId: string,
    ruleId: number,
    domain: string,
  ): Promise<string | null> {
    return Promise.resolve(
      this.evaluations.get(`${tenantId}:${String(ruleId)}:${domain}`) ?? null,
    );
  }

  markEvaluated(
    tenantId: string,
    ruleId: number,
    domain: string,
    evaluatedAt: string,
  ): Promise<void> {
    this.evaluations.set(
      `${tenantId}:${String(ruleId)}:${domain}`,
      evaluatedAt,
    );
    return Promise.resolve();
  }

  createEventIfNotRecent(
    event: NewAlertEvent,
    query: RecentAlertQuery,
  ): Promise<AlertEventRow | null> {
    const since = Date.parse(query.since);
    const recent = this.events.some(
      (candidate) =>
        candidate.tenant_id === query.tenantId &&
        candidate.alert_rule_id === query.ruleId &&
        candidate.domain === query.domain &&
        candidate.event_type === query.eventType &&
        Date.parse(candidate.created_at) >= since,
    );
    if (recent) return Promise.resolve(null);
    const stored: AlertEventRow = {
      ...event,
      id: this.events.length + 1,
      delivered_at: null,
    };
    this.events.push(stored);
    return Promise.resolve(stored);
  }

  markDelivered(
    tenantId: string,
    eventId: number,
    deliveredAt: string,
  ): Promise<void> {
    const event = this.events.find(
      (candidate) =>
        candidate.tenant_id === tenantId && candidate.id === eventId,
    );
    if (event !== undefined) {
      const index = this.events.indexOf(event);
      this.events[index] = { ...event, delivered_at: deliveredAt };
    }
    return Promise.resolve();
  }

  listEvents(query: AlertHistoryQuery): Promise<readonly AlertEventRow[]> {
    return Promise.resolve(
      this.events
        .filter(
          (event) =>
            event.tenant_id === query.tenantId &&
            (query.domain === undefined || event.domain === query.domain),
        )
        .slice(0, query.limit),
    );
  }
}

function measurement(ruleType: string, value: number): AlertEvaluator {
  return {
    ruleType,
    evaluate: () =>
      Promise.resolve({
        value,
        severity: 'warn' as const,
        detail: `observed ${String(value)}`,
      }),
  };
}

function config(threshold: number, channels: string[]): AlertRuleConfig {
  return {
    threshold,
    channels,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 300,
    suppressions: [],
  };
}

function rule(
  id: number,
  ruleType: string,
  ruleConfig: AlertRuleConfig,
): AlertRuleRow {
  return {
    id,
    tenant_id: 'default',
    rule_type: ruleType,
    config_json: JSON.stringify(ruleConfig),
    is_enabled: 1,
    created_at: '2026-08-18T02:00:00.000Z',
    updated_at: '2026-08-18T02:00:00.000Z',
  };
}
