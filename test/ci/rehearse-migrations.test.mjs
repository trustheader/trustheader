import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  parsePendingMigrationsOutput,
  rehearseMigrations,
} from "../../scripts/ci/rehearse-migrations.mjs";

const temporaryPaths = [];

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "rehearse-migrations-"));
  temporaryPaths.push(directory);
  return directory;
}

function createSnapshot(filePath, statements) {
  const database = new DatabaseSync(filePath);
  try {
    database.exec("PRAGMA foreign_keys = ON;");
    for (const statement of statements) database.exec(statement);
  } finally {
    database.close();
  }
}

afterEach(() => {
  for (const directory of temporaryPaths.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("parsePendingMigrationsOutput", () => {
  it("parses empty and box-table Wrangler migration lists in numeric-prefix order", () => {
    expect(parsePendingMigrationsOutput("No migrations to apply!\n")).toEqual([]);
    const wranglerTable = [
      "Migrations to be applied:",
      "┌──────────────────────────────┐",
      "│ name                         │",
      "├──────────────────────────────┤",
      "│ 0010_second.sql              │",
      "│ 0002_first.sql               │",
      "└──────────────────────────────┘",
    ].join("\n");
    expect(parsePendingMigrationsOutput(wranglerTable)).toEqual([
      "0002_first.sql",
      "0010_second.sql",
    ]);
  });
});

describe("rehearseMigrations", () => {
  it("applies pending migrations in numeric-prefix order without mutating the source snapshot", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const workPath = path.join(directory, "rehearsal.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, [
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
      "CREATE TABLE parent (id INTEGER PRIMARY KEY);",
      "INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');",
      "INSERT INTO parent (id) VALUES (1);",
    ]);
    const beforeBytes = readFileSync(sourcePath);

    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(
      path.join(migrationsDir, "0001_init.sql"),
      "CREATE TABLE parent (id INTEGER PRIMARY KEY);",
    );
    writeFileSync(
      path.join(migrationsDir, "0002_child.sql"),
      "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id)); INSERT INTO child VALUES (10, 1);",
    );
    writeFileSync(
      path.join(migrationsDir, "0010_grandchild.sql"),
      "CREATE TABLE grandchild (id INTEGER PRIMARY KEY, child_id INTEGER NOT NULL REFERENCES child(id)); INSERT INTO grandchild VALUES (100, 10);",
    );

    const result = rehearseMigrations({
      migrationsDir,
      pendingOutput: "│ 0002_child.sql │\n│ 0010_grandchild.sql │\n",
      sqlitePath: sourcePath,
      workingPath: workPath,
    });

    expect(result).toEqual({
      appliedCount: 2,
      appliedMigrations: ["0002_child.sql", "0010_grandchild.sql"],
      foreignKeyViolations: 0,
      integrityCheck: "ok",
    });
    expect(readFileSync(sourcePath).equals(beforeBytes)).toBe(true);
  });

  it("refuses to proceed when application tables exist without d1_migrations", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, ["CREATE TABLE report (id INTEGER PRIMARY KEY);"]);
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "SELECT 1;");

    expect(() =>
      rehearseMigrations({
        migrationsDir,
        sqlitePath: sourcePath,
      }),
    ).toThrow(/d1_migrations/u);
  });

  it("fails closed when pending migrations disagree with pending-before.txt", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, [
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
      "INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');",
    ]);
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "SELECT 1;");
    writeFileSync(path.join(migrationsDir, "0002_next.sql"), "SELECT 1;");

    expect(() =>
      rehearseMigrations({
        migrationsDir,
        pendingOutput: "No migrations to apply!",
        sqlitePath: sourcePath,
      }),
    ).toThrow(/pending migration list mismatch/u);
  });

  it("fails on a data-dependent UNIQUE violation against existing rows", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, [
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
      "CREATE TABLE item (id INTEGER PRIMARY KEY, code TEXT NOT NULL);",
      "INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');",
      "INSERT INTO item VALUES (1, 'dup'), (2, 'dup');",
    ]);
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "SELECT 1;");
    writeFileSync(
      path.join(migrationsDir, "0002_unique.sql"),
      "CREATE UNIQUE INDEX item_code_unique ON item(code);",
    );

    expect(() =>
      rehearseMigrations({
        migrationsDir,
        pendingOutput: "│ 0002_unique.sql │",
        sqlitePath: sourcePath,
      }),
    ).toThrow(/0002_unique\.sql/u);
  });

  it("supports PRAGMA defer_foreign_keys = ON within D1's implicit transaction", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, [
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
      "CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
      "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));",
      "INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');",
      "INSERT INTO parent VALUES (1, 'ok');",
      "INSERT INTO child VALUES (10, 1);",
    ]);
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "SELECT 1;");
    writeFileSync(
      path.join(migrationsDir, "0002_defer_fk.sql"),
      `PRAGMA defer_foreign_keys = ON;
       DELETE FROM parent WHERE id = 1;
       INSERT INTO parent (id, label) VALUES (1, 'v2');
       INSERT INTO child (id, parent_id) VALUES (20, 2);
       INSERT INTO parent (id, label) VALUES (2, 'added-after-child');`,
    );

    const result = rehearseMigrations({
      migrationsDir,
      pendingOutput: "│ 0002_defer_fk.sql │",
      sqlitePath: sourcePath,
    });
    expect(result.appliedCount).toBe(1);
    expect(result.foreignKeyViolations).toBe(0);
  });

  it("rejects foreign-key violations even when a migration attempts PRAGMA foreign_keys = OFF", () => {
    const directory = temporaryDirectory();
    const sourcePath = path.join(directory, "restore-proof.sqlite");
    const migrationsDir = path.join(directory, "migrations");
    createSnapshot(sourcePath, [
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
      "CREATE TABLE parent (id INTEGER PRIMARY KEY);",
      "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));",
      "INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');",
      "INSERT INTO parent VALUES (1);",
    ]);
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "SELECT 1;");
    writeFileSync(
      path.join(migrationsDir, "0002_broken_fk.sql"),
      `PRAGMA foreign_keys = OFF;
       INSERT INTO child VALUES (99, 9999);`,
    );

    expect(() =>
      rehearseMigrations({
        migrationsDir,
        pendingOutput: "│ 0002_broken_fk.sql │",
        sqlitePath: sourcePath,
      }),
    ).toThrow(/foreign key|0002_broken_fk\.sql/iu);
  });
});
