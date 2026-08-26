import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

describe("inbound capture migration 0054", () => {
  it("applies after the complete sequence and confines stored data to expiring shape", () => {
    const database = databaseThrough("0054_inbound_capture.sql");
    try {
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-synthetic", "Synthetic tenant", "2026-08-26T00:00:00.000Z");
      const structure = JSON.stringify({
        outerHeaderNames: ["authentication-results"],
        embeddedHeaderNames: null,
        wrapper: "direct",
        selectedHeaderBoundary: "outer",
        approvedHeaderOrder: ["authentication-results"],
      });
      const insert = database.prepare(`INSERT INTO inbound_capture (
        tenant_id, captured_at, expires_at, structure_json
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT (tenant_id, captured_at, structure_json) DO NOTHING`);
      insert.run(
        "tenant-synthetic",
        "2026-08-26T00:00:00.000Z",
        "2026-08-26T00:30:00.000Z",
        structure,
      );
      insert.run(
        "tenant-synthetic",
        "2026-08-26T00:00:00.000Z",
        "2026-08-26T00:30:00.000Z",
        structure,
      );
      expect(database.prepare("SELECT count(*) AS count FROM inbound_capture").get()).toEqual({
        count: 1,
      });
      expect(() =>
        insert.run(
          "missing-tenant",
          "2026-08-26T00:00:00.000Z",
          "2026-08-26T00:30:00.000Z",
          structure,
        ),
      ).toThrow(/FOREIGN KEY/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          "2026-08-26T00:30:00.000Z",
          "2026-08-26T00:00:00.000Z",
          structure,
        ),
      ).toThrow(/CHECK/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          "2026-08-26T00:00:00Z",
          "2026-08-26T00:30:00.000Z",
          structure,
        ),
      ).toThrow(/CHECK/u);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        database
          .prepare("PRAGMA index_list('inbound_capture')")
          .all()
          .map((index) => index.name),
      ).toContain("inbound_capture_by_expiry");
    } finally {
      database.close();
    }
  });

  it("defines only expiring structural fields", () => {
    const database = databaseThrough("0054_inbound_capture.sql");
    try {
      expect(
        database
          .prepare("PRAGMA table_info('inbound_capture')")
          .all()
          .map((column) => column.name),
      ).toEqual(["id", "tenant_id", "captured_at", "expires_at", "structure_json"]);
    } finally {
      database.close();
    }
  });
});

describe("inbound capture migration 0055", () => {
  it("purges pre-constraint rows and closes shape and expiry at the storage boundary", () => {
    const database = databaseThrough("0054_inbound_capture.sql");
    try {
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-synthetic", "Synthetic tenant", "2026-08-26T00:00:00.000Z");
      const insert = database.prepare(`INSERT INTO inbound_capture (
        tenant_id, captured_at, expires_at, structure_json
      ) VALUES (?, ?, ?, ?)`);
      const now = new Date();
      const capturedAt = now.toISOString();
      const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
      const base = {
        outerHeaderNames: ["other-header", "authentication-results"],
        embeddedHeaderNames: null,
        wrapper: "direct",
        selectedHeaderBoundary: "outer",
        approvedHeaderOrder: ["authentication-results"],
      };

      insert.run(
        "tenant-synthetic",
        capturedAt,
        expiresAt,
        JSON.stringify({ ...base, unapprovedValue: "legacy-value" }),
      );
      database.exec(
        readFileSync(join(migrationsDirectory, "0055_inbound_capture_shape.sql"), "utf8"),
      );
      expect(database.prepare("SELECT count(*) AS count FROM inbound_capture").get()).toEqual({
        count: 0,
      });

      expect(() =>
        insert.run(
          "tenant-synthetic",
          capturedAt,
          expiresAt,
          JSON.stringify({ ...base, unapprovedValue: "must-not-persist" }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          capturedAt,
          expiresAt,
          JSON.stringify({ ...base, outerHeaderNames: ["actual-header-name"] }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          capturedAt,
          expiresAt,
          JSON.stringify({ ...base, embeddedHeaderNames: ["other-header"] }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          new Date(now.getTime() + 50 * 60 * 1000).toISOString(),
          new Date(now.getTime() + 59 * 60 * 1000).toISOString(),
          JSON.stringify(base),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          capturedAt,
          expiresAt,
          JSON.stringify({
            ...base,
            outerHeaderNames: ["list-id"],
            approvedHeaderOrder: ["authentication-results"],
          }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);

      const manyApproved = Array.from({ length: 33 }, () => "arc-authentication-results");
      insert.run(
        "tenant-synthetic",
        capturedAt,
        expiresAt,
        JSON.stringify({
          ...base,
          outerHeaderNames: manyApproved,
          approvedHeaderOrder: manyApproved.slice(0, 32),
        }),
      );
      expect(database.prepare("SELECT count(*) AS count FROM inbound_capture").get()).toEqual({
        count: 1,
      });

      const overlongExpiry = new Date(now.getTime() + 61 * 60 * 1000).toISOString();
      expect(() =>
        insert.run(
          "tenant-synthetic",
          new Date(now.getTime() + 1).toISOString(),
          overlongExpiry,
          JSON.stringify(base),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        database
          .prepare("UPDATE inbound_capture SET expires_at = ? WHERE tenant_id = ?")
          .run(overlongExpiry, "tenant-synthetic"),
      ).toThrow(/inbound_capture_shape_invalid/u);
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
