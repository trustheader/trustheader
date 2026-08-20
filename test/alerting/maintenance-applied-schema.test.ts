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
    sqlite
      .prepare(
        `INSERT INTO alert_event_channel
           (tenant_id, event_id, channel_id, state, resolved_at)
         VALUES ('default', ?, ?, 'pending', NULL)`,
      )
      .run(eventId, 'retrying');
    sqlite
      .prepare(
        `INSERT INTO alert_event_channel
           (tenant_id, event_id, channel_id, state, resolved_at)
         VALUES ('default', ?, ?, 'pending', NULL)`,
      )
      .run(eventId, 'working');
    insertAttempt(sqlite, eventId, 'retrying', 1, 'retryable-failure');
    insertAttempt(sqlite, eventId, 'working', 1, 'delivered');
    sqlite
      .prepare(
        `UPDATE alert_event_channel
         SET state = 'delivered', resolved_at = ?
         WHERE tenant_id = 'default' AND event_id = ? AND channel_id = 'working'`,
      )
      .run('2026-08-19T10:01:00.000Z', eventId);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    const obligations = await store.listEventDeliveryObligations('default');
    expect(obligations).toHaveLength(1);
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
      ]),
    );
    await store.appendAttempt('default', {
      attemptId: 'attempt-terminal',
      eventId,
      digestId: null,
      channelId: 'retrying',
      attemptNumber: 2,
      at: '2026-08-19T10:02:00.000Z',
      outcome: 'permanent-failure',
      statusCode: 400,
      detail: 'Synthetic terminal response.',
    });
    expect(
      sqlite
        .prepare(
          `SELECT state, resolved_at FROM alert_event_channel
           WHERE tenant_id = 'default' AND event_id = ? AND channel_id = ?`,
        )
        .get(eventId, 'retrying'),
    ).toEqual({
      state: 'permanently-failed',
      resolved_at: '2026-08-19T10:02:00.000Z',
    });
  } finally {
    sqlite.close();
  }
});

it('does not let an older completion replace a channel attempt summary', async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite.exec(`
      INSERT INTO alert_channel (
        tenant_id, channel_id, kind, enabled, target, created_at,
        last_attempt_at, last_outcome
      ) VALUES (
        'default', 'primary', 'slack', 1,
        'https://hooks.slack.com/services/T000/B000/secret',
        '2026-08-19T09:00:00.000Z', NULL, NULL
      );
    `);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));
    await store.appendAttempt('default', {
      attemptId: 'newer-attempt',
      eventId: null,
      digestId: null,
      channelId: 'primary',
      attemptNumber: 1,
      at: '2026-08-19T10:02:00.000Z',
      outcome: 'delivered',
      statusCode: 200,
      detail: null,
    });
    await store.appendAttempt('default', {
      attemptId: 'older-attempt',
      eventId: null,
      digestId: null,
      channelId: 'primary',
      attemptNumber: 1,
      at: '2026-08-19T10:01:00.000Z',
      outcome: 'permanent-failure',
      statusCode: 400,
      detail: null,
    });

    expect(
      sqlite
        .prepare(
          `SELECT last_attempt_at, last_outcome FROM alert_channel
           WHERE tenant_id = 'default' AND channel_id = 'primary'`,
        )
        .get(),
    ).toEqual({
      last_attempt_at: '2026-08-19T10:02:00.000Z',
      last_outcome: 'delivered',
    });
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
         VALUES ('default', 'digest-1', 'primary', ?, NULL, 'open')`,
      )
      .run('2026-08-19T10:00:00.000Z');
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
    await expect(
      store.listOpenDigests?.('default', '2026-08-19T00:00:00.000Z'),
    ).resolves.toEqual([]);
    await expect(
      store.listOpenDigests?.('default', '2026-08-20T00:00:00.000Z'),
    ).resolves.toHaveLength(1);

    const newerEventId = insertEvent(
      sqlite,
      'digested',
      null,
      '2026-08-19T13:00:00.000Z',
    );
    const openDigestId = sqlite
      .prepare(
        `SELECT digest_id FROM alert_digest
         WHERE tenant_id = 'default' AND channel_id = 'primary' AND state = 'open'`,
      )
      .get()?.digest_id;
    if (typeof openDigestId !== 'string')
      throw new Error('open digest missing');
    sqlite
      .prepare(
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', ?, ?, 'primary')`,
      )
      .run(openDigestId, newerEventId);

    await store.failDigestAndCarryForward(
      'default',
      'digest-1',
      'digest-unused',
    );
    expect(
      sqlite
        .prepare(
          `SELECT period_start, period_end, state
           FROM alert_digest WHERE tenant_id = 'default' ORDER BY state DESC`,
        )
        .all(),
    ).toEqual([
      {
        period_start: '2026-08-19T12:00:00.000Z',
        period_end: null,
        state: 'open',
      },
      {
        period_start: '2026-08-19T10:00:00.000Z',
        period_end: '2026-08-19T12:00:00.000Z',
        state: 'failed',
      },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT digest_id, event_id FROM alert_digest_member
           WHERE tenant_id = 'default'
           ORDER BY digest_id = 'digest-1', event_id`,
        )
        .all(),
    ).toEqual([
      { digest_id: openDigestId, event_id: eventId },
      { digest_id: openDigestId, event_id: newerEventId },
      { digest_id: 'digest-1', event_id: eventId },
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
