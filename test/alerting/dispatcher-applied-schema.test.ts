import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { AlertEventDispatcher } from '../../src/alerting/engine';
import {
  createAlertRepository,
  type AlertDatabase,
  type AlertQuery,
  type AlertRepository,
} from '../../src/alerting/repository';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const now = new Date('2026-08-19T08:00:00.000Z');

describe('alert dispatcher against the applied schema', () => {
  it('snapshots digest channels before confirming the event claim', async () => {
    const database = migratedDatabase();
    try {
      const operations: string[] = [];
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const dispatcher = new AlertEventDispatcher({
        coordinator: coordinator(operations),
        store: repositoryStore(repository, operations),
        delivery: {
          deliver: () =>
            Promise.reject(new Error('digest does not send inline')),
        },
        now: () => now,
        id: () => 'unused-attempt-id',
      });

      await expect(
        dispatcher.dispatch({
          tenantId: 'default',
          ruleId: seededRuleId(database),
          ruleType: 'synthetic-rule',
          eventKey: 'synthetic-rule:example.invalid:digest',
          policyDomain: 'example.invalid',
          eventType: 'digest',
          severity: 'warn',
          detail: null,
          delivery: 'digest',
          channelIds: ['email-primary', 'webhook-primary'],
          dedupeWindowSeconds: 300,
        }),
      ).resolves.toEqual({ state: 'digested', delivered: 0 });

      expect(operations).toEqual([
        'claim:synthetic-rule:example.invalid:digest:300000',
        'event:digested',
        'confirm:synthetic-rule:example.invalid:digest:claim-1',
      ]);
      expect(
        database
          .prepare(
            `SELECT channel_id FROM alert_digest
             WHERE tenant_id = 'default' ORDER BY channel_id`,
          )
          .all(),
      ).toEqual([
        { channel_id: 'email-primary' },
        { channel_id: 'webhook-primary' },
      ]);
    } finally {
      database.close();
    }
  });

  it('releases a claim when a foreign rule prevents the event write', async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
        INSERT INTO alert_rule
          (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
        VALUES
          ('tenant-b', 'foreign-rule',
           '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":60,"dedupeWindowSeconds":60,"suppressions":[],"parameters":{"severity":"critical"}}',
           1, '2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
      `);
      const foreignRuleId = database
        .prepare(
          `SELECT id FROM alert_rule
           WHERE tenant_id = 'tenant-b' AND rule_type = 'foreign-rule'`,
        )
        .get()?.id;
      if (typeof foreignRuleId !== 'number') {
        throw new Error('foreign rule fixture missing');
      }
      const operations: string[] = [];
      let deliveries = 0;
      const dispatcher = new AlertEventDispatcher({
        coordinator: coordinator(operations),
        store: repositoryStore(
          createAlertRepository(sqliteAlertDatabase(database)),
          operations,
        ),
        delivery: {
          deliver() {
            deliveries += 1;
            return Promise.resolve({
              outcome: 'delivered',
              statusCode: 204,
              detail: null,
            });
          },
        },
        now: () => now,
        id: () => 'attempt-1',
      });

      await expect(
        dispatcher.dispatch({
          tenantId: 'default',
          ruleId: foreignRuleId,
          ruleType: 'foreign-rule',
          eventKey: 'foreign-rule:example.invalid:condition',
          policyDomain: 'example.invalid',
          eventType: 'condition',
          severity: 'critical',
          detail: null,
          delivery: 'immediate',
          channelIds: ['operations'],
          dedupeWindowSeconds: 300,
        }),
      ).rejects.toThrow('alert rule does not exist');

      expect(operations).toEqual([
        'claim:foreign-rule:example.invalid:condition:300000',
        'release:foreign-rule:example.invalid:condition:claim-1',
      ]);
      expect(deliveries).toBe(0);
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM alert_event').get(),
      ).toEqual({ count: 0 });
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM alert_delivery_attempt')
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it('persists partial channel results before confirming and scheduling retry', async () => {
    const database = migratedDatabase();
    try {
      const operations: string[] = [];
      let attemptNumber = 0;
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const dispatcher = new AlertEventDispatcher({
        coordinator: coordinator(operations),
        store: repositoryStore(repository, operations),
        delivery: {
          deliver(channelId) {
            operations.push(`deliver:${channelId}`);
            return Promise.resolve(
              channelId === 'retrying-channel'
                ? {
                    outcome: 'retryable-failure' as const,
                    statusCode: 503,
                    detail: 'Synthetic retryable response.',
                  }
                : {
                    outcome: 'delivered' as const,
                    statusCode: 204,
                    detail: null,
                  },
            );
          },
        },
        now: () => now,
        id: () => `attempt-${String((attemptNumber += 1))}`,
      });

      await expect(
        dispatcher.dispatch({
          tenantId: 'default',
          ruleId: seededRuleId(database),
          ruleType: 'synthetic-rule',
          eventKey: 'synthetic-rule:example.invalid:condition',
          policyDomain: 'example.invalid',
          eventType: 'condition',
          severity: 'critical',
          detail: 'Synthetic condition.',
          delivery: 'immediate',
          channelIds: ['retrying-channel', 'delivered-channel'],
          dedupeWindowSeconds: 300,
        }),
      ).resolves.toEqual({ state: 'delivered', delivered: 1 });

      expect(operations).toEqual([
        'claim:synthetic-rule:example.invalid:condition:300000',
        expect.stringMatching(/^event:\d+:pending$/u),
        'deliver:retrying-channel',
        'attempt:retrying-channel:retryable-failure',
        'deliver:delivered-channel',
        'attempt:delivered-channel:delivered',
        expect.stringMatching(/^state:\d+:delivered$/u),
        'confirm:synthetic-rule:example.invalid:condition:claim-1',
        `schedule:alert-evaluation:${String(now.getTime() + 5_000)}`,
      ]);
      await expect(
        repository.listHistory('default', { limit: 10 }),
      ).resolves.toEqual([
        expect.objectContaining({
          eventId: expect.any(Number) as unknown as number,
          deliveryState: 'delivered',
          attempts: [
            expect.objectContaining({
              attemptId: 'attempt-1',
              channelId: 'retrying-channel',
              outcome: 'retryable-failure',
            }),
            expect.objectContaining({
              attemptId: 'attempt-2',
              channelId: 'delivered-channel',
              outcome: 'delivered',
            }),
          ],
        }),
      ]);
      expect(
        database
          .prepare(
            `SELECT delivery_state, delivered_at, claim_token FROM alert_event
             WHERE tenant_id = 'default'
               AND event_key = 'synthetic-rule:example.invalid:condition'`,
          )
          .get(),
      ).toEqual({
        delivery_state: 'delivered',
        delivered_at: now.toISOString(),
        claim_token: 'claim-1',
      });
      expect(
        database
          .prepare(
            `SELECT channel_id, state FROM alert_event_channel
             WHERE tenant_id = 'default'
               AND event_id = (
                 SELECT id FROM alert_event
                 WHERE tenant_id = 'default'
                   AND event_key = 'synthetic-rule:example.invalid:condition'
               )
             ORDER BY channel_id`,
          )
          .all(),
      ).toEqual([
        { channel_id: 'delivered-channel', state: 'delivered' },
        { channel_id: 'retrying-channel', state: 'pending' },
      ]);
    } finally {
      database.close();
    }
  });

  it('persists all permanent failures before marking failed and confirming', async () => {
    const database = migratedDatabase();
    try {
      const operations: string[] = [];
      let attemptNumber = 0;
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const dispatcher = new AlertEventDispatcher({
        coordinator: coordinator(operations),
        store: repositoryStore(repository, operations),
        delivery: {
          deliver(channelId) {
            operations.push(`deliver:${channelId}`);
            return Promise.resolve({
              outcome: 'permanent-failure',
              statusCode: 400,
              detail: 'Synthetic permanent response.',
            });
          },
        },
        now: () => now,
        id: () => `attempt-${String((attemptNumber += 1))}`,
      });

      await expect(
        dispatcher.dispatch({
          tenantId: 'default',
          ruleId: seededRuleId(database),
          ruleType: 'synthetic-rule',
          eventKey: 'synthetic-rule:example.invalid:permanent',
          policyDomain: 'example.invalid',
          eventType: 'permanent',
          severity: 'critical',
          detail: null,
          delivery: 'immediate',
          channelIds: ['first-channel', 'second-channel'],
          dedupeWindowSeconds: 300,
        }),
      ).resolves.toEqual({ state: 'failed', delivered: 0 });

      expect(operations).toEqual([
        'claim:synthetic-rule:example.invalid:permanent:300000',
        expect.stringMatching(/^event:\d+:pending$/u),
        'deliver:first-channel',
        'attempt:first-channel:permanent-failure',
        'deliver:second-channel',
        'attempt:second-channel:permanent-failure',
        expect.stringMatching(/^state:\d+:failed$/u),
        'confirm:synthetic-rule:example.invalid:permanent:claim-1',
      ]);
      await expect(
        repository.listHistory('default', { limit: 10 }),
      ).resolves.toEqual([
        expect.objectContaining({
          eventId: expect.any(Number) as unknown as number,
          deliveryState: 'failed',
          attempts: [
            expect.objectContaining({
              attemptId: 'attempt-1',
              channelId: 'first-channel',
              outcome: 'permanent-failure',
            }),
            expect.objectContaining({
              attemptId: 'attempt-2',
              channelId: 'second-channel',
              outcome: 'permanent-failure',
            }),
          ],
        }),
      ]);
      expect(
        database
          .prepare(
            `SELECT delivery_state, delivered_at FROM alert_event
             WHERE tenant_id = 'default'
               AND event_key = 'synthetic-rule:example.invalid:permanent'`,
          )
          .get(),
      ).toEqual({ delivery_state: 'failed', delivered_at: null });
    } finally {
      database.close();
    }
  });
});

function coordinator(operations: string[]) {
  return {
    claimEvent(key: string, withinMs: number) {
      operations.push(`claim:${key}:${String(withinMs)}`);
      return Promise.resolve({
        claimed: true,
        claimToken: 'claim-1',
        suppressedUntil: null,
      });
    },
    confirmEvent(key: string, token: string) {
      operations.push(`confirm:${key}:${token}`);
      return Promise.resolve(true);
    },
    releaseClaim(key: string, token: string) {
      operations.push(`release:${key}:${token}`);
      return Promise.resolve(true);
    },
    scheduleNextRun(kind: 'alert-evaluation', atEpochMs: number) {
      operations.push(`schedule:${kind}:${String(atEpochMs)}`);
      return Promise.resolve();
    },
  };
}

function repositoryStore(repository: AlertRepository, operations: string[]) {
  return {
    async createImmediateEvent(
      tenantId: string,
      event: Parameters<AlertRepository['createImmediateEvent']>[1],
    ) {
      const created = await repository.createImmediateEvent(tenantId, event);
      operations.push(
        `event:${String(created.eventId)}:${created.deliveryState}`,
      );
      return created;
    },
    async createEvent(
      tenantId: string,
      event: Parameters<AlertRepository['createEvent']>[1],
    ) {
      const created = await repository.createEvent(tenantId, event);
      operations.push(
        `event:${String(created.eventId)}:${created.deliveryState}`,
      );
      return created;
    },
    async createDigestedEvent(
      tenantId: string,
      event: Parameters<AlertRepository['createDigestedEvent']>[1],
    ) {
      const created = await repository.createDigestedEvent(tenantId, event);
      operations.push(`event:${created.deliveryState}`);
      return created;
    },
    async appendAttempt(
      tenantId: string,
      attempt: Parameters<AlertRepository['appendAttempt']>[1],
    ) {
      const created = await repository.appendAttempt(tenantId, attempt);
      operations.push(`attempt:${created.channelId}:${created.outcome}`);
      return created;
    },
    async setEventDeliveryState(
      tenantId: string,
      eventId: number,
      state: Parameters<AlertRepository['setEventDeliveryState']>[2],
      at: string,
    ) {
      await repository.setEventDeliveryState(tenantId, eventId, state, at);
      operations.push(`state:${String(eventId)}:${state}`);
    },
  };
}

function seededRuleId(database: DatabaseSync): number {
  const value = database
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
    )
    .get()?.id;
  if (typeof value !== 'number') throw new Error('seeded rule missing');
  return value;
}

function migratedDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(join(repositoryRoot, 'migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    database.exec(
      readFileSync(join(repositoryRoot, 'migrations', migration), 'utf8'),
    );
  }
  return database;
}

function sqliteAlertDatabase(database: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery): Promise<readonly Record<string, unknown>[]> {
      return Promise.resolve(database.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery): Promise<Record<string, unknown> | null> {
      return Promise.resolve(
        database.prepare(query.sql).get(...query.params) ?? null,
      );
    },
    batch(queries) {
      database.exec('BEGIN');
      try {
        const results = queries.map((query) =>
          database.prepare(query.sql).all(...query.params),
        );
        database.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error: unknown) {
        database.exec('ROLLBACK');
        return Promise.reject(
          error instanceof Error ? error : new Error('batch failed'),
        );
      }
    },
  };
}
