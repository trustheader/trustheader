import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("synthetic triage control migration 0059", () => {
  it("adds only the tenant-keyed fixed-reason audit row", () => {
    const database = databaseThrough("0058_allow_unquoted_spf_parser.sql");
    try {
      database.exec(readMigration("0059_synthetic_triage_resolution.sql"));

      expect(
        database
          .prepare("PRAGMA table_info(synthetic_triage_resolution)")
          .all()
          .map(({ name, pk }) => ({ name, pk })),
      ).toEqual([
        { name: "tenant_id", pk: 1 },
        { name: "r2_key", pk: 2 },
        { name: "reason", pk: 0 },
        { name: "resolved_at", pk: 0 },
      ]);
      database.exec(`
        INSERT INTO synthetic_triage_resolution (tenant_id, r2_key, reason, resolved_at)
        VALUES ('default', 'raw/unknown/2026-08-29/synthetic.eml',
                'deployed-browser-synthetic-control', '2026-08-29T12:00:00.000Z');
      `);
      expect(() =>
        database.exec(`
          INSERT INTO synthetic_triage_resolution (tenant_id, r2_key, reason, resolved_at)
          VALUES ('default', 'raw/unknown/2026-08-29/other.eml',
                  'successful-reclassification', '2026-08-29T12:00:00.000Z');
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
