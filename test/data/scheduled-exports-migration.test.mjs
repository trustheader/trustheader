import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const repositoryRoot = join(import.meta.dirname, '..', '..');
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('scheduled export migration 0022', () => {
  it('adds tenant-scoped schedules, runs and R2 artifact metadata', () => {
    const database = databaseThrough0022();
    try {
      expect(tableNames(database)).toEqual([
        'export_artifact',
        'export_run',
        'export_schedule',
      ]);
      expect(column(database, 'export_schedule', 'tenant_id')).toMatchObject({
        notnull: 1,
      });
      expect(column(database, 'export_run', 'period_key')).toMatchObject({
        notnull: 1,
      });
      expect(column(database, 'export_artifact', 'r2_key')).toMatchObject({
        notnull: 1,
      });
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('enforces the tenant plus schedule plus period claim identity', () => {
    const database = databaseThrough0022();
    try {
      insertSchedule(database, 'tenant-a', 'schedule-1');
      insertRun(database, 'tenant-a', 'schedule-1', 'period-1');
      expect(() =>
        insertRun(database, 'tenant-a', 'schedule-1', 'period-1'),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO export_run
            (tenant_id, schedule_id, period_key, period_start, period_end,
             state, claimed_at)
          VALUES
            ('tenant-b', 'schedule-1', 'period-1',
             '2026-08-01T00:00:00.000Z', '2026-08-02T00:00:00.000Z',
             'running', '2026-08-02T00:00:00.000Z');
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it('keeps failure state retryable and ties artifact metadata to an R2 key', () => {
    const database = databaseThrough0022();
    try {
      insertSchedule(database, 'tenant-a', 'schedule-1');
      insertRun(database, 'tenant-a', 'schedule-1', 'period-1');
      database.exec(`
        UPDATE export_run
        SET state = 'failed', failure_detail = 'recipient not allowed'
        WHERE tenant_id = 'tenant-a'
          AND schedule_id = 'schedule-1'
          AND period_key = 'period-1';
      `);
      expect(
        database
          .prepare(
            `SELECT state, failure_detail FROM export_run
             WHERE tenant_id = 'tenant-a' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toEqual({ state: 'failed', failure_detail: 'recipient not allowed' });
      database.exec(`
        INSERT INTO export_run
          (tenant_id, schedule_id, period_key, period_start, period_end,
           state, claimed_at)
        VALUES
          ('tenant-a', 'schedule-1', 'period-2',
           '2026-08-02T00:00:00.000Z', '2026-08-03T00:00:00.000Z',
           'running', '2026-08-03T00:00:00.000Z');
        INSERT INTO export_artifact
          (tenant_id, artifact_id, schedule_id, period_key, kind, r2_key,
           filename, content_type, byte_length, created_at)
        VALUES
          ('tenant-a', 'artifact-1', 'schedule-1', 'period-2', 'json',
           'exports/tenant-a/schedule-1/period-2/json-artifact-1',
           'scheduled.json', 'application/json; charset=utf-8', 2,
           '2026-08-03T00:01:00.000Z');
      `);
      expect(
        database
          .prepare(
            `SELECT r2_key FROM export_artifact
             WHERE tenant_id = 'tenant-a' AND artifact_id = 'artifact-1'`,
          )
          .get(),
      ).toEqual({
        r2_key: 'exports/tenant-a/schedule-1/period-2/json-artifact-1',
      });
      expect(() =>
        database.exec(`
          INSERT INTO export_artifact
            (tenant_id, artifact_id, schedule_id, period_key, kind, r2_key,
             filename, content_type, byte_length, created_at)
          VALUES
            ('tenant-b', 'artifact-foreign', 'schedule-1', 'period-2', 'json',
             'exports/foreign', 'foreign.json', 'application/json', 2,
             '2026-08-03T00:01:00.000Z');
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

function databaseThrough0022() {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter(
      (name) => name.endsWith('.sql') && name <= '0022_scheduled_exports.sql',
    )
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), 'utf8'));
  }
  database
    .prepare(
      'INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)',
    )
    .run('tenant-a', 'tenant-a', '2026-08-01T00:00:00.000Z');
  expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({
    foreign_keys: 1,
  });
  return database;
}

function insertSchedule(database, tenantId, scheduleId) {
  database
    .prepare(
      `INSERT INTO export_schedule
         (tenant_id, schedule_id, scope_kind, cadence_unit, cadence_interval,
          at_utc, anchor_at, enabled, created_at, updated_at)
       VALUES (?, ?, 'all-domains', 'day', 1, '00:00',
               '2026-08-01T00:00:00.000Z', 1,
               '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    )
    .run(tenantId, scheduleId);
}

function insertRun(database, tenantId, scheduleId, periodKey) {
  database
    .prepare(
      `INSERT INTO export_run
         (tenant_id, schedule_id, period_key, period_start, period_end,
          state, claimed_at)
       VALUES (?, ?, ?, '2026-08-01T00:00:00.000Z',
               '2026-08-02T00:00:00.000Z', 'running',
               '2026-08-02T00:00:00.000Z')`,
    )
    .run(tenantId, scheduleId, periodKey);
}

function tableNames(database) {
  return database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'export_%' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
}

function column(database, table, name) {
  return database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .find((item) => item.name === name);
}
