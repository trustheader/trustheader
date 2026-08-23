import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("ingest lifecycle accounting migration 0025", () => {
  it("adds the narrow global archive and tenant receipt provenance without cross-counting", () => {
    const database = databaseThrough("0024_no_report_alerts.sql");
    try {
      database.exec(readMigration("0025_ingest_lifecycle_accounting.sql"));

      expect(
        database
          .prepare("PRAGMA table_info(pre_resolution_ingest_archive)")
          .all()
          .map(({ name, pk }) => ({ name, pk })),
      ).toEqual([
        { name: "r2_key", pk: 1 },
        { name: "received_at", pk: 0 },
        { name: "resolution_outcome", pk: 0 },
        { name: "first_observed_at", pk: 0 },
        { name: "raw_deleted_at", pk: 0 },
      ]);
      expect(
        database
          .prepare("PRAGMA table_info(pre_resolution_ingest_archive)")
          .all()
          .some(({ name }) => name === "tenant_id"),
      ).toBe(false);

      database.exec(`
        INSERT INTO pre_resolution_ingest_archive
          (r2_key, received_at, resolution_outcome, first_observed_at)
        VALUES ('raw/unknown/2026-08-23/synthetic.eml', '2026-08-23T00:00:00Z',
                'unknown', '2026-08-23T00:00:01Z');
        INSERT INTO ingest_receipt_event
          (tenant_id, r2_key, reporter_domain, received_at, diagnostics_provenance_category)
        VALUES ('default', 'raw/unknown/2026-08-23/synthetic.eml', 'example.invalid',
                '2026-08-23T00:00:00Z', 'standards-shaped-parser-routing-gap');
      `);
      expect(
        database
          .prepare(
            `SELECT diagnostics_provenance_category FROM ingest_receipt_event
             WHERE tenant_id = 'default'`,
          )
          .get(),
      ).toEqual({ diagnostics_provenance_category: "standards-shaped-parser-routing-gap" });
      expect(() =>
        database.exec(`
          INSERT INTO ingest_receipt_event
            (tenant_id, r2_key, reporter_domain, received_at, diagnostics_provenance_category)
          VALUES ('default', 'raw/unknown/2026-08-23/invalid.eml', 'example.invalid',
                  '2026-08-23T00:00:00Z', 'content-guessed');
        `),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO pre_resolution_ingest_archive
            (r2_key, received_at, resolution_outcome, first_observed_at)
          VALUES ('raw/unknown/2026-08-23/invalid.eml', '2026-08-23T00:00:00Z',
                  'tenant-owned', '2026-08-23T00:00:01Z');
        `),
      ).toThrow();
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
