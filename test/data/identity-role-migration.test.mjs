import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

describe("identity role migration 0031", () => {
  it("stores one constrained role per tenant and identity", () => {
    const database = databaseThrough("0030_resolved_archive_retention.sql");
    try {
      database.exec(readFileSync(join(migrationsDirectory, "0031_identity_role.sql"), "utf8"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-synthetic', 'Synthetic', '2026-01-01T00:00:00.000Z');
        INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
        VALUES (
          'tenant-synthetic', 'automation-client', 'viewer',
          '2026-08-24T00:00:00.000Z', 'admin@example.invalid'
        );
      `);

      expect(
        database.prepare("SELECT tenant_id, identity_key, role FROM identity_role").get(),
      ).toEqual({
        tenant_id: "tenant-synthetic",
        identity_key: "automation-client",
        role: "viewer",
      });
      expect(() =>
        database.exec(`
          INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
          VALUES (
            'tenant-synthetic', 'invalid-client', 'owner',
            '2026-08-24T00:00:00.000Z', 'admin@example.invalid'
          );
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
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
