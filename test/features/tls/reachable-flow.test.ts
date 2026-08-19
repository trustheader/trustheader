import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, onTestFinished } from 'vitest';

import type { TenantDatabase } from '../../../src/data/tenant';
import { createD1TlsRptAnalyticsRepository } from '../../../src/features/tls/analytics-repository';
import { TlsRptAnalyticsView } from '../../../src/features/tls/analytics-view';
import { createArchivedReportProcessor } from '../../../src/storage/report-processor';
import type {
  ReportDatabase,
  SqlCommand,
} from '../../../src/storage/report-writer';

it('carries a hostile-input-bounded TLS-RPT payload through storage into the reachable analytics view', async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const reportDatabase = sqliteReportDatabase(sqlite);
  const processor = createArchivedReportProcessor({
    archive: archiveWith(JSON.stringify(tlsRptPayload())),
    reports: reportDatabase,
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      tenantId: 'default',
      r2Key: 'raw/tlsrpt/2026-08-18/synthetic.json',
      reportTypeHint: 'tlsrpt',
      envelopeFrom: '',
      envelopeTo: '',
      messageId: null,
      receivedAt: '2026-08-18T01:00:00.000Z',
      rawSize: 1_024,
      sha256: 'a'.repeat(64),
    },
    1,
  );

  expect(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'",
      )
      .get(),
  ).toEqual({ count: 1 });
  expect(
    sqlite.prepare('SELECT COUNT(*) AS count FROM tlsrpt_policy').get(),
  ).toEqual({ count: 1 });
  expect(
    sqlite.prepare('SELECT COUNT(*) AS count FROM tlsrpt_failure').get(),
  ).toEqual({ count: 1 });

  const analytics = await createD1TlsRptAnalyticsRepository(
    sqliteTenantDatabase(sqlite),
  ).getDomainAnalytics('default', {
    policyDomain: 'example.invalid',
    receivedSince: '2026-08-01T00:00:00.000Z',
  });
  const markup = renderToStaticMarkup(
    createElement(TlsRptAnalyticsView, { analytics }),
  );

  expect(analytics.totals).toEqual({
    successfulSessions: 12,
    failedSessions: 3,
  });
  expect(analytics.failureTypes[0]?.resultType).toBe('certificate-expired');
  expect(markup).toContain('Reported TLS delivery');
  expect(markup).toContain('Receiver Alpha');
  expect(markup).toContain('mx-a.invalid');
});

it('re-verifies and stores a TLS-RPT JSON attachment delivered by email', async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const json = JSON.stringify({
    ...tlsRptPayload(),
    'report-id': 'synthetic-tlsrpt-email-001',
  });
  const mime = [
    'From: sender@example.invalid',
    'To: reports@example.invalid',
    'Content-Type: multipart/mixed; boundary="tls-boundary"',
    '',
    '--tls-boundary',
    'Content-Type: application/tlsrpt+json',
    'Content-Disposition: attachment; filename="tls-report.json"',
    '',
    json,
    '--tls-boundary--',
    '',
  ].join('\r\n');
  const processor = createArchivedReportProcessor({
    archive: archiveWith(mime),
    reports: sqliteReportDatabase(sqlite),
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      tenantId: 'default',
      r2Key: 'raw/tlsrpt/2026-08-18/synthetic.eml',
      reportTypeHint: 'tlsrpt',
      envelopeFrom: 'sender@example.invalid',
      envelopeTo: 'reports@example.invalid',
      messageId: null,
      receivedAt: '2026-08-18T01:00:00.000Z',
      rawSize: mime.length,
      sha256: 'b'.repeat(64),
    },
    1,
  );

  expect(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'",
      )
      .get(),
  ).toEqual({ count: 1 });
});

function migratedDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:');
  const testDirectory = dirname(fileURLToPath(import.meta.url));
  for (const migration of [
    '0001_initial.sql',
    '0002_ingest_triage.sql',
    '0003_report_discovery_method.sql',
    '0004_coordination.sql',
    '0005_dns_snapshots.sql',
    '0006_dns_authorization_cleanup.sql',
    '0008_alerting.sql',
    '0009_source_decisions.sql',
    '0010_alerting_state.sql',
    '0011_report_evidence.sql',
  ]) {
    sqlite.exec(
      readFileSync(
        resolve(testDirectory, '../../../migrations', migration),
        'utf8',
      ),
    );
  }
  return sqlite;
}

function sqliteReportDatabase(sqlite: DatabaseSync): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const row = sqlite
        .prepare(command.sql)
        .get(...sqliteBindings(command.params));
      return Promise.resolve((row ?? null) as T | null);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      sqlite.exec('BEGIN');
      try {
        for (const command of commands) {
          sqlite.prepare(command.sql).run(...sqliteBindings(command.params));
        }
        sqlite.exec('COMMIT');
      } catch (error: unknown) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
      return Promise.resolve();
    },
  };
}

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(
            sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null,
          );
        },
        all() {
          return Promise.resolve({
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)),
          });
        },
        run() {
          return Promise.resolve(
            sqlite.prepare(sql).run(...sqliteBindings(bindings)),
          );
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(
  values: readonly unknown[],
): (string | number | bigint | null)[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint'
    ) {
      return value;
    }
    throw new Error('test database received a non-SQL binding');
  });
}

function archiveWith(source: string) {
  return {
    get(): Promise<{ body: ReadableStream<Uint8Array> }> {
      const bytes = new TextEncoder().encode(source);
      return Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      });
    },
  };
}

function tlsRptPayload() {
  return {
    'organization-name': 'Receiver Alpha',
    'date-range': {
      'start-datetime': '2026-08-17T00:00:00Z',
      'end-datetime': '2026-08-17T23:59:59Z',
    },
    'contact-info': 'reports@reporter.example.invalid',
    'report-id': 'synthetic-tlsrpt-reachable-001',
    policies: [
      {
        policy: {
          'policy-type': 'sts',
          'policy-string': ['version: STSv1', 'mode: testing'],
          'policy-domain': 'example.invalid',
          'mx-host': 'mx-a.invalid',
        },
        summary: {
          'total-successful-session-count': 12,
          'total-failure-session-count': 3,
        },
        'failure-details': [
          {
            'result-type': 'certificate-expired',
            'sending-mta-ip': '192.0.2.1',
            'receiving-mx-hostname': 'mx-a.invalid',
            'receiving-ip': '198.51.100.1',
            'failed-session-count': 3,
          },
        ],
      },
    ],
  };
}
