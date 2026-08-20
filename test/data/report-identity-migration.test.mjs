import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');
const graphTables = [
  'report',
  'dmarc_row',
  'dmarc_auth_dkim',
  'dmarc_auth_spf',
  'dmarc_override',
  'tlsrpt_policy',
  'tlsrpt_failure',
  'report_warning',
  'report_authenticity_reason',
  'report_authenticity_override',
  'report_authenticity_replay',
  'dmarc_failure_report',
];

describe('report identity migration 0016', () => {
  it('stores independently retrievable aggregate and failure reports with the same external identity', () => {
    const database = databaseThrough();

    try {
      insertReport(database, {
        reportType: 'dmarc-aggregate',
        r2Key: 'raw/dmarc-aggregate/2026-08-20/aggregate.xml',
      });
      insertReport(database, {
        reportType: 'dmarc-failure',
        r2Key: 'raw/dmarc-failure/2026-08-20/failure.eml',
      });

      expect(
        database
          .prepare(
            `SELECT report_type, r2_key
             FROM report
             WHERE tenant_id = 'default'
               AND reporter_email = 'reporter@example.invalid'
               AND external_report_id = 'shared-external-id'
               AND period_start = 100
               AND period_end = 200
             ORDER BY report_type`,
          )
          .all(),
      ).toEqual([
        {
          report_type: 'dmarc-aggregate',
          r2_key: 'raw/dmarc-aggregate/2026-08-20/aggregate.xml',
        },
        {
          report_type: 'dmarc-failure',
          r2_key: 'raw/dmarc-failure/2026-08-20/failure.eml',
        },
      ]);
    } finally {
      database.close();
    }
  });

  it('deduplicates replay within one report type', () => {
    const database = databaseThrough();

    try {
      insertReport(database, {
        reportType: 'dmarc-failure',
        r2Key: 'raw/dmarc-failure/2026-08-20/original.eml',
      });
      insertReport(database, {
        reportType: 'dmarc-failure',
        r2Key: 'raw/dmarc-failure/2026-08-20/replay.eml',
      });

      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM report
             WHERE tenant_id = 'default'
               AND report_type = 'dmarc-failure'
               AND reporter_email = 'reporter@example.invalid'
               AND external_report_id = 'shared-external-id'
               AND period_start = 100
               AND period_end = 200`,
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('round-trips the complete populated dependency graph and catalog', () => {
    const database = databaseThrough('0015_mta_sts_legacy_none.sql');

    try {
      seedCompleteReportGraph(database);
      const rowsBefore = graphRows(database);
      const columnsBefore = graphColumnInventory(database);
      const indexesBefore = graphIndexInventory(database);
      const triggersBefore = graphTriggerInventory(database);
      const foreignKeysBefore = graphForeignKeyInventory(database);
      const reportCountsBefore = reportCounts(database);

      database.exec('BEGIN');
      database.exec(readMigration('0016_report_identity.sql'));
      database.exec('COMMIT');

      expect(graphRows(database)).toEqual(rowsBefore);
      expect(graphColumnInventory(database)).toEqual(columnsBefore);
      expect(graphTriggerInventory(database)).toEqual(triggersBefore);
      expect(graphForeignKeyInventory(database)).toEqual(foreignKeysBefore);
      expect(reportCounts(database)).toEqual(reportCountsBefore);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE name LIKE 'migration_0016_%'`,
          )
          .all(),
      ).toEqual([]);

      const indexesAfter = graphIndexInventory(database);
      expect(indexesAfter).toEqual(
        indexesBefore.map((index) =>
          index.table === 'report' &&
          index.columns.join(',') ===
            'tenant_id,reporter_email,external_report_id,period_start,period_end'
            ? {
                ...index,
                columns: [
                  'tenant_id',
                  'report_type',
                  'reporter_email',
                  'external_report_id',
                  'period_start',
                  'period_end',
                ],
              }
            : index,
        ),
      );
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter(
      (name) =>
        name.endsWith('.sql') &&
        (lastMigration === undefined || name <= lastMigration),
    )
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

function insertReport(database, { reportType, r2Key }) {
  database
    .prepare(
      `INSERT OR IGNORE INTO report (
         tenant_id, report_type, reporter_email, external_report_id,
         policy_domain, period_start, period_end, r2_key, schema_generation,
         received_at, record_count
       ) VALUES (
         'default', ?, 'reporter@example.invalid', 'shared-external-id',
         'example.invalid', 100, 200, ?, 'rfc9990',
         '2026-08-20T00:00:00Z', 1
       )`,
    )
    .run(reportType, r2Key);
}

function seedCompleteReportGraph(database) {
  database.exec(`
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count, discovery_method, raw_size,
      sha256, authenticity_envelope_from, authenticity_spf_aligned,
      authenticity_dkim_aligned, authenticity_assessed_at, authenticity_detail,
      authenticity_provenance_source, authenticity_provenance_observed_at,
      authenticity_source_event_id, authenticity_confidence_score,
      authenticity_flagged, authenticity_excluded_by_default,
      authenticity_effective_disposition
    ) VALUES (
      1601, 'default', 'dmarc-aggregate', 'Example Reporter',
      'aggregate@example.invalid', 'aggregate-row', 'example.invalid', 100, 200,
      'raw/dmarc-aggregate/2026-08-20/aggregate.xml', 'rfc9990',
      '2026-08-20T00:00:00Z', 1, 'treewalk', 512,
      '${'0'.repeat(64)}', 'bounce@example.invalid', 1, 0,
      '2026-08-20T00:01:00Z', 'safe detail', 'operator-upload',
      '2026-08-20T00:00:30Z', NULL, 75, 1, 1, 'exclude'
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count
    ) VALUES (
      1602, 'default', 'tlsrpt', 'tls@example.invalid', 'tls-row',
      'example.invalid', 100, 200, 'raw/tlsrpt/2026-08-20/tls.json',
      'rfc8460', '2026-08-20T00:00:00Z', 1
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count
    ) VALUES (
      1603, 'default', 'dmarc-failure', 'failure@example.invalid',
      'failure-row', 'example.invalid', 100, 200,
      'raw/dmarc-failure/2026-08-20/failure.eml', 'rfc9991',
      '2026-08-20T00:00:00Z', 1
    );

    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
    ) VALUES (
      1610, 'default', 1601, '192.0.2.1', 1, 'none', 'pass', 'fail',
      'example.invalid', NULL, NULL
    );
    INSERT INTO dmarc_auth_dkim
      (tenant_id, dmarc_row_id, domain, selector, result, human_result)
    VALUES
      ('default', 1610, 'example.invalid', 'selector', 'pass', NULL),
      ('default', 1610, 'example.invalid', 'selector-2', 'fail', 'safe result');
    INSERT INTO dmarc_auth_spf
      (tenant_id, dmarc_row_id, domain, scope, result)
    VALUES ('default', 1610, 'example.invalid', 'mfrom', 'pass');
    INSERT INTO dmarc_override
      (tenant_id, dmarc_row_id, reason_type, comment)
    VALUES ('default', 1610, 'forwarded', 'safe comment');

    INSERT INTO tlsrpt_policy (
      id, tenant_id, report_id, policy_type, policy_domain, mx_host,
      success_count, failure_count
    ) VALUES (
      1620, 'default', 1602, 'sts', 'example.invalid', 'mx.example.invalid',
      1, 1
    );
    INSERT INTO tlsrpt_failure (
      tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip,
      receiving_mx_hostname, receiving_mx_helo, receiving_ip,
      failed_session_count, additional_information, failure_reason_code
    ) VALUES (
      'default', 1620, 'certificate-expired', '192.0.2.2',
      'mx.example.invalid', 'mx.example.invalid', '192.0.2.3', 1,
      'https://example.invalid/detail', 'safe-code'
    );

    INSERT INTO report_warning (
      tenant_id, report_id, warning_index, code, path, message
    ) VALUES ('default', 1601, 0, 'compatibility', NULL, 'safe warning');
    INSERT INTO report_authenticity_reason (
      tenant_id, report_id, reason_index, code, signal, detail
    ) VALUES (
      'default', 1601, 0, 'envelope-aligned', 'supporting', 'safe reason'
    );
    INSERT INTO report_authenticity_override (
      tenant_id, report_id, override_id, decision, reason, actor, at
    ) VALUES (
      'default', 1603, 'override-1', 'exclude', 'safe reason', 'operator',
      '2026-08-20T00:02:00Z'
    );
    INSERT INTO report_authenticity_replay (
      tenant_id, report_id, state, failure_detail, updated_at
    ) VALUES (
      'default', 1601, 'completed', NULL, '2026-08-20T00:03:00Z'
    );
    INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, identity_alignment,
      delivery_result, reported_domain, source_ip, arrival_date,
      original_envelope_id, original_mail_from_domain,
      original_rcpt_to_domain, dkim_domain, dkim_selector,
      dkim_identity_domain, spf_dns, schema_generation
    ) VALUES (
      'default', 1603, 'auth-failure', '["dmarc"]', 'dkim', 'delivered',
      'example.invalid', '192.0.2.1', '2026-08-20T00:00:00Z', 'envelope-1',
      'sender.example.invalid', 'recipient.example.invalid',
      'example.invalid', 'selector', 'example.invalid', 'example.invalid',
      'rfc9991'
    );
  `);
}

function graphRows(database) {
  return Object.fromEntries(
    graphTables.map((table) => [
      table,
      database
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort(),
    ]),
  );
}

function graphColumnInventory(database) {
  return graphTables.flatMap((table) =>
    database
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name, type, notnull, dflt_value, pk }) => ({
        table,
        name,
        type,
        notnull,
        dflt_value,
        pk,
      })),
  );
}

function graphIndexInventory(database) {
  return graphTables
    .flatMap((table) =>
      database
        .prepare(`PRAGMA index_list(${table})`)
        .all()
        .map(({ name, unique, origin, partial }) => ({
          table,
          name,
          unique,
          origin,
          partial,
          columns: database
            .prepare(`PRAGMA index_info(${JSON.stringify(name)})`)
            .all()
            .map((column) => column.name),
        })),
    )
    .sort((left, right) =>
      `${left.table}:${left.name}`.localeCompare(
        `${right.table}:${right.name}`,
      ),
    );
}

function graphTriggerInventory(database) {
  const placeholders = graphTables.map(() => '?').join(', ');
  return database
    .prepare(
      `SELECT name, tbl_name, sql FROM sqlite_master
       WHERE type = 'trigger' AND tbl_name IN (${placeholders})
       ORDER BY name`,
    )
    .all(...graphTables)
    .map(({ name, tbl_name, sql }) => ({
      name,
      table: tbl_name,
      sql: sql.replaceAll(/\s+/g, ' ').trim(),
    }));
}

function graphForeignKeyInventory(database) {
  return graphTables.flatMap((table) =>
    database
      .prepare(`PRAGMA foreign_key_list(${table})`)
      .all()
      .map(
        ({
          id,
          seq,
          table: parent,
          from,
          to,
          on_update,
          on_delete,
          match,
        }) => ({
          table,
          id,
          seq,
          parent,
          from,
          to,
          on_update,
          on_delete,
          match,
        }),
      ),
  );
}

function reportCounts(database) {
  return database
    .prepare(
      `SELECT report_type, COUNT(*) AS count
       FROM report GROUP BY report_type ORDER BY report_type`,
    )
    .all();
}
