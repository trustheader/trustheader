import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { createD1ReportsFeatureRepository } from '../../../src/features/reports/repository.ts';

let sqlite;

afterEach(() => sqlite?.close());

describe('report browser D1 filtering', () => {
  it('finds an older matching report before applying the page limit', async () => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_type TEXT NOT NULL,
        reporter_org TEXT,
        policy_domain TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        r2_key TEXT NOT NULL
      );
      INSERT INTO report VALUES
        (1, 'tenant-a', 'dmarc-aggregate', 'Target receiver',
          'example.invalid', 100, 200, '2026-08-17T00:00:00.000Z', 1,
          'raw/dmarc-aggregate/2026-08-17/older.xml'),
        (2, 'tenant-a', 'tlsrpt', 'Unrelated receiver',
          'example.invalid', 300, 400, '2026-08-18T00:00:00.000Z', 1,
          'raw/tlsrpt/2026-08-18/newer.json');
    `);
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const reports = await repository.listReportBrowserItems('tenant-a', {
      policyDomain: 'example.invalid',
      reporter: 'target',
      reportType: 'dmarc-aggregate',
      periodStart: 150,
      periodEnd: 250,
      limit: 1,
    });

    expect(reports.map(({ id }) => id)).toEqual([1]);
  });
});

describe('source volume D1 classification', () => {
  it('keeps unknown evaluated values out of the pass and fail denominator', async () => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        period_end INTEGER NOT NULL
      );
      CREATE TABLE dmarc_row (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        source_ip TEXT NOT NULL,
        count INTEGER NOT NULL,
        dkim_evaluated TEXT NOT NULL,
        spf_evaluated TEXT NOT NULL
      );
      CREATE TABLE source (
        tenant_id TEXT NOT NULL,
        ip TEXT NOT NULL,
        as_org TEXT,
        provider_key TEXT
      );
      INSERT INTO report VALUES (1, 'tenant-a', 'example.invalid', 200);
      INSERT INTO dmarc_row VALUES
        (1, 'tenant-a', 1, '192.0.2.30', 6, 'temperror', 'fail'),
        (2, 'tenant-a', 1, '192.0.2.30', 4, 'pass', 'unknown');
    `);
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const projection = await repository.getSourceVolume(
      'tenant-a',
      'example.invalid',
      1,
    );

    expect(projection.rows[0]).toMatchObject({
      totalMessages: 10,
      passMessages: 4,
      failMessages: 0,
      unknownMessages: 6,
      alignedPassRate: 100,
    });
  });
});

function database(connection) {
  return {
    prepare(sql) {
      const statement = connection.prepare(sql);
      let bindings = [];
      const adapter = {
        bind(...values) {
          bindings = values;
          return adapter;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings) });
        },
        run() {
          statement.run(...bindings);
          return Promise.resolve({});
        },
      };
      return adapter;
    },
  };
}
