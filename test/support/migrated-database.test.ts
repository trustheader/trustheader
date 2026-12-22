import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { migratedDatabase, migratedStatements } from "./migrated-database";
import { copyStatements } from "./migrations";

const directory = join(import.meta.dirname, "..", "..", "migrations");

function replayed(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(directory, file), "utf8"));
  }
  return database;
}

function contents(database: DatabaseSync): unknown {
  const schema = database.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
  const rows = schema
    .filter((entry) => entry.type === "table")
    .map((entry) => [
      entry.name,
      database.prepare(`SELECT count(*) AS count FROM "${String(entry.name)}"`).get(),
    ]);
  return { schema, rows, foreignKeys: database.prepare("PRAGMA foreign_keys").get() };
}

function everything(database: DatabaseSync): unknown {
  const schema = database
    .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
    .all();
  return schema.map((entry) => ({
    ...entry,
    rows:
      entry.type === "table"
        ? database.prepare(`SELECT * FROM "${String(entry.name)}" ORDER BY 1, 2`).all()
        : [],
  }));
}

describe("shared migrated database", () => {
  it("matches a replay of every migration", () => {
    expect(contents(migratedDatabase())).toEqual(contents(replayed()));
  });

  it("copies the schema and every row through its statements", () => {
    const source = migratedDatabase();
    const copy = new DatabaseSync(":memory:");
    copy.exec("PRAGMA foreign_keys = ON; BEGIN");
    for (const statement of copyStatements(source)) copy.exec(statement);
    copy.exec("COMMIT");
    expect(everything(copy)).toEqual(everything(source));
    expect(migratedStatements().length).toBeGreaterThan(0);
  });

  it("gives each caller its own database", () => {
    const first = migratedDatabase();
    const second = migratedDatabase();
    first.exec(
      "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('only-first', 'A', '2026-01-01T00:00:00.000Z')",
    );
    const count = "SELECT count(*) AS count FROM tenant WHERE tenant_id = 'only-first'";
    expect(first.prepare(count).get()).toEqual({ count: 1 });
    expect(second.prepare(count).get()).toEqual({ count: 0 });
    expect(migratedDatabase().prepare(count).get()).toEqual({ count: 0 });
  });
});
