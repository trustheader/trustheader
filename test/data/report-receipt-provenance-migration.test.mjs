import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('Email Routing receipt provenance migration 0020', () => {
  it('accepts an honest receipt with no unavailable platform event id', () => {
    const database = databaseThrough0020();
    try {
      expect(() => insertReport(database, null)).not.toThrow();
      expect(
        database
          .prepare(
            `SELECT authenticity_provenance_source,
                    authenticity_provenance_observed_at,
                    authenticity_source_event_id
             FROM report WHERE id = 2001`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: 'email-routing-activity',
        authenticity_provenance_observed_at: '2026-08-20T00:00:00.000Z',
        authenticity_source_event_id: null,
      });
    } finally {
      database.close();
    }
  });

  it('preserves an available event id and rejects incomplete source shapes', () => {
    const database = databaseThrough0020();
    try {
      expect(() => insertReport(database, 'event-2001')).not.toThrow();
      expect(() =>
        insertReportSql(
          database,
          2002,
          `'email-routing-activity', NULL, NULL, 50, 1, 0, 'include'`,
        ),
      ).toThrow('partial report authenticity shape');
      expect(() =>
        insertReportSql(
          database,
          2003,
          `'operator-upload', '2026-08-20T00:00:00.000Z', 'forbidden', 50, 1, 0, 'include'`,
        ),
      ).toThrow('partial report authenticity shape');
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseThrough0020() {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter(
      (name) =>
        name.endsWith('.sql') &&
        name <= '0020_email_routing_receipt_provenance.sql',
    )
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), 'utf8'));
  }
  expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({
    foreign_keys: 1,
  });
  return database;
}

function insertReport(database, eventId) {
  insertReportSql(
    database,
    2001,
    `'email-routing-activity', '2026-08-20T00:00:00.000Z', ${sqlValue(eventId)}, 50, 1, 0, 'include'`,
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
