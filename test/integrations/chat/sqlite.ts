import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";

export { migratedDatabase as databaseThrough } from "../../support/migrated-database";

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
