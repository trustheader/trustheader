import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("domain intent migration 0019", () => {
  it("adds a nullable constrained operator assertion without changing existing rows", () => {
    const database = databaseThrough("0018_report_authenticity_shape.sql");
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'existing.invalid', '2026-08-20T00:00:00Z', 'central', '${"a".repeat(48)}', 1);
      `);
      database.exec(readMigration("0019_domain_sending_intent.sql"));

      expect(
        database
          .prepare(
            "SELECT intentionally_non_sending FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'existing.invalid'",
          )
          .get(),
      ).toEqual({ intentionally_non_sending: null });
      database.exec(
        "UPDATE monitored_domain SET intentionally_non_sending = 1 WHERE tenant_id = 'default' AND domain = 'existing.invalid'",
      );
      database.exec(
        "UPDATE monitored_domain SET intentionally_non_sending = 0 WHERE tenant_id = 'default' AND domain = 'existing.invalid'",
      );
      expect(
        database
          .prepare(
            "SELECT intentionally_non_sending FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'existing.invalid'",
          )
          .get(),
      ).toEqual({ intentionally_non_sending: 0 });
      expect(() =>
        database.exec(
          "UPDATE monitored_domain SET intentionally_non_sending = 2 WHERE tenant_id = 'default' AND domain = 'existing.invalid'",
        ),
      ).toThrow();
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
