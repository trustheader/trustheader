import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  createAlertRepository,
  type AlertDatabase,
  type AlertQuery,
} from '../../src/alerting/repository';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('alert repository', () => {
  it('lists only the requested tenant rules with parsed frozen configuration', async () => {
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

      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const rules = await repository.listRules('default');

      expect(rules).toHaveLength(5);
      expect(rules.every((rule) => rule.config.channelIds.length === 0)).toBe(
        true,
      );
      expect(rules.map((rule) => rule.ruleType)).not.toContain('foreign-rule');
      expect(rules.map((rule) => rule.severity)).toEqual(
        expect.arrayContaining(['critical', 'warn']),
      );
    } finally {
      database.close();
    }
  });

  it('maps legacy event delivery state from delivered_at without rewriting rows', async () => {
    const database = migratedDatabase();
    try {
      const ruleId = database
        .prepare(
          `SELECT id FROM alert_rule
           WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
        )
        .get()?.id;
      if (typeof ruleId !== 'number') throw new Error('seeded rule missing');
      database
        .prepare(
          `INSERT INTO alert_event
             (tenant_id, alert_rule_id, domain, event_type, severity, detail,
              created_at, delivered_at, event_key, delivery_state)
           VALUES
             ('default', ?, 'example.invalid', 'pending-event', 'warn', NULL,
              '2026-08-19T01:00:00.000Z', NULL, NULL, NULL),
             ('default', ?, 'example.invalid', 'delivered-event', 'critical', NULL,
              '2026-08-19T02:00:00.000Z', '2026-08-19T02:01:00.000Z',
              'stable-key', NULL)`,
        )
        .run(ruleId, ruleId);

      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const history = await repository.listHistory('default', { limit: 10 });

      expect(
        history.map(({ eventType, deliveryState }) => ({
          eventType,
          deliveryState,
        })),
      ).toEqual([
        { eventType: 'delivered-event', deliveryState: 'delivered' },
        { eventType: 'pending-event', deliveryState: 'pending' },
      ]);
      expect(history[0]?.eventKey).toBe('stable-key');
      expect(history[1]?.eventKey).toBeNull();
      expect(history.every((event) => event.attempts.length === 0)).toBe(true);
    } finally {
      database.close();
    }
  });

  it('returns append-only delivery attempts with their tenant event', async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const event = await repository.createEvent('default', {
        ruleId: seededRuleId(database),
        eventKey: 'delivery-key',
        policyDomain: 'example.invalid',
        eventType: 'delivery-event',
        severity: 'critical',
        detail: 'Synthetic event.',
        createdAt: '2026-08-19T03:00:00.000Z',
        deliveryState: 'pending',
      });
      await repository.appendAttempt('default', {
        attemptId: 'attempt-1',
        eventId: event.eventId,
        digestId: null,
        channelId: 'operations',
        attemptNumber: 1,
        at: '2026-08-19T03:01:00.000Z',
        outcome: 'retryable-failure',
        statusCode: 503,
        detail: 'Endpoint returned a retryable status.',
      });
      const history = await repository.listHistory('default', { limit: 10 });

      expect(history[0]?.attempts).toEqual([
        {
          attemptId: 'attempt-1',
          eventId: event.eventId,
          digestId: null,
          channelId: 'operations',
          attemptNumber: 1,
          at: '2026-08-19T03:01:00.000Z',
          outcome: 'retryable-failure',
          statusCode: 503,
          detail: 'Endpoint returned a retryable status.',
        },
      ]);
    } finally {
      database.close();
    }
  });

  it('persists an alert event before it becomes visible in history', async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));

      const created = await repository.createEvent('default', {
        ruleId: seededRuleId(database),
        eventKey: null,
        policyDomain: 'example.invalid',
        eventType: 'new-condition',
        severity: 'warn',
        detail: 'Synthetic event detail.',
        createdAt: '2026-08-19T04:00:00.000Z',
        deliveryState: 'pending',
      });

      expect(created).toMatchObject({
        eventKey: null,
        eventType: 'new-condition',
        deliveryState: 'pending',
      });
      await expect(
        repository.listHistory('default', { limit: 10 }),
      ).resolves.toEqual([created]);
    } finally {
      database.close();
    }
  });

  it('rejects non-canonical policy domains before writing alert history', async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      await expect(
        repository.createEvent('default', {
          ruleId: seededRuleId(database),
          eventKey: null,
          policyDomain: 'Example.INVALID',
          eventType: 'new-condition',
          severity: 'warn',
          detail: null,
          createdAt: '2026-08-19T04:00:00.000Z',
          deliveryState: 'pending',
        }),
      ).rejects.toThrow('alert event is invalid');
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM alert_event').get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it('marks one tenant event delivered without crossing the tenant boundary', async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
      `);
      const event = await repository.createEvent('default', {
        ruleId: seededRuleId(database),
        eventKey: 'delivered-key',
        policyDomain: 'example.invalid',
        eventType: 'delivered-condition',
        severity: 'critical',
        detail: null,
        createdAt: '2026-08-19T05:00:00.000Z',
        deliveryState: 'pending',
      });

      await repository.setEventDeliveryState(
        'default',
        event.eventId,
        'delivered',
        '2026-08-19T05:01:00.000Z',
      );

      await expect(
        repository.listHistory('default', { limit: 10 }),
      ).resolves.toEqual([
        expect.objectContaining({
          eventId: event.eventId,
          deliveryState: 'delivered',
        }),
      ]);
      expect(
        database
          .prepare(
            `SELECT delivered_at FROM alert_event
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(event.eventId),
      ).toEqual({ delivered_at: '2026-08-19T05:01:00.000Z' });
      await expect(
        repository.setEventDeliveryState(
          'tenant-b',
          event.eventId,
          'failed',
          '2026-08-19T05:02:00.000Z',
        ),
      ).rejects.toThrow('not found');
      expect(
        database
          .prepare(
            `SELECT delivery_state, delivered_at FROM alert_event
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(event.eventId),
      ).toEqual({
        delivery_state: 'delivered',
        delivered_at: '2026-08-19T05:01:00.000Z',
      });
    } finally {
      database.close();
    }
  });

  it('filters history by policy domain and severity before applying the limit', async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const ruleId = seededRuleId(database);
      for (const event of [
        {
          policyDomain: 'other.example.invalid',
          eventType: 'newest-unmatched',
          severity: 'critical' as const,
          createdAt: '2026-08-19T06:03:00.000Z',
        },
        {
          policyDomain: 'example.invalid',
          eventType: 'matching',
          severity: 'warn' as const,
          createdAt: '2026-08-19T06:02:00.000Z',
        },
        {
          policyDomain: 'example.invalid',
          eventType: 'wrong-severity',
          severity: 'info' as const,
          createdAt: '2026-08-19T06:01:00.000Z',
        },
      ]) {
        await repository.createEvent('default', {
          ruleId,
          eventKey: null,
          detail: null,
          deliveryState: 'pending',
          ...event,
        });
      }

      await expect(
        repository.listHistory('default', {
          policyDomain: 'example.invalid',
          severity: 'warn',
          limit: 1,
        }),
      ).resolves.toEqual([
        expect.objectContaining({ eventType: 'matching', severity: 'warn' }),
      ]);
    } finally {
      database.close();
    }
  });
});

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
  };
}
