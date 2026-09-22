import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

describe("environment isolation proof migration 0065", () => {
  it("bounds proof state to one tenant-scoped marker", () => {
    const database = databaseThrough("0065_environment_isolation_proof.sql");
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-proof', 'Proof tenant', '2026-08-31T00:00:00.000Z');
      `);
      const stagingMarker = `${"a".repeat(40)}-staging`;
      database
        .prepare(
          `INSERT INTO environment_isolation_proof
             (tenant_id, marker, object_key, created_at)
           VALUES (?, ?, ?, '2026-08-31T00:00:00.000Z')`,
        )
        .run("tenant-proof", stagingMarker, `proof/environment-isolation/${stagingMarker}`);

      expect(
        database
          .prepare("SELECT tenant_id, marker, object_key FROM environment_isolation_proof")
          .get(),
      ).toEqual({
        tenant_id: "tenant-proof",
        marker: stagingMarker,
        object_key: `proof/environment-isolation/${stagingMarker}`,
      });
      expect(() =>
        database
          .prepare(
            `INSERT INTO environment_isolation_proof
               (tenant_id, marker, object_key, created_at)
             VALUES (?, ?, ?, '2026-08-31T00:00:00.000Z')`,
          )
          .run(
            "tenant-proof",
            `${"b".repeat(40)}-production`,
            `proof/environment-isolation/${"b".repeat(40)}-production`,
          ),
      ).toThrow();
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      database.exec("DELETE FROM environment_isolation_proof");
    } finally {
      database.close();
    }
  });

  it("rejects malformed markers, mismatched object keys and unknown tenants", () => {
    const database = databaseThrough("0065_environment_isolation_proof.sql");
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-proof', 'Proof tenant', '2026-08-31T00:00:00.000Z');
      `);
      for (const [tenant, marker, objectKey] of [
        ["tenant-proof", "not-a-marker", "proof/environment-isolation/not-a-marker"],
        ["tenant-proof", `${"a".repeat(40)}-staging`, "proof/environment-isolation/wrong"],
        [
          "missing",
          `${"b".repeat(40)}-production`,
          `proof/environment-isolation/${"b".repeat(40)}-production`,
        ],
      ]) {
        expect(() =>
          database
            .prepare(
              `INSERT INTO environment_isolation_proof
                 (tenant_id, marker, object_key, created_at)
               VALUES (?, ?, ?, '2026-08-31T00:00:00.000Z')`,
            )
            .run(tenant, marker, objectKey),
        ).toThrow();
      }
    } finally {
      database.close();
    }
  });

  it("removes the temporary proof table in migration 0066", () => {
    const database = databaseThrough("0066_remove_environment_isolation_proof.sql");
    try {
      expect(
        database
          .prepare(
            "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'environment_isolation_proof'",
          )
          .get(),
      ).toEqual({ count: 0 });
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
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
