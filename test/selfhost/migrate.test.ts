import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { applyMigrations } from "../../src/selfhost/migrate";

function createSqliteD1Shim(database: DatabaseSync): D1Database {
  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) {
        bound = values;
        return statement;
      },
      async run() {
        if (bound.length === 0) database.exec(sql);
        else database.prepare(sql).run(...(bound as never[]));
        return { success: true };
      },
      async all<T>() {
        const rows = database.prepare(sql).all(...(bound as never[])) as T[];
        return { results: rows, success: true };
      },
      sql,
      getBound: () => bound,
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      database.exec("BEGIN");
      try {
        const results = [];
        for (const item of statements) {
          results.push(await item.run());
        }
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

describe("self-hosted migration runner", () => {
  it("applies pending migrations on an existing volume upgrade without losing stored rows", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const DB = createSqliteD1Shim(sqlite);
    const v1 = [
      {
        name: "0001_init.sql",
        sql: "CREATE TABLE items (tenant_id TEXT NOT NULL, label TEXT NOT NULL);",
      },
    ];

    expect(await applyMigrations({ DB, MIGRATIONS: v1 })).toBe(1);
    expect(await applyMigrations({ DB, MIGRATIONS: v1 })).toBe(0);

    sqlite
      .prepare("INSERT INTO items (tenant_id, label) VALUES (?, ?)")
      .run("default", "pre-upgrade");

    const v2 = [
      ...v1,
      {
        name: "0002_add_notes.sql",
        sql: "ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT '';",
      },
    ];
    expect(await applyMigrations({ DB, MIGRATIONS: v2 })).toBe(1);
    expect(await applyMigrations({ DB, MIGRATIONS: v2 })).toBe(0);

    const rows = sqlite.prepare("SELECT tenant_id, label, note FROM items").all();
    expect(rows).toEqual([{ tenant_id: "default", label: "pre-upgrade", note: "" }]);

    const ledger = sqlite.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
    expect(ledger).toEqual([{ name: "0001_init.sql" }, { name: "0002_add_notes.sql" }]);
  });
});
