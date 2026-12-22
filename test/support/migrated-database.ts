// One migrated SQLite schema per run, copied into each caller's own database.
// Migration tests replay the files themselves and do not use this.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inject } from "vitest";

import { copyStatements, replayMigrations } from "./migrations";

const images = new Map<string, Uint8Array>();

/** A new in-memory database at the latest schema, or at the schema after `through`. */
export function migratedDatabase(through?: string): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  loadMigrations(database, through);
  return database;
}

/** The statements that give an empty local D1 database a copy of the same database. */
export function migratedStatements(through?: string): string[] {
  const database = migratedDatabase(through);
  const statements = copyStatements(database);
  database.close();
  return statements;
}

/** Brings an empty database to the same state as replaying the migrations into it. */
export function loadMigrations(database: DatabaseSync, through?: string): void {
  // Node 24 has no serialize or deserialize, so it replays.
  if (typeof database.deserialize !== "function") {
    replayMigrations(database, through);
    return;
  }
  database.deserialize(image(through));
  // A connection setting, so the copy does not carry it. The migrations leave it on.
  database.exec("PRAGMA foreign_keys = ON");
}

function image(through: string | undefined): Uint8Array {
  const name = through ?? "latest";
  let bytes = images.get(name);
  if (bytes) return bytes;
  // Test files run in separate processes, so they share the image through a file.
  const directory = inject("migratedDatabaseDirectory");
  const file = directory ? join(directory, `${name}.sqlite`) : undefined;
  if (file && existsSync(file)) {
    bytes = readFileSync(file);
  } else {
    const source = new DatabaseSync(":memory:");
    replayMigrations(source, through);
    bytes = source.serialize();
    source.close();
    if (file) {
      // Rename, so that another worker never reads a partly written file.
      writeFileSync(`${file}.${String(process.pid)}`, bytes);
      renameSync(`${file}.${String(process.pid)}`, file);
    }
  }
  images.set(name, bytes);
  return bytes;
}
