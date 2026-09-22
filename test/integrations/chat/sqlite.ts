import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "..", "migrations");

export function databaseThrough(lastMigration: string): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}

export function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql): TenantStatement {
      let bindings: readonly unknown[] = [];
      const statement: TenantStatement = {
        bind(...values) {
          bindings = values;
          return this;
        },
        async first() {
          return sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null;
        },
        async all() {
          return {
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) as unknown[],
          };
        },
        async run() {
          const result = sqlite.prepare(sql).run(...sqliteBindings(bindings));
          return { meta: { changes: Number(result.changes) } };
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new Error("test database received a non-SQL binding");
  });
}
