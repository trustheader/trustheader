// Reads the migration files for the shared database helpers. It imports nothing
// from Vitest, so that a Vitest config can use it too.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

export function replayMigrations(database: DatabaseSync, through?: string): void {
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && (through === undefined || name <= through))
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
}

/**
 * The statements that copy a database into an empty one, for local D1, which
 * cannot load an SQLite image. Run them in one batch.
 */
export function copyStatements(database: DatabaseSync): string[] {
  const schema = database
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY rowid",
    )
    .all() as { type: string; name: string; sql: string }[];
  const sqlOf = (type: string) => schema.filter((entry) => entry.type === type).map((e) => e.sql);
  const tables = schema.filter((entry) => entry.type === "table").map((entry) => entry.name);
  const sequenced = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'")
    .get();
  return [
    "PRAGMA defer_foreign_keys = ON",
    ...sqlOf("table"),
    // Before the rows: a foreign key can point at a unique index.
    ...sqlOf("index"),
    ...tables.flatMap((table) => rowStatements(database, table)),
    ...(sequenced
      ? ["DELETE FROM sqlite_sequence", ...rowStatements(database, "sqlite_sequence")]
      : []),
    ...sqlOf("view"),
    // Last, so that copying the rows does not fire them again.
    ...sqlOf("trigger"),
  ];
}

function rowStatements(database: DatabaseSync, table: string): string[] {
  const columns = database
    .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0")
    .all(table)
    .map((column) => `"${String(column.name)}"`);
  const values = columns.map((column) => `quote(${column})`).join(" || ', ' || ");
  return database
    .prepare(
      `SELECT 'INSERT INTO "${table}" (${columns.join(", ").replaceAll("'", "''")}) VALUES (' || ${values} || ')' AS statement FROM "${table}"`,
    )
    .all()
    .map((row) => String(row.statement));
}
