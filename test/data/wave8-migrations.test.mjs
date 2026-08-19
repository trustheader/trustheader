import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('wave 8 migrations', () => {
  it('preserves legacy alert rows while adding the frozen retry and digest seams', () => {
    const database = databaseThrough('0008_alerting.sql');
    try {
      database.exec(`
        INSERT INTO alert_rule
          (id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
        VALUES
          (9001, 'default', 'legacy', '{}', 1,
           '2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
        INSERT INTO alert_event
          (id, tenant_id, alert_rule_id, domain, event_type, severity, detail,
           created_at, delivered_at, event_key, delivery_state)
        VALUES
          (9002, 'default', 9001, 'example.invalid', 'legacy', 'warn', NULL,
           '2026-08-19T00:00:00.000Z', NULL, NULL, NULL);
      `);

      database.exec(readMigration('0009_source_decisions.sql'));
      database.exec(readMigration('0010_alerting_state.sql'));

      expect(
        database
          .prepare(
            `SELECT domain, event_key, delivery_state, claim_token
             FROM alert_event WHERE tenant_id = 'default' AND id = 9002`,
          )
          .get(),
      ).toEqual({
        domain: 'example.invalid',
        event_key: null,
        delivery_state: null,
        claim_token: null,
      });
      expect(
        database
          .prepare('PRAGMA table_info(alert_event)')
          .all()
          .find((column) => column.name === 'domain'),
      ).toMatchObject({ notnull: 0 });

      database.exec(`
        INSERT INTO alert_digest
          (tenant_id, digest_id, period_start, period_end, state, channel_id)
        VALUES
          ('default', 'digest-1', '2026-08-18T00:00:00.000Z',
           '2026-08-19T00:00:00.000Z', 'pending', 'missing-channel');
        INSERT INTO alert_event
          (id, tenant_id, alert_rule_id, domain, event_type, severity, detail,
           created_at, delivered_at, event_key, delivery_state, claim_token)
        VALUES
          (9003, 'default', 9001, NULL, 'tenant-health', 'critical', NULL,
           '2026-08-19T01:00:00.000Z', NULL, 'tenant-health', 'pending',
           'claim-1');
        INSERT INTO alert_delivery_attempt
          (tenant_id, attempt_id, event_id, digest_id, channel_id,
           attempt_number, at, outcome, status_code, detail)
        VALUES
          ('default', 'channel-test', NULL, NULL, 'missing-channel', 1,
           '2026-08-19T01:01:00.000Z', 'delivered', 200, NULL);
        INSERT INTO alert_rule_evaluation
          (tenant_id, alert_rule_id, domain, last_evaluated_at)
        VALUES
          ('default', 9001, 'example.invalid', '2026-08-19T01:00:00.000Z');
      `);

      expect(() =>
        database.exec(`
          INSERT INTO alert_delivery_attempt
            (tenant_id, attempt_id, event_id, digest_id, channel_id,
             attempt_number, at, outcome, status_code, detail)
          VALUES
            ('default', 'invalid-both', 9003, 'digest-1', 'missing-channel', 1,
             '2026-08-19T01:01:00.000Z', 'delivered', 200, NULL);
        `),
      ).toThrow();
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('keeps old reports valid and rejects foreign warning rows', () => {
    const database = databaseThrough('0011_report_evidence.sql');
    try {
      expect(
        database
          .prepare(
            `SELECT raw_size, sha256, authenticity_spf_aligned,
                    authenticity_dkim_aligned
             FROM report LIMIT 1`,
          )
          .get(),
      ).toBeUndefined();

      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
        INSERT INTO report
          (id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end, r2_key,
           schema_generation, received_at, record_count)
        VALUES
          (9101, 'default', 'dmarc-aggregate', NULL,
           'reports@example.invalid', 'report-1', 'example.invalid', 1, 2,
           'archive/example.invalid/report-1', 'current',
           '2026-08-19T00:00:00.000Z', 1);
      `);

      expect(() =>
        database.exec(`
          INSERT INTO report_warning
            (tenant_id, report_id, warning_index, code, path, message)
          VALUES ('tenant-b', 9101, 0, 'mixed-case', NULL, 'Normalised enum');
        `),
      ).toThrow();
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('stops rather than fabricating a channel for an unexpected legacy digest', () => {
    const database = databaseThrough('0008_alerting.sql');
    try {
      database.exec(`
        INSERT INTO alert_digest
          (tenant_id, digest_id, period_start, period_end, state)
        VALUES
          ('default', 'legacy-digest', '2026-08-18T00:00:00.000Z',
           '2026-08-19T00:00:00.000Z', 'pending');
      `);
      database.exec(readMigration('0009_source_decisions.sql'));
      expect(() =>
        database.exec(readMigration('0010_alerting_state.sql')),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith('.sql') && name <= lastMigration)
    .sort()) {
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
