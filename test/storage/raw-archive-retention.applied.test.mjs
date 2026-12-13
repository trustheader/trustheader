import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { maintainRawArchives } from "../../src/storage/raw-archive-retention.ts";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("raw archive retention against the applied schema", () => {
  it("deletes each beyond-window object once while excluding fresh and failure-sensitive objects", async () => {
    const sqlite = databaseThrough("0034_raw_archive_retention.sql");
    try {
      seed(sqlite);
      const removed = [];

      const result = await maintainRawArchives({
        database: adapter(sqlite),
        archive: { delete: async (key) => removed.push(key) },
        now: new Date("2026-08-24T00:00:00.000Z"),
        retentionDays: 30,
      });

      expect(result.rawDeleted).toBe(4);
      expect(removed).toEqual([
        "raw/dmarc-aggregate/2026-06-01/expired.xml",
        "raw/tlsrpt/2026-06-02/expired.json",
        "raw/unknown/2026-06-04/smtp-aggregate.eml",
        "raw/unknown/2026-06-05/smtp-tlsrpt.eml",
      ]);
      expect(
        sqlite
          .prepare("SELECT id, raw_deleted_at FROM report ORDER BY id")
          .all()
          .map(({ id, raw_deleted_at }) => ({ id, deleted: raw_deleted_at !== null })),
      ).toEqual([
        { id: 1, deleted: true },
        { id: 2, deleted: false },
        { id: 3, deleted: true },
        { id: 4, deleted: false },
        { id: 5, deleted: false },
        { id: 6, deleted: true },
        { id: 7, deleted: true },
      ]);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dmarc_row").get()).toEqual({ count: 1 });
      expect(
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count FROM ingest_receipt_event
             WHERE raw_deleted_at IS NOT NULL`,
          )
          .get(),
      ).toEqual({ count: 4 });
    } finally {
      sqlite.close();
    }
  });
});

function adapter(sqlite) {
  return {
    async all(command) {
      return sqlite.prepare(command.sql).all(...command.params);
    },
    async batch(commands) {
      sqlite.exec("BEGIN");
      try {
        for (const command of commands) sqlite.prepare(command.sql).run(...command.params);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function seed(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at)
    VALUES ('tenant-synthetic', 'Synthetic', '2026-01-01T00:00:00.000Z');
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
      period_start, period_end, r2_key, schema_generation, received_at, record_count, raw_size
    ) VALUES
      (1, 'tenant-synthetic', 'dmarc-aggregate', 'one@example.invalid', 'one', 'example.invalid', 1, 2,
       'raw/dmarc-aggregate/2026-06-01/expired.xml', 'rfc9990', '2026-06-01T00:00:00.000Z', 1, 100),
      (2, 'tenant-synthetic', 'dmarc-aggregate', 'two@example.invalid', 'two', 'example.invalid', 3, 4,
       'raw/dmarc-aggregate/2026-08-01/fresh.xml', 'rfc9990', '2026-08-01T00:00:00.000Z', 0, 50),
      (3, 'tenant-synthetic', 'tlsrpt', 'three@example.invalid', 'three', 'example.invalid', 5, 6,
       'raw/tlsrpt/2026-06-02/expired.json', 'rfc8460', '2026-06-02T00:00:00.000Z', 1, 75),
      (4, 'tenant-synthetic', 'dmarc-aggregate', 'four@example.invalid', 'four', 'example.invalid', 7, 8,
       'raw/dmarc-aggregate/2026-06-03/failure-sensitive.eml', 'rfc9990', '2026-06-03T00:00:00.000Z', 1, 200),
      (5, 'tenant-synthetic', 'dmarc-failure', 'five@example.invalid', 'five', 'example.invalid', 9, 10,
       'raw/dmarc-aggregate/2026-06-03/failure-sensitive.eml', 'rfc9991', '2026-06-03T00:00:00.000Z', 1, 200),
      (6, 'tenant-synthetic', 'dmarc-aggregate', 'six@example.invalid', 'six', 'example.invalid', 11, 12,
       'raw/unknown/2026-06-04/smtp-aggregate.eml', 'rfc9990', '2026-06-04T00:00:00.000Z', 1, 120),
      (7, 'tenant-synthetic', 'tlsrpt', 'seven@example.invalid', 'seven', 'example.invalid', 13, 14,
       'raw/unknown/2026-06-05/smtp-tlsrpt.eml', 'rfc8460', '2026-06-05T00:00:00.000Z', 1, 80);
    INSERT INTO ingest_receipt_event (tenant_id, r2_key, reporter_domain, received_at) VALUES
      ('tenant-synthetic', 'raw/dmarc-aggregate/2026-06-01/expired.xml', 'example.invalid', '2026-06-01T00:00:00.000Z'),
      ('tenant-synthetic', 'raw/dmarc-aggregate/2026-08-01/fresh.xml', 'example.invalid', '2026-08-01T00:00:00.000Z'),
      ('tenant-synthetic', 'raw/tlsrpt/2026-06-02/expired.json', 'example.invalid', '2026-06-02T00:00:00.000Z'),
      ('tenant-synthetic', 'raw/dmarc-aggregate/2026-06-03/failure-sensitive.eml', 'example.invalid', '2026-06-03T00:00:00.000Z'),
      ('tenant-synthetic', 'raw/unknown/2026-06-04/smtp-aggregate.eml', 'example.invalid', '2026-06-04T00:00:00.000Z'),
      ('tenant-synthetic', 'raw/unknown/2026-06-05/smtp-tlsrpt.eml', 'example.invalid', '2026-06-05T00:00:00.000Z');
    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from
    ) VALUES (1, 'tenant-synthetic', 1, '192.0.2.1', 1, 'none', 'pass', 'pass', 'example.invalid');
  `);
}

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
