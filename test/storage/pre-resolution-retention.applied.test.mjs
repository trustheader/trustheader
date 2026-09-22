import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { maintainPreResolutionArchives } from "../../src/storage/pre-resolution-retention.ts";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("pre-resolution retention against the applied schema", () => {
  it("revalidates the retention lease and committed-report veto before deleting an R2 object", async () => {
    const sqlite = databaseThrough("0061_pre_resolution_processing_lease.sql");
    try {
      const key = "raw/unknown/2026-06-01/applied-retention.eml";
      sqlite
        .prepare(
          `INSERT INTO pre_resolution_ingest_archive (
            r2_key, received_at, resolution_outcome, first_observed_at
          ) VALUES (?, ?, 'unknown', ?)`,
        )
        .run(key, "2026-06-01T00:00:00.000Z", "2026-06-01T00:01:00.000Z");
      const removed = [];

      await expect(
        maintainPreResolutionArchives({
          database: adapter(sqlite),
          archive: { delete: async (keys) => removed.push(...keys) },
          now: new Date("2026-08-01T00:00:00.000Z"),
        }),
      ).resolves.toMatchObject({ rawDeleted: 1, lifecycleDeleted: 0 });

      expect(removed).toEqual([key]);
      expect(
        sqlite
          .prepare("SELECT raw_deleted_at FROM pre_resolution_ingest_archive WHERE r2_key = ?")
          .get(key),
      ).toMatchObject({ raw_deleted_at: "2026-08-01T00:00:00.000Z" });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM pre_resolution_processing_lease").get(),
      ).toEqual({ count: 0 });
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
    async run(command) {
      const result = sqlite.prepare(command.sql).run(...command.params);
      return { changes: Number(result.changes) };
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

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
