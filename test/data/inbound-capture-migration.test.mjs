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
  it("rejects unknown JSON members and non-shape header values at the storage boundary", () => {
    const database = databaseThrough("0055_inbound_capture_shape.sql");
    try {
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-synthetic", "Synthetic tenant", "2026-08-26T00:00:00.000Z");
      const insert = database.prepare(`INSERT INTO inbound_capture (
        tenant_id, captured_at, expires_at, structure_json
      ) VALUES (?, ?, ?, ?)`);
      const base = {
        outerHeaderNames: ["other-header", "authentication-results"],
        embeddedHeaderNames: null,
        wrapper: "direct",
        selectedHeaderBoundary: "outer",
        approvedHeaderOrder: ["authentication-results"],
      };

      expect(() =>
        insert.run(
          "tenant-synthetic",
          "2026-08-26T00:00:00.000Z",
          "2026-08-26T00:30:00.000Z",
          JSON.stringify({ ...base, unapprovedValue: "must-not-persist" }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          "2026-08-26T00:00:01.000Z",
          "2026-08-26T00:30:00.000Z",
          JSON.stringify({ ...base, outerHeaderNames: ["actual-header-name"] }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      expect(() =>
        insert.run(
          "tenant-synthetic",
          "2026-08-26T00:00:01.500Z",
          "2026-08-26T00:30:00.000Z",
          JSON.stringify({
            ...base,
            outerHeaderNames: ["authentication-results", "arc-seal"],
            approvedHeaderOrder: ["arc-seal", "authentication-results"],
          }),
        ),
      ).toThrow(/inbound_capture_shape_invalid/u);
      insert.run(
        "tenant-synthetic",
        "2026-08-26T00:00:02.000Z",
        "2026-08-26T00:30:00.000Z",
        JSON.stringify(base),
      );
      expect(() =>
        database
          .prepare("UPDATE inbound_capture SET structure_json = ? WHERE tenant_id = ?")
          .run(
            JSON.stringify({ ...base, unapprovedValue: "must-not-persist" }),
            "tenant-synthetic",
          ),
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
