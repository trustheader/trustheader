import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { createD1AlertMaintenanceStore } from '../../src/alerting/maintenance';
import type { AlertDatabase, AlertQuery } from '../../src/alerting/repository';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

it('loads only retryable event channels with persisted claim context', async () => {
  const sqlite = migratedDatabase();
  try {
    const eventId = insertEvent(sqlite, 'pending', 'claim-1');
    insertAttempt(sqlite, eventId, 'retrying', 1, 'retryable-failure');
    insertAttempt(sqlite, eventId, 'working', 1, 'delivered');
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    const obligations = await store.listEventDeliveryObligations('default');
    expect(obligations).toHaveLength(2);
    expect(obligations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventId,
          eventKey: 'event-key',
          claimToken: 'claim-1',
          channelId: 'retrying',
          attemptNumber: 2,
          lastOutcome: 'retryable-failure',
          anotherChannelDelivered: true,
        }),
        expect.objectContaining({
          eventId,
          channelId: 'working',
          lastOutcome: 'delivered',
        }),
      ]),
    );
  } finally {
    sqlite.close();
  }
});

it('freezes half-open boundaries and carries failed members into one open digest', async () => {
  const sqlite = migratedDatabase();
  try {
    const eventId = insertEvent(sqlite, 'digested', null);
    sqlite
      .prepare(
        `INSERT INTO alert_digest
           (tenant_id, digest_id, channel_id, period_start, period_end, state)
         VALUES ('default', 'digest-1', 'primary', ?, ?, 'pending')`,
      )
      .run('2026-08-19T09:00:00.000Z', '2026-08-19T09:00:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', 'digest-1', ?, 'primary')`,
      )
      .run(eventId);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    const frozen = await store.freezeDigest(
      'default',
      'digest-1',
      '2026-08-19T12:00:00.000Z',
    );
    expect(frozen).toMatchObject({
      periodStart: '2026-08-19T10:00:00.000Z',
      periodEnd: '2026-08-19T12:00:00.000Z',
      members: [expect.objectContaining({ eventId })],
    });

    const newerEventId = insertEvent(
      sqlite,
      'digested',
      null,
      '2026-08-19T11:00:00.000Z',
    );
    sqlite.exec(`
      INSERT INTO alert_digest
        (tenant_id, digest_id, channel_id, period_start, period_end, state)
      VALUES
        ('default', 'digest-2', 'primary',
         '2026-08-19T11:00:00.000Z', '2026-08-19T11:00:00.000Z', 'pending');
    `);
    sqlite
      .prepare(
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', 'digest-2', ?, 'primary')`,
      )
      .run(newerEventId);

    await store.failDigestAndCarryForward(
      'default',
      'digest-1',
      'digest-unused',
    );
    expect(
      sqlite
        .prepare(
          `SELECT digest_id, period_start, period_end, state
           FROM alert_digest WHERE tenant_id = 'default' ORDER BY digest_id`,
        )
        .all(),
    ).toEqual([
      {
        digest_id: 'digest-1',
        period_start: '2026-08-19T10:00:00.000Z',
        period_end: '2026-08-19T12:00:00.000Z',
        state: 'failed',
      },
      {
        digest_id: 'digest-2',
        period_start: '2026-08-19T10:00:00.000Z',
        period_end: '2026-08-19T10:00:00.000Z',
        state: 'pending',
      },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT digest_id, event_id FROM alert_digest_member
           WHERE tenant_id = 'default' ORDER BY digest_id`,
        )
        .all(),
    ).toEqual([
      { digest_id: 'digest-1', event_id: eventId },
      { digest_id: 'digest-2', event_id: eventId },
      { digest_id: 'digest-2', event_id: newerEventId },
    ]);
  } finally {
    sqlite.close();
  }
});

function insertEvent(
  sqlite: DatabaseSync,
  state: 'pending' | 'digested',
  claimToken: string | null,
  createdAt = '2026-08-19T10:00:00.000Z',
): number {
  const id = sqlite
    .prepare(
      `INSERT INTO alert_event
         (tenant_id, alert_rule_id, domain, event_type, severity, detail,
          created_at, delivered_at, event_key, delivery_state, claim_token)
       VALUES ('default', ?, 'example.invalid', 'synthetic', 'critical', NULL,
               ?, NULL, 'event-key', ?, ?)
       RETURNING id`,
    )
    .get(seededRuleId(sqlite), createdAt, state, claimToken)?.id;
  if (typeof id !== 'number') throw new Error('event fixture missing');
  return id;
}

function insertAttempt(
  sqlite: DatabaseSync,
  eventId: number,
  channelId: string,
  attemptNumber: number,
  outcome: 'delivered' | 'retryable-failure',
): void {
  sqlite
    .prepare(
      `INSERT INTO alert_delivery_attempt
         (tenant_id, attempt_id, event_id, digest_id, channel_id,
          attempt_number, at, outcome, status_code, detail)
       VALUES ('default', ?, ?, NULL, ?, ?,
               '2026-08-19T10:01:00.000Z', ?, NULL, NULL)`,
    )
    .run(
      `${channelId}-${String(attemptNumber)}`,
      eventId,
      channelId,
      attemptNumber,
      outcome,
    );
}

function seededRuleId(sqlite: DatabaseSync): number {
  const id = sqlite
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
    )
    .get()?.id;
  if (typeof id !== 'number') throw new Error('seeded rule missing');
  return id;
}

function migratedDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of readdirSync(join(repositoryRoot, 'migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    sqlite.exec(
      readFileSync(join(repositoryRoot, 'migrations', migration), 'utf8'),
    );
  }
  return sqlite;
}

function sqliteDatabase(sqlite: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery) {
      return Promise.resolve(
        sqlite.prepare(query.sql).get(...query.params) ?? null,
      );
    },
    batch(queries) {
      sqlite.exec('BEGIN');
      try {
        const results = queries.map((query) =>
          sqlite.prepare(query.sql).all(...query.params),
        );
        sqlite.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error: unknown) {
        sqlite.exec('ROLLBACK');
        return Promise.reject(
          error instanceof Error ? error : new Error('batch failed'),
        );
      }
    },
  };
}
