import { readFileSync } from 'node:fs';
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
        r2_key TEXT NOT NULL,
        schema_generation TEXT NOT NULL,
        raw_size INTEGER,
        sha256 TEXT,
        authenticity_envelope_from TEXT,
        authenticity_spf_aligned INTEGER,
        authenticity_dkim_aligned INTEGER,
        authenticity_assessed_at TEXT,
        authenticity_detail TEXT
      );
      CREATE TABLE report_warning (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        warning_index INTEGER NOT NULL,
        code TEXT NOT NULL,
        path TEXT,
        message TEXT NOT NULL
      );
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, policy_domain,
        period_start, period_end, received_at, record_count, r2_key,
        schema_generation
      ) VALUES
        (1, 'tenant-a', 'dmarc-aggregate', 'Target receiver',
          'example.invalid', 100, 200, '2026-08-17T00:00:00.000Z', 1,
          'raw/dmarc-aggregate/2026-08-17/older.xml', 'rfc9990'),
        (2, 'tenant-a', 'tlsrpt', 'Unrelated receiver',
          'example.invalid', 300, 400, '2026-08-18T00:00:00.000Z', 1,
          'raw/tlsrpt/2026-08-18/newer.json', 'rfc8460');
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

describe('report evidence migration compatibility', () => {
  it('keeps legacy reports readable and rejects cross-tenant warning rows', async () => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(migration('0001_initial.sql'));
    sqlite.exec(migration('0003_report_discovery_method.sql'));
    sqlite.exec(`
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, discovery_method, period_start,
        period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        1, 'default', 'dmarc-aggregate', 'Example receiver',
        'reports@example.invalid', 'report-1', 'example.invalid', 'treewalk',
        100, 200, 'raw/dmarc-aggregate/2026-08-19/synthetic.xml',
        'rfc9990', '2026-08-19T00:00:00.000Z', 1
      );
    `);
    sqlite.exec(migration('0011_report_evidence.sql'));
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const [legacy] = await repository.listReportBrowserItems('default', {
      policyDomain: 'example.invalid',
      limit: 10,
    });

    expect(legacy.warnings.state).toBe('unavailable');
    expect(legacy.authenticity.label).toBe('Not recorded');
    expect(legacy.archive.downloadHref).toBe('/api/v1/reports/1/raw');

    sqlite.exec(
      "INSERT INTO tenant VALUES ('tenant-b', 'Tenant B', CURRENT_TIMESTAMP)",
    );
    expect(() =>
      sqlite.exec(`
        INSERT INTO report_warning (
          tenant_id, report_id, warning_index, code, path, message
        ) VALUES ('tenant-b', 1, 0, 'example', NULL, 'Must not cross tenants')
      `),
    ).toThrow('FOREIGN KEY constraint failed');
  });
});

function migration(name) {
  return readFileSync(
    new globalThis.URL(`../../../migrations/${name}`, import.meta.url),
    { encoding: 'utf8' },
  );
}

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
