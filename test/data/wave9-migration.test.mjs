import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('wave 9 migration 0012', () => {
  it('applies every frozen schema and preserves the applied foreign keys', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'ingest_address',
          'domain_change',
          'dkim_selector_provenance',
          'report_authenticity_reason',
          'report_authenticity_override',
          'report_authenticity_replay',
          'alert_event_channel',
        ]),
      );
      expect(column(database, 'alert_digest', 'period_end')).toMatchObject({
        notnull: 0,
      });
      expect(column(database, 'alert_rule_evaluation', 'domain')).toMatchObject(
        {
          notnull: 0,
        },
      );
      expect(
        column(database, 'alert_rule_evaluation', 'scope_kind'),
      ).toMatchObject({
        notnull: 1,
      });
      for (const name of [
        'authenticity_provenance_source',
        'authenticity_provenance_observed_at',
        'authenticity_source_event_id',
        'authenticity_confidence_score',
        'authenticity_flagged',
        'authenticity_excluded_by_default',
        'authenticity_effective_disposition',
      ]) {
        expect(column(database, 'report', name)).toMatchObject({ notnull: 0 });
      }
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(foreignKeyTargets(database, 'alert_digest_member')).toContain(
        'alert_digest',
      );
      expect(foreignKeyTargets(database, 'alert_delivery_attempt')).toContain(
        'alert_digest',
      );
      expect(
        foreignKeys(database, 'alert_digest_member')
          .filter((item) => item.table === 'alert_digest')
          .map((item) => ({ from: item.from, to: item.to })),
      ).toEqual(
        expect.arrayContaining([
          { from: 'tenant_id', to: 'tenant_id' },
          { from: 'digest_id', to: 'digest_id' },
          { from: 'channel_id', to: 'channel_id' },
        ]),
      );
      expect(
        database
          .prepare('PRAGMA index_list(report)')
          .all()
          .map((item) => item.name),
      ).toEqual(
        expect.arrayContaining([
          'report_by_tenant_domain_received_at',
          'report_by_tenant_received_at',
          'report_by_tenant_receiver_discovery_method',
        ]),
      );
    } finally {
      database.close();
    }
  });

  it('backfills address identities and retains tombstones outside monitored_domain', () => {
    const database = databaseThrough('0011_report_evidence.sql');
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'active.example.invalid', '2026-08-19T00:00:00Z',
           'central', '111111111111111111111111111111111111111111111111', 1),
          ('default', 'inactive.example.invalid', '2026-08-19T00:00:00Z',
           'per-zone', '222222222222222222222222222222222222222222222222', 0);
      `);
      database.exec(readMigration('0012_wave9.sql'));

      expect(
        database
          .prepare(
            `SELECT policy_domain, address_kind, address_key, state
             FROM ingest_address ORDER BY policy_domain`,
          )
          .all(),
      ).toEqual([
        {
          policy_domain: 'active.example.invalid',
          address_kind: 'central-token',
          address_key: '111111111111111111111111111111111111111111111111',
          state: 'active',
        },
        {
          policy_domain: 'inactive.example.invalid',
          address_kind: 'per-zone-domain',
          address_key: 'inactive.example.invalid',
          state: 'inactive',
        },
      ]);
      database.exec(`
        UPDATE ingest_address SET state = 'removed'
        WHERE tenant_id = 'default' AND policy_domain = 'active.example.invalid';
        DELETE FROM monitored_domain
        WHERE tenant_id = 'default' AND domain = 'active.example.invalid';
      `);
      expect(
        database
          .prepare(
            `SELECT state FROM ingest_address
             WHERE policy_domain = 'active.example.invalid'`,
          )
          .get(),
      ).toEqual({ state: 'removed' });
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('enforces active address uniqueness without merging inactive history', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00Z');
        INSERT INTO ingest_address
          (tenant_id, policy_domain, ingest_mode, address_kind, address_key,
           state, created_at, updated_at)
        VALUES
          ('default', 'one.example.invalid', 'central', 'central-token',
           'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'active',
           '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z'),
          ('tenant-b', 'two.example.invalid', 'central', 'central-token',
           'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'inactive',
           '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z');
      `);
      expect(() =>
        database.exec(`
          UPDATE ingest_address SET state = 'active'
          WHERE tenant_id = 'tenant-b' AND policy_domain = 'two.example.invalid';
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it('uses partial indexes for domain and tenant evaluation identities', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      database.exec(`
        INSERT INTO alert_rule_evaluation
          (tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at)
        SELECT 'default', id, 'tenant', NULL, '2026-08-19T00:00:00Z'
        FROM alert_rule WHERE rule_type = 'ingest-pipeline-health';
      `);
      expect(() =>
        database.exec(`
          INSERT INTO alert_rule_evaluation
            (tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at)
          SELECT 'default', id, 'tenant', NULL, '2026-08-19T00:01:00Z'
          FROM alert_rule WHERE rule_type = 'ingest-pipeline-health';
        `),
      ).toThrow();
      database.exec(`
        INSERT INTO alert_rule_evaluation
          (tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at)
        SELECT 'default', id, 'domain', 'one.example.invalid',
               '2026-08-19T00:00:00Z'
        FROM alert_rule WHERE rule_type = 'new-sender';
      `);
      expect(() =>
        database.exec(`
          INSERT INTO alert_rule_evaluation
            (tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at)
          SELECT 'default', id, 'domain', 'one.example.invalid',
                 '2026-08-19T00:01:00Z'
          FROM alert_rule WHERE rule_type = 'new-sender';
        `),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO alert_rule_evaluation
            (tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at)
          SELECT 'default', id, 'tenant', 'fabricated.example.invalid',
                 '2026-08-19T00:01:00Z'
          FROM alert_rule WHERE rule_type = 'new-sender';
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it('enforces one open digest and keeps its child foreign keys valid', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      const ruleId = database
        .prepare("SELECT id FROM alert_rule WHERE rule_type = 'new-sender'")
        .get().id;
      database
        .prepare(
          `INSERT INTO alert_event
             (id, tenant_id, alert_rule_id, domain, event_type, severity,
              detail, created_at, delivered_at, event_key, delivery_state,
              claim_token)
           VALUES (12003, 'default', ?, 'example.invalid', 'new-sender',
                   'warn', NULL, '2026-08-19T00:00:00Z', NULL, 'event-3',
                   'pending', 'claim-3')`,
        )
        .run(ruleId);
      database.exec(`
        INSERT INTO alert_digest
          (tenant_id, digest_id, channel_id, period_start, period_end, state)
        VALUES ('default', 'open-1', 'operations',
                '2026-08-19T00:00:00Z', NULL, 'open');
        INSERT INTO alert_digest_member
          (tenant_id, digest_id, event_id, channel_id)
        VALUES ('default', 'open-1', 12003, 'operations');
      `);
      expect(() =>
        database.exec(`
          INSERT INTO alert_digest
            (tenant_id, digest_id, channel_id, period_start, period_end, state)
          VALUES ('default', 'open-2', 'operations',
                  '2026-08-19T00:00:00Z', NULL, 'open');
        `),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO alert_digest
            (tenant_id, digest_id, channel_id, period_start, period_end, state)
          VALUES ('default', 'bad-pending', 'other',
                  '2026-08-19T00:00:00Z', NULL, 'pending');
        `),
      ).toThrow();
      database.exec(`
        UPDATE alert_digest
        SET state = 'pending', period_end = '2026-08-20T00:00:00Z'
        WHERE tenant_id = 'default' AND digest_id = 'open-1';
        INSERT INTO alert_delivery_attempt
          (tenant_id, attempt_id, event_id, digest_id, channel_id,
           attempt_number, at, outcome, status_code, detail)
        VALUES ('default', 'attempt-1', NULL, 'open-1', 'operations', 1,
                '2026-08-20T00:01:00Z', 'delivered', 202, NULL);
      `);
      for (const statement of [
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', 'open-1', 12003, 'operations')`,
        `DELETE FROM alert_digest_member
         WHERE tenant_id = 'default' AND digest_id = 'open-1'`,
      ]) {
        expect(() => database.exec(statement)).toThrow(
          'digest membership is frozen after close',
        );
      }
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('retains event obligations after a channel is deleted', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      const ruleId = database
        .prepare("SELECT id FROM alert_rule WHERE rule_type = 'new-sender'")
        .get().id;
      database
        .prepare(
          `INSERT INTO alert_event
             (id, tenant_id, alert_rule_id, domain, event_type, severity,
              detail, created_at, delivered_at, event_key, delivery_state,
              claim_token)
           VALUES (12001, 'default', ?, 'example.invalid', 'new-sender',
                   'warn', NULL, '2026-08-19T00:00:00Z', NULL, 'event-1',
                   'pending', 'claim-1')`,
        )
        .run(ruleId);
      database.exec(`
        INSERT INTO alert_channel
          (tenant_id, channel_id, kind, enabled, target, created_at)
        VALUES ('default', 'operations', 'webhook', 1,
                'https://hooks.example.invalid/path',
                '2026-08-19T00:00:00Z');
        INSERT INTO alert_event_channel
          (tenant_id, event_id, channel_id, state, resolved_at)
        VALUES ('default', 12001, 'operations', 'pending', NULL);
        DELETE FROM alert_channel
        WHERE tenant_id = 'default' AND channel_id = 'operations';
      `);
      expect(
        database.prepare('SELECT channel_id FROM alert_event_channel').all(),
      ).toEqual([{ channel_id: 'operations' }]);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('keeps legacy reports nullable and rejects cross-tenant authenticity children', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00Z');
        INSERT INTO report
          (id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end, r2_key,
           schema_generation, received_at, record_count)
        VALUES (12002, 'default', 'dmarc-aggregate', NULL,
                'reports@example.invalid', 'report-1', 'example.invalid', 1, 2,
                'archive/example.invalid/report-1', 'rfc9990',
                '2026-08-19T00:00:00Z', 1);
      `);
      expect(
        database
          .prepare(
            `SELECT authenticity_provenance_source,
                    authenticity_confidence_score,
                    authenticity_effective_disposition
             FROM report WHERE id = 12002`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: null,
        authenticity_confidence_score: null,
        authenticity_effective_disposition: null,
      });
      for (const statement of [
        `INSERT INTO report_authenticity_reason
           (tenant_id, report_id, reason_index, code, signal, detail)
         VALUES ('tenant-b', 12002, 0, 'reason', 'unknown', 'Unavailable')`,
        `INSERT INTO report_authenticity_override
           (tenant_id, report_id, override_id, decision, reason, actor, at)
         VALUES ('tenant-b', 12002, 'override-1', 'include', 'Reviewed',
                 'operator@example.invalid', '2026-08-19T00:01:00Z')`,
        `INSERT INTO report_authenticity_replay
           (tenant_id, report_id, state, failure_detail, updated_at)
         VALUES ('tenant-b', 12002, 'pending', NULL,
                 '2026-08-19T00:01:00Z')`,
      ]) {
        expect(() => database.exec(statement)).toThrow();
      }
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('rejects partial and source-inconsistent authenticity rows', () => {
    const database = databaseThrough('0012_wave9.sql');
    try {
      database.exec(`
        INSERT INTO report
          (id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end, r2_key,
           schema_generation, received_at, record_count)
        VALUES (12004, 'default', 'dmarc-aggregate', NULL,
                'reports@example.invalid', 'report-4', 'example.invalid', 1, 2,
                'raw/dmarc-aggregate/2026-08-19/report-4.xml', 'rfc9990',
                '2026-08-19T00:00:00Z', 1);
      `);
      expect(() =>
        database.exec(`
          UPDATE report
          SET authenticity_provenance_source = 'email-routing-activity'
          WHERE id = 12004;
        `),
      ).toThrow('partial report authenticity shape');
      expect(() =>
        database.exec(`
          UPDATE report
          SET authenticity_provenance_source = 'operator-upload',
              authenticity_provenance_observed_at = '2026-08-19T00:00:00Z',
              authenticity_source_event_id = 'must-be-null-for-upload',
              authenticity_confidence_score = 50,
              authenticity_flagged = 0,
              authenticity_excluded_by_default = 0,
              authenticity_effective_disposition = 'include'
          WHERE id = 12004;
        `),
      ).toThrow('partial report authenticity shape');
      database.exec(`
        UPDATE report
        SET authenticity_provenance_source = 'email-routing-activity',
            authenticity_provenance_observed_at = '2026-08-19T00:00:00Z',
            authenticity_source_event_id = 'activity-event-1',
            authenticity_confidence_score = 50,
            authenticity_flagged = 0,
            authenticity_excluded_by_default = 0,
            authenticity_effective_disposition = 'include'
        WHERE id = 12004;
      `);
      database.exec(`
        INSERT INTO report_authenticity_override
          (tenant_id, report_id, override_id, decision, reason, actor, at)
        VALUES
          ('default', 12004, 'override-include', 'include', 'Reviewed',
           'operator@example.invalid', '2026-08-19T00:01:00Z'),
          ('default', 12004, 'override-clear', 'clear', 'Restored default',
           'operator@example.invalid', '2026-08-19T00:02:00Z');
      `);
      for (const statement of [
        `UPDATE report_authenticity_override SET reason = 'Changed'
         WHERE override_id = 'override-include'`,
        `DELETE FROM report_authenticity_override
         WHERE override_id = 'override-include'`,
      ]) {
        expect(() => database.exec(statement)).toThrow(
          'report authenticity overrides are append-only',
        );
      }
      for (const statement of [
        `INSERT INTO report_authenticity_replay
           (tenant_id, report_id, state, failure_detail, updated_at)
         VALUES ('default', 12004, 'pending', 'must-be-null',
                 '2026-08-19T00:03:00Z')`,
        `INSERT INTO report_authenticity_replay
           (tenant_id, report_id, state, failure_detail, updated_at)
         VALUES ('default', 12004, 'failed', NULL,
                 '2026-08-19T00:03:00Z')`,
      ]) {
        expect(() => database.exec(statement)).toThrow();
      }
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('rejects an invalid legacy active value without leaving guard state', () => {
    const database = databaseThrough('0011_report_evidence.sql');
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'invalid.example.invalid',
                '2026-08-19T00:00:00Z', 'central',
                '333333333333333333333333333333333333333333333333', 2);
      `);
      expect(() =>
        applyMigrationAtomically(database, '0012_wave9.sql'),
      ).toThrow();
      expect(
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'table'
               AND name = 'migration_0012_monitored_domain_guard'`,
          )
          .get(),
      ).toBeUndefined();
      expect(column(database, 'report', 'authenticity_provenance_source')).toBe(
        undefined,
      );
    } finally {
      database.close();
    }
  });

  it('fails visibly when an unexpected legacy digest exists', () => {
    const database = databaseThrough('0011_report_evidence.sql');
    try {
      database.exec(`
        INSERT INTO alert_digest
          (tenant_id, digest_id, channel_id, period_start, period_end, state)
        VALUES ('default', 'unexpected', 'operations',
                '2026-08-18T00:00:00Z', '2026-08-19T00:00:00Z', 'pending');
      `);
      expect(() =>
        applyMigrationAtomically(database, '0012_wave9.sql'),
      ).toThrow();
      expect(
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'table' AND name = 'migration_0012_empty_guard'`,
          )
          .get(),
      ).toBeUndefined();
      expect(column(database, 'report', 'authenticity_provenance_source')).toBe(
        undefined,
      );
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

function applyMigrationAtomically(database, name) {
  database.exec('BEGIN');
  try {
    database.exec(readMigration(name));
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function column(database, table, name) {
  return database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .find((item) => item.name === name);
}

function foreignKeyTargets(database, table) {
  return foreignKeys(database, table).map((item) => item.table);
}

function foreignKeys(database, table) {
  return database.prepare(`PRAGMA foreign_key_list(${table})`).all();
}
