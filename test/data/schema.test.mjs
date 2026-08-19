import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { URL, fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TENANT_ID,
  assertTenantScopedSql,
  createTenantDataAccess,
  ensureDefaultTenant,
  resolveDefaultTenantId,
} from '../../src/data/tenant';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationPath = join(repositoryRoot, 'migrations', '0001_initial.sql');
const snapshotMigrationPath = join(
  repositoryRoot,
  'migrations',
  '0005_dns_snapshots.sql',
);
const expectedTables = [
  'tenant',
  'monitored_domain',
  'report',
  'dmarc_row',
  'dmarc_auth_dkim',
  'dmarc_auth_spf',
  'dmarc_override',
  'tlsrpt_policy',
  'tlsrpt_failure',
  'source',
  'source_label',
  'assessment_run',
  'assessment_finding',
  'mta_sts_policy',
  'alert_rule',
  'alert_event',
];
const tenantScopedRelationships = [
  ['dmarc_row', 'report', 'report_id', 'id'],
  ['dmarc_auth_dkim', 'dmarc_row', 'dmarc_row_id', 'id'],
  ['dmarc_auth_spf', 'dmarc_row', 'dmarc_row_id', 'id'],
  ['dmarc_override', 'dmarc_row', 'dmarc_row_id', 'id'],
  ['tlsrpt_policy', 'report', 'report_id', 'id'],
  ['tlsrpt_failure', 'tlsrpt_policy', 'tlsrpt_policy_id', 'id'],
  ['source_label', 'source', 'source_ip', 'ip'],
  ['assessment_finding', 'assessment_run', 'assessment_run_id', 'id'],
  ['alert_event', 'alert_rule', 'alert_rule_id', 'id'],
];

function readMigration() {
  return readFileSync(migrationPath, 'utf8');
}

function databaseWithMigration() {
  const database = new DatabaseSync(':memory:');
  database.exec(readMigration());
  expect(database.prepare('PRAGMA foreign_keys').get()).toMatchObject({
    foreign_keys: 1,
  });
  return database;
}

function databaseWithAllMigrations() {
  const database = new DatabaseSync(':memory:');
  const migrations = readdirSync(join(repositoryRoot, 'migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const migration of migrations) {
    database.exec(
      readFileSync(join(repositoryRoot, 'migrations', migration), 'utf8'),
    );
  }
  expect(database.prepare('PRAGMA foreign_keys').get()).toMatchObject({
    foreign_keys: 1,
  });
  return database;
}

function indexNames(database, table) {
  return database
    .prepare(`PRAGMA index_list(${table})`)
    .all()
    .map((index) => index.name);
}

function indexColumns(database, table) {
  return database
    .prepare(`PRAGMA index_list(${table})`)
    .all()
    .filter((index) => index.unique === 1)
    .map((index) =>
      database
        .prepare(`PRAGMA index_info(${index.name})`)
        .all()
        .map((column) => column.name),
    );
}

function hasTenantScopedForeignKey(
  database,
  childTable,
  parentTable,
  childColumn,
  parentColumn,
) {
  const foreignKeys = new Map();

  for (const row of database
    .prepare(`PRAGMA foreign_key_list(${childTable})`)
    .all()) {
    const columns = foreignKeys.get(row.id) ?? [];
    columns.push(row);
    foreignKeys.set(row.id, columns);
  }

  return [...foreignKeys.values()].some(
    (columns) =>
      columns.every((column) => column.table === parentTable) &&
      columns.some(
        (column) => column.from === 'tenant_id' && column.to === 'tenant_id',
      ) &&
      columns.some(
        (column) => column.from === childColumn && column.to === parentColumn,
      ),
  );
}

describe('initial D1 migration', () => {
  it('creates every contracted table with a non-null tenant key', () => {
    const database = databaseWithMigration();

    try {
      const tables = database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name);

      expect(tables).toEqual(expect.arrayContaining(expectedTables));

      for (const table of expectedTables) {
        const tenantColumn = database
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .find((column) => column.name === 'tenant_id');

        expect(tenantColumn).toMatchObject({ notnull: 1 });
      }
    } finally {
      database.close();
    }
  });

  it('enforces tenant-inclusive child relationships and parent keys', () => {
    const database = databaseWithMigration();

    try {
      for (const relationship of tenantScopedRelationships) {
        expect(hasTenantScopedForeignKey(database, ...relationship)).toBe(true);
      }

      for (const table of [
        'report',
        'dmarc_row',
        'tlsrpt_policy',
        'assessment_run',
        'alert_rule',
      ]) {
        expect(indexColumns(database, table)).toContainEqual([
          'tenant_id',
          'id',
        ]);
      }
      expect(indexColumns(database, 'source')).toContainEqual([
        'tenant_id',
        'ip',
      ]);
    } finally {
      database.close();
    }
  });

  it('rejects cross-tenant child references', () => {
    const database = databaseWithMigration();

    try {
      database.exec(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00Z'), ('tenant-b', 'B', '2026-01-01T00:00:00Z');",
      );
      database.exec(`
        INSERT INTO report (
          tenant_id, report_type, reporter_email, external_report_id, policy_domain,
          period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) VALUES (
          'tenant-a', 'dmarc-aggregate', 'reporter@example.invalid', 'report-1', 'example.invalid',
          1, 2, 'raw/dmarc-aggregate/2026-01-01/01H00000000000000000000000.xml', 'rfc9990',
          '2026-01-01T00:00:00Z', 1
        );
      `);

      expect(() =>
        database.exec(`
          INSERT INTO dmarc_row (
            tenant_id, report_id, source_ip, count, disposition, dkim_evaluated,
            spf_evaluated, header_from, envelope_from, envelope_to
          ) VALUES (
            'tenant-b', 1, '192.0.2.1', 1, 'none', 'pass', 'pass',
            'example.invalid', NULL, NULL
          );
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it('enforces the frozen report dedupe key', () => {
    const database = databaseWithMigration();
    const report = `
      INSERT INTO report (
        tenant_id, report_type, reporter_email, external_report_id, policy_domain,
        period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        'default', 'dmarc-aggregate', 'reporter@example.invalid', 'reused-id', 'example.invalid',
        1, 2, 'raw/dmarc-aggregate/2026-01-01/01H00000000000000000000000.xml', 'rfc9990',
        '2026-01-01T00:00:00Z', 1
      );
    `;

    try {
      database.exec(report);
      expect(() => database.exec(report)).toThrow();
    } finally {
      database.close();
    }
  });

  it('creates indexes for each contracted read pattern', () => {
    const database = databaseWithMigration();

    try {
      expect(indexNames(database, 'report')).toEqual(
        expect.arrayContaining([
          'report_by_tenant_domain_received_at',
          'report_by_tenant_received_at',
        ]),
      );
      expect(indexNames(database, 'dmarc_row')).toEqual(
        expect.arrayContaining([
          'dmarc_row_by_tenant_report',
          'dmarc_row_by_tenant_source_ip',
        ]),
      );
      expect(indexNames(database, 'dmarc_auth_dkim')).toContain(
        'dmarc_auth_dkim_by_tenant_row',
      );
      expect(indexNames(database, 'dmarc_auth_spf')).toContain(
        'dmarc_auth_spf_by_tenant_row',
      );
      expect(indexNames(database, 'dmarc_override')).toContain(
        'dmarc_override_by_tenant_row',
      );
      expect(indexNames(database, 'tlsrpt_policy')).toContain(
        'tlsrpt_policy_by_tenant_report',
      );
      expect(indexNames(database, 'tlsrpt_failure')).toContain(
        'tlsrpt_failure_by_tenant_policy',
      );
      expect(indexNames(database, 'source')).toContain(
        'source_by_tenant_last_seen',
      );
      expect(indexNames(database, 'assessment_run')).toContain(
        'assessment_run_by_tenant_domain_started_at',
      );
      expect(indexNames(database, 'assessment_finding')).toContain(
        'assessment_finding_by_tenant_run',
      );
      expect(indexNames(database, 'alert_event')).toEqual(
        expect.arrayContaining([
          'alert_event_by_tenant_domain_created_at',
          'alert_event_by_tenant_rule',
        ]),
      );
    } finally {
      database.close();
    }
  });

  it('is safe to apply repeatedly and seeds the default tenant once', () => {
    const database = new DatabaseSync(':memory:');

    try {
      database.exec(readMigration());
      database.exec(readMigration());

      expect(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM tenant WHERE tenant_id = 'default'",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('applies the snapshot migration after the baseline and cascades only derived snapshots on domain removal', () => {
    const database = databaseWithAllMigrations();

    try {
      expect(readFileSync(snapshotMigrationPath, 'utf8')).toContain(
        'domain_dns_snapshot_record',
      );
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-19T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO domain_dns_snapshot
          (tenant_id, id, domain, observed_at, trigger)
        VALUES ('default', 'snapshot-a', 'example.invalid',
                '2026-08-19T00:00:00Z', 'scheduled');
        INSERT INTO domain_dns_snapshot_record
          (tenant_id, snapshot_id, record_kind, lookup_name, record_type,
           selector_key, answer_index, state, value, preference, error_code)
        VALUES ('default', 'snapshot-a', 'dmarc', '_dmarc.example.invalid',
                'TXT', '', 0, 'present', '"v=DMARC1; p=none"', NULL, NULL);
        INSERT INTO assessment_run
          (tenant_id, domain, started_at, finished_at, score, grade)
        VALUES ('default', 'example.invalid', '2026-08-19T00:00:00Z',
                '2026-08-19T00:01:00Z', 100, 'A');
      `);

      database.exec(
        "DELETE FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'example.invalid'",
      );

      expect(
        database.prepare('SELECT id FROM domain_dns_snapshot').all(),
      ).toEqual([]);
      expect(
        database
          .prepare('SELECT snapshot_id FROM domain_dns_snapshot_record')
          .all(),
      ).toEqual([]);
      expect(
        database
          .prepare("SELECT tenant_id FROM tenant WHERE tenant_id = 'default'")
          .all(),
      ).toEqual([{ tenant_id: 'default' }]);
      expect(
        database
          .prepare(
            "SELECT domain FROM assessment_run WHERE tenant_id = 'default'",
          )
          .all(),
      ).toEqual([{ domain: 'example.invalid' }]);
    } finally {
      database.close();
    }
  });
});

describe('tenant-scoped data access', () => {
  it('defaults configurable tenant selection to the frozen default identifier', () => {
    expect(DEFAULT_TENANT_ID).toBe('default');
    expect(resolveDefaultTenantId()).toBe('default');
    expect(resolveDefaultTenantId('configured-tenant')).toBe(
      'configured-tenant',
    );
  });

  it('binds tenant_id on every repository query and bootstrap write', async () => {
    const calls = [];
    const statement = {
      bind(...values) {
        calls.push({ sql: statement.sql, values });
        return statement;
      },
      async first() {
        return null;
      },
      async all() {
        return { results: [] };
      },
      async run() {
        return {};
      },
    };
    const database = {
      prepare(sql) {
        statement.sql = sql;
        return statement;
      },
    };
    const access = createTenantDataAccess(database, 'tenant-a');

    await access.findMonitoredDomain('example.invalid');
    await access.listReportsForPolicyDomain('example.invalid', 25);
    await access.findReport(42);
    await access.listSources(25);
    await ensureDefaultTenant(database, 'configured-tenant');

    expect(calls).not.toHaveLength(0);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id');
      expect(typeof call.values[0]).toBe('string');
    }
  });

  it('rejects non-positive and oversized page sizes before preparing a query', async () => {
    let prepareCalls = 0;
    const database = {
      prepare() {
        prepareCalls += 1;
        throw new Error('query prepared unexpectedly');
      },
    };
    const access = createTenantDataAccess(database, 'tenant-a');

    await expect(
      access.listReportsForPolicyDomain('example.invalid', 0),
    ).rejects.toThrow('page size');
    await expect(access.listSources(101)).rejects.toThrow('page size');
    expect(prepareCalls).toBe(0);
  });

  it('rejects an unscoped statement and forbids direct D1 prepare calls outside the scope guard', () => {
    expect(() => assertTenantScopedSql('SELECT id FROM report')).toThrow(
      'tenant_id',
    );
    expect(() => assertTenantScopedSql('SELECT tenant_id FROM report')).toThrow(
      'tenant_id',
    );
    expect(() =>
      assertTenantScopedSql('UPDATE report SET tenant_id = ? WHERE id = ?'),
    ).toThrow('tenant_id');
    expect(() =>
      assertTenantScopedSql('SELECT id FROM report WHERE tenant_id = ?'),
    ).not.toThrow();

    const dataDirectory = join(repositoryRoot, 'src', 'data');
    const sourceFiles = readdirSync(dataDirectory, { recursive: true })
      .filter((entry) => entry.endsWith('.ts'))
      .map((entry) => join(dataDirectory, entry));
    const source = sourceFiles
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    const directPrepareCalls = [...source.matchAll(/\.prepare\(/g)];
    const queryStrings = [...source.matchAll(/`([\s\S]*?)`/g)]
      .map((match) => match[1])
      .filter((query) => /\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(query));

    expect(directPrepareCalls).toHaveLength(1);
    expect(queryStrings).not.toHaveLength(0);
    for (const query of queryStrings) {
      expect(() => assertTenantScopedSql(query)).not.toThrow();
    }
  });
});
