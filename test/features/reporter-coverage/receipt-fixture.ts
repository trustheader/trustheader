import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { TenantDatabase } from "../../../src/data/tenant";

export function receiptFixture(): { sqlite: DatabaseSync; database: TenantDatabase } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE report (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, report_type TEXT NOT NULL,
      reporter_org TEXT, reporter_email TEXT NOT NULL, policy_domain TEXT NOT NULL,
      received_at TEXT NOT NULL, record_count INTEGER NOT NULL,
      authenticity_effective_disposition TEXT, r2_key TEXT NOT NULL
    );
    CREATE TABLE report_authenticity_override (
      tenant_id TEXT NOT NULL, report_id INTEGER NOT NULL, override_id TEXT NOT NULL,
      decision TEXT NOT NULL, commit_order INTEGER NOT NULL
    );
    CREATE TABLE ingest_receipt_event (
      tenant_id TEXT NOT NULL, r2_key TEXT NOT NULL, received_at TEXT NOT NULL,
      ingest_origin TEXT NOT NULL, UNIQUE (tenant_id, r2_key)
    );
    INSERT INTO report VALUES
      (1, 'tenant-a', 'dmarc-aggregate', 'Mixed receiver', 'reports@mixed.invalid',
       'example.invalid', '2026-08-01T00:00:00.000Z', 1, 'include', 'live-1'),
      (2, 'tenant-a', 'dmarc-aggregate', 'Mixed receiver', 'reports@mixed.invalid',
       'example.invalid', '2026-08-02T06:00:00.000Z', 0, 'include', 'live-2'),
      (3, 'tenant-a', 'dmarc-aggregate', 'Mixed receiver', 'reports@mixed.invalid',
       'example.invalid', '2026-08-25T00:00:00.000Z', 1, 'include', 'import-1'),
      (4, 'tenant-a', 'dmarc-aggregate', 'Imported receiver', 'reports@imported.invalid',
       'example.invalid', '2026-08-01T00:00:00.000Z', 1, NULL, 'import-2'),
      (5, 'tenant-a', 'dmarc-aggregate', 'Imported receiver', 'reports@imported.invalid',
       'example.invalid', '2026-08-01T00:10:00.000Z', 1, NULL, 'import-3'),
      (6, 'tenant-a', 'tlsrpt', 'Unknown receiver', 'reports@unknown.invalid',
       'example.invalid', '2026-08-01T00:00:00.000Z', 1, NULL, 'unknown-1'),
      (7, 'tenant-a', 'tlsrpt', 'Unknown receiver', 'reports@unknown.invalid',
       'example.invalid', '2026-08-02T00:00:00.000Z', 1, NULL, 'missing-1'),
      (8, 'tenant-b', 'dmarc-aggregate', 'Wrong tenant', 'reports@mixed.invalid',
       'example.invalid', '2026-08-25T00:00:00.000Z', 1, NULL, 'live-1'),
      (9, 'tenant-a', 'dmarc-aggregate', 'Wrong domain', 'reports@mixed.invalid',
       'other.invalid', '2026-08-25T00:00:00.000Z', 1, NULL, 'other-domain'),
      (10, 'tenant-a', 'dmarc-aggregate', 'Excluded', 'reports@mixed.invalid',
       'example.invalid', '2026-08-25T00:00:00.000Z', 1, 'exclude', 'excluded');
    INSERT INTO report_authenticity_override VALUES
      ('tenant-a', 3, 'include-import', 'include', 1);
    INSERT INTO ingest_receipt_event VALUES
      ('tenant-a', 'live-1', '2026-08-01T00:00:00.000Z', 'smtp'),
      ('tenant-a', 'live-2', '2026-08-02T00:00:00.000Z', 'smtp'),
      ('tenant-a', 'import-1', '2026-08-25T00:00:00.000Z', 'operator-upload'),
      ('tenant-a', 'import-2', '2026-08-01T00:00:00.000Z', 'operator-upload'),
      ('tenant-a', 'import-3', '2026-08-01T00:10:00.000Z', 'operator-upload'),
      ('tenant-a', 'unknown-1', '2026-08-01T00:00:00.000Z', 'unknown'),
      ('tenant-b', 'live-1', '2026-08-25T00:00:00.000Z', 'smtp'),
      ('tenant-a', 'other-domain', '2026-08-25T00:00:00.000Z', 'smtp'),
      ('tenant-a', 'excluded', '2026-08-25T00:00:00.000Z', 'smtp');
  `);
  const database: TenantDatabase = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const adapter = {
        bind(...values: unknown[]) {
          bindings = values as SQLInputValue[];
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
  return { sqlite, database };
}
