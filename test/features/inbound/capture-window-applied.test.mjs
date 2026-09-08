import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "..", "migrations");

describe("inbound capture window migration 0074", () => {
  it("rejects malformed timestamps and rewrites of tenant or immutable opening fields", () => {
    const database = databaseThrough("0074_inbound_capture_window.sql");
    try {
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic tenant", "2026-09-08T00:00:00.000Z");
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-b", "Other synthetic tenant", "2026-09-08T00:00:00.000Z");
      const insert = database.prepare(`INSERT INTO inbound_capture_window (
        tenant_id, opened_at, expires_at, opened_by, retired_at
      ) VALUES (?, ?, ?, ?, ?)`);

      expect(() =>
        insert.run("tenant-a", "not-a-time", "2026-09-08T00:01:00.000Z", "operator", null),
      ).toThrow(/CHECK/u);
      expect(() =>
        insert.run(
          "tenant-a",
          "2020-09-08T00:00:00.000Z",
          "2020-09-08T00:01:00.000Z",
          "operator",
          "2020-09-08T00:00:30.000Z",
        ),
      ).toThrow(/CHECK/u);

      insert.run(
        "tenant-a",
        "2020-09-08T00:00:00.000Z",
        "2020-09-08T00:01:00.000Z",
        "operator",
        null,
      );
      expect(() =>
        database
          .prepare("UPDATE inbound_capture_window SET tenant_id = ? WHERE tenant_id = ?")
          .run("tenant-b", "tenant-a"),
      ).toThrow(/inbound_capture_window_immutable/u);
      expect(() =>
        database
          .prepare("UPDATE inbound_capture_window SET expires_at = ? WHERE tenant_id = ?")
          .run("2020-09-08T00:02:00.000Z", "tenant-a"),
      ).toThrow(/inbound_capture_window_immutable/u);
      expect(() =>
        database
          .prepare("UPDATE inbound_capture_window SET retired_at = ? WHERE tenant_id = ?")
          .run("2020-09-08T00:01:00.000Z", "tenant-a"),
      ).not.toThrow();
      expect(() =>
        database
          .prepare("UPDATE inbound_capture_window SET retired_at = ? WHERE tenant_id = ?")
          .run("2020-09-08T00:02:00.000Z", "tenant-a"),
      ).toThrow(/inbound_capture_window_immutable/u);
    } finally {
      database.close();
    }
  });

  it("keeps only one unretired tenant window while retaining retired history", () => {
    const database = databaseThrough("0074_inbound_capture_window.sql");
    try {
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic tenant", "2026-09-08T00:00:00.000Z");
      const insert = database.prepare(`INSERT INTO inbound_capture_window (
        tenant_id, opened_at, expires_at, opened_by, retired_at
      ) VALUES (?, ?, ?, ?, ?)`);
      insert.run(
        "tenant-a",
        "2020-09-08T00:00:00.000Z",
        "2020-09-08T00:01:00.000Z",
        "operator",
        "2020-09-08T00:01:00.000Z",
      );
      insert.run(
        "tenant-a",
        "2020-09-08T00:02:00.000Z",
        "2020-09-08T00:03:00.000Z",
        "operator",
        null,
      );
      expect(() =>
        insert.run(
          "tenant-a",
          "2020-09-08T00:04:00.000Z",
          "2020-09-08T00:05:00.000Z",
          "operator",
          null,
        ),
      ).toThrow(/UNIQUE/u);
      expect(
        database
          .prepare(
            "SELECT opened_at, expires_at, opened_by, retired_at FROM inbound_capture_window WHERE tenant_id = ? AND retired_at IS NULL",
          )
          .get("tenant-a"),
      ).toEqual({
        opened_at: "2020-09-08T00:02:00.000Z",
        expires_at: "2020-09-08T00:03:00.000Z",
        opened_by: "operator",
        retired_at: null,
      });
      database
        .prepare(
          "UPDATE inbound_capture_window SET retired_at = ? WHERE tenant_id = ? AND retired_at IS NULL",
        )
        .run("2020-09-08T00:03:00.000Z", "tenant-a");
      expect(() =>
        insert.run(
          "tenant-a",
          "2020-09-08T00:04:00.000Z",
          "2020-09-08T00:05:00.000Z",
          "operator",
          null,
        ),
      ).not.toThrow();
      expect(
        database.prepare("SELECT count(*) AS count FROM inbound_capture_window").get(),
      ).toEqual({ count: 3 });
    } finally {
      database.close();
    }
  });
});

function databaseThrough(target) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
    if (migration === target) return database;
  }
  throw new Error(`Migration ${target} is missing`);
}
