import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("raw archive retention migration 0034", () => {
  it("adds report-lifecycle deletion bookkeeping without removing report detail", () => {
    const database = databaseThrough("0030_resolved_archive_retention.sql");
    try {
      database.exec(readMigration("0034_raw_archive_retention.sql"));

      expect(
        database
          .prepare("PRAGMA table_info(report)")
          .all()
          .some(({ name }) => name === "raw_deleted_at"),
      ).toBe(true);
      expect(
        database
          .prepare("PRAGMA index_list(report)")
          .all()
          .some(({ name }) => name === "report_by_raw_archive_retention"),
      ).toBe(true);

      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-synthetic', 'Synthetic', '2026-01-01T00:00:00.000Z');
        INSERT INTO report (
          id, tenant_id, report_type, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (
          1, 'tenant-synthetic', 'dmarc-aggregate', 'reporter@example.invalid', 'report-1',
          'example.invalid', 1, 2, 'raw/dmarc-aggregate/2026-01-01/synthetic.xml',
          'rfc9990', '2026-01-01T00:00:00.000Z', 1
        );
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from
        ) VALUES (
          1, 'tenant-synthetic', 1, '192.0.2.1', 1, 'none', 'pass', 'pass', 'example.invalid'
        );
        UPDATE report SET raw_deleted_at = '2026-08-24T00:00:00.000Z'
        WHERE tenant_id = 'tenant-synthetic' AND id = 1;
      `);

      expect(database.prepare("SELECT COUNT(*) AS count FROM report").get()).toEqual({ count: 1 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM dmarc_row").get()).toEqual({
        count: 1,
      });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readMigration(migration));
  }
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}
