import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('report authenticity shape migration 0018', () => {
  it('accepts a complete assessment when trusted provenance is unavailable', () => {
    const database = databaseThrough0018();
    try {
      expect(() =>
        insertAssessedReport(database, 1801, nullProvenance()),
      ).not.toThrow();
      expect(
        database
          .prepare(
            `SELECT authenticity_provenance_source,
                    authenticity_provenance_observed_at,
                    authenticity_source_event_id,
                    authenticity_confidence_score,
                    authenticity_effective_disposition
             FROM report WHERE id = 1801`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: null,
        authenticity_provenance_observed_at: null,
        authenticity_source_event_id: null,
        authenticity_confidence_score: 50,
        authenticity_effective_disposition: 'include',
      });
    } finally {
      database.close();
    }
  });

  it.each([
    [
      'email routing activity',
      {
        source: 'email-routing-activity',
        observedAt: '2026-08-20T00:00:30.000Z',
        eventId: 'event-1802',
      },
    ],
    [
      'operator upload',
      {
        source: 'operator-upload',
        observedAt: '2026-08-20T00:00:30.000Z',
        eventId: null,
      },
    ],
  ])('preserves the complete %s assessed shape', (_label, provenance) => {
    const database = databaseThrough0018();
    try {
      expect(() =>
        insertAssessedReport(database, 1802, provenance),
      ).not.toThrow();
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it.each([
    ['partial assessment', `NULL, NULL, NULL, 50, NULL, 0, 'include'`],
    [
      'activity without event id',
      `'email-routing-activity', '2026-08-20T00:00:30.000Z', NULL, 50, 0, 0, 'include'`,
    ],
    [
      'upload with event id',
      `'operator-upload', '2026-08-20T00:00:30.000Z', 'forbidden', 50, 0, 0, 'include'`,
    ],
    [
      'observation without source',
      `NULL, '2026-08-20T00:00:30.000Z', NULL, 50, 0, 0, 'include'`,
    ],
  ])('rejects %s provenance or assessment', (_label, values) => {
    const database = databaseThrough0018();
    try {
      expect(() => insertReportSql(database, 1803, values)).toThrow(
        'partial report authenticity shape',
      );
    } finally {
      database.close();
    }
  });

  it('preserves report foreign keys, indexes, and unrelated triggers through 0018', () => {
    const database = databaseThrough0018();
    try {
      const triggerNames = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
        .all()
        .map((row) => row.name);
      const indexColumns = database
        .prepare('PRAGMA index_list(report)')
        .all()
        .map((index) =>
          database
            .prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
            .all()
            .map((column) => column.name),
        );

      expect(triggerNames).toEqual(
        expect.arrayContaining([
          'report_authenticity_shape_insert',
          'report_authenticity_shape_update',
          'failure_report_purge_blocks_report_insert',
          'report_authenticity_override_no_delete',
        ]),
      );
      expect(indexColumns).toContainEqual(['tenant_id', 'id']);
      expect(indexColumns).toContainEqual([
        'tenant_id',
        'report_type',
        'reporter_email',
        'external_report_id',
        'period_start',
        'period_end',
      ]);
      expect(indexColumns).toContainEqual([
        'tenant_id',
        'policy_domain',
        'report_type',
        'period_end',
        'authenticity_effective_disposition',
      ]);
      const ingestAddressIndexes = database
        .prepare('PRAGMA index_list(ingest_address)')
        .all()
        .map((index) => ({
          name: index.name,
          columns: database
            .prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
            .all()
            .map((column) => column.name),
          partial: index.partial,
        }));
      expect(ingestAddressIndexes).toContainEqual({
        name: 'ingest_address_by_kind_key',
        columns: ['address_kind', 'address_key'],
        partial: 0,
      });
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('adds distinct in-flight replay state and deterministic override order', () => {
    const database = databaseThrough0018();
    try {
      insertAssessedReport(database, 1804, nullProvenance());
      database.exec(`
        INSERT INTO report_authenticity_override (
          tenant_id, report_id, override_id, decision, reason, actor, at,
          commit_order
        ) VALUES
          ('default', 1804, 'override-a', 'include', 'Reviewed', 'operator',
           '2026-08-20T00:01:00.000Z', 1),
          ('default', 1804, 'override-z', 'exclude', 'Reviewed', 'operator',
           '2026-08-20T00:01:00.000Z', 2);
        INSERT INTO report_authenticity_replay (
          tenant_id, report_id, state, failure_detail, claim_token, updated_at
        ) VALUES (
          'default', 1804, 'in-flight', NULL, 'claim-1804',
          '2026-08-20T00:02:00.000Z'
        );
      `);

      expect(
        database
          .prepare(
            `SELECT override_id FROM report_authenticity_override
             WHERE tenant_id = 'default' AND report_id = 1804
             ORDER BY commit_order DESC`,
          )
          .all(),
      ).toEqual([{ override_id: 'override-z' }, { override_id: 'override-a' }]);
      expect(
        database
          .prepare(
            `SELECT state, claim_token FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 1804`,
          )
          .get(),
      ).toEqual({ state: 'in-flight', claim_token: 'claim-1804' });
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseThrough0018() {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter(
      (name) =>
        name.endsWith('.sql') && name <= '0018_report_authenticity_shape.sql',
    )
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), 'utf8'));
  }
  expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({
    foreign_keys: 1,
  });
  return database;
}

function nullProvenance() {
  return { source: null, observedAt: null, eventId: null };
}

function insertAssessedReport(database, id, provenance) {
  insertReportSql(
    database,
    id,
    `${sqlValue(provenance.source)}, ${sqlValue(provenance.observedAt)}, ${sqlValue(provenance.eventId)}, 50, 0, 0, 'include'`,
  );
}

function insertReportSql(database, id, authenticityValues) {
  database.exec(`
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count, authenticity_provenance_source,
      authenticity_provenance_observed_at, authenticity_source_event_id,
      authenticity_confidence_score, authenticity_flagged,
      authenticity_excluded_by_default, authenticity_effective_disposition
    ) VALUES (
      ${String(id)}, 'default', 'dmarc-aggregate',
      'reports@receiver.example.invalid', 'report-${String(id)}',
      'example.invalid', 1, 2,
      'raw/dmarc-aggregate/2026-08-20/report-${String(id)}.xml', 'rfc9990',
      '2026-08-20T00:00:00.000Z', 1, ${authenticityValues}
    );
  `);
}

function sqlValue(value) {
  return value === null ? 'NULL' : `'${value.replaceAll("'", "''")}'`;
}
