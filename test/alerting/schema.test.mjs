import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('alerting migration 0008', () => {
  it('adds the frozen tenant-scoped delivery schema and seeded rules', () => {
    const database = databaseThrough('0008_alerting.sql');
    try {
      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'alert_channel',
          'alert_delivery_attempt',
          'alert_digest',
          'alert_digest_member',
        ]),
      );
      for (const table of [
        'alert_channel',
        'alert_delivery_attempt',
        'alert_digest',
        'alert_digest_member',
      ]) {
        expect(
          database
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .find((column) => column.name === 'tenant_id'),
        ).toMatchObject({ notnull: 1 });
      }
      expect(
        database
          .prepare('PRAGMA table_info(alert_event)')
          .all()
          .find((column) => column.name === 'delivery_state'),
      ).toMatchObject({ notnull: 0 });

      const rules = database
        .prepare(
          `SELECT rule_type, config_json, is_enabled
           FROM alert_rule WHERE tenant_id = 'default' ORDER BY rule_type`,
        )
        .all();
      expect(rules).toHaveLength(5);
      for (const rule of rules) {
        const config = JSON.parse(rule.config_json);
        expect(rule.is_enabled).toBe(1);
        expect(config).toMatchObject({
          configVersion: 1,
          scope: 'all',
          channelIds: [],
        });
        expect(['immediate', 'digest']).toContain(config.delivery);
      }
    } finally {
      database.close();
    }
  });

  it('keeps legacy events nullable and enforces tenant-inclusive delivery references', () => {
    const database = databaseThrough('0006_dns_authorization_cleanup.sql');
    try {
      database.exec(`
        INSERT INTO alert_rule
          (id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
        VALUES
          (7001, 'default', 'legacy-rule',
           '{"threshold":1,"channels":["legacy"]}', 1,
           '2026-08-18T00:00:00.000Z', '2026-08-18T00:00:00.000Z');
        INSERT INTO alert_event
          (id, tenant_id, alert_rule_id, domain, event_type, severity,
           detail, created_at, delivered_at, event_key)
        VALUES
          (7002, 'default', 7001, 'example.invalid', 'legacy-event', 'warn',
           NULL, '2026-08-18T01:00:00.000Z', NULL, NULL);
      `);
      database.exec(readMigration('0008_alerting.sql'));

      expect(
        database
          .prepare(
            `SELECT event_key, delivery_state FROM alert_event WHERE id = 7002`,
          )
          .get(),
      ).toEqual({ event_key: null, delivery_state: null });

      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-18T00:00:00.000Z');
        INSERT INTO alert_channel
          (tenant_id, channel_id, kind, enabled, target, created_at,
           last_attempt_at, last_outcome)
        VALUES
          ('default', 'operations', 'webhook', 1,
           'https://hooks.example.invalid/secret',
           '2026-08-18T00:00:00.000Z', NULL, NULL);
      `);

      database.exec(`
        INSERT INTO alert_delivery_attempt
          (tenant_id, attempt_id, event_id, digest_id, channel_id,
           attempt_number, at, outcome, status_code, detail)
        VALUES
          ('default', 'missing-channel-attempt', 7002, NULL,
           'removed-channel', 1, '2026-08-18T01:01:00.000Z',
           'permanent-failure', NULL, 'Channel removed-channel does not exist.');
      `);
      expect(
        database
          .prepare(
            `SELECT channel_id, outcome
             FROM alert_delivery_attempt
             WHERE tenant_id = 'default'
               AND attempt_id = 'missing-channel-attempt'`,
          )
          .get(),
      ).toEqual({
        channel_id: 'removed-channel',
        outcome: 'permanent-failure',
      });

      expect(() =>
        database.exec(`
          INSERT INTO alert_delivery_attempt
            (tenant_id, attempt_id, event_id, digest_id, channel_id,
             attempt_number, at, outcome, status_code, detail)
          VALUES
            ('tenant-b', 'attempt-1', 7002, NULL, 'operations', 1,
             '2026-08-18T01:01:00.000Z', 'delivered', 200, NULL);
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(':memory:');
  const migrations = readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith('.sql') && name <= lastMigration)
    .sort();
  for (const migration of migrations) {
    database.exec(readMigration(migration));
  }
  expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({
    foreign_keys: 1,
  });
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), 'utf8');
}
