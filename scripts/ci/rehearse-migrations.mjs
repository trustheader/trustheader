#!/usr/bin/env node
/* global console */

import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const MIGRATION_FILE_PATTERN = /^(\d+)_[A-Za-z0-9._-]+\.sql$/u;
const PENDING_FILE_PATTERN = /\b(\d+_[A-Za-z0-9._-]+\.sql)\b/gu;

function fail(message) {
  throw new Error(message);
}

function migrationPrefixNumber(fileName) {
  const match = MIGRATION_FILE_PATTERN.exec(fileName);
  if (match === null) fail(`invalid migration filename: ${fileName}`);
  return Number.parseInt(match[1], 10);
}

function compareMigrationNames(left, right) {
  const difference = migrationPrefixNumber(left) - migrationPrefixNumber(right);
  return difference !== 0 ? difference : left.localeCompare(right);
}

/**
 * Parse pending migration filenames from `wrangler d1 migrations list` output,
 * returning them in numeric-prefix order.
 */
export function parsePendingMigrationsOutput(text) {
  if (typeof text !== "string") fail("pending migration output must be a string");
  const seen = new Set();
  for (const match of text.matchAll(PENDING_FILE_PATTERN)) {
    seen.add(match[1]);
  }
  return [...seen].sort(compareMigrationNames);
}

/**
 * Rehearse pending D1 migrations against a disposable copy of a pre-migration
 * SQLite snapshot using Node's built-in node:sqlite engine.
 *
 * Matches D1's implicit-transaction semantics per migration file:
 *   PRAGMA foreign_keys = ON;
 *   BEGIN IMMEDIATE;
 *   <migration SQL>
 *   INSERT INTO d1_migrations (name) VALUES (?);
 *   COMMIT;
 * Followed by PRAGMA integrity_check and PRAGMA foreign_key_check.
 */
export function rehearseMigrations({ migrationsDir, pendingOutput, sqlitePath, workingPath }) {
  if (typeof sqlitePath !== "string" || sqlitePath === "") fail("sqlitePath is required");
  if (typeof migrationsDir !== "string" || migrationsDir === "") fail("migrationsDir is required");

  let tempDirectory = null;
  const targetPath =
    workingPath ??
    (() => {
      tempDirectory = mkdtempSync(path.join(tmpdir(), "dmarc-migration-rehearsal-"));
      return path.join(tempDirectory, "rehearsal.sqlite");
    })();

  copyFileSync(sqlitePath, targetPath);

  const database = new DatabaseSync(targetPath);
  try {
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .all()
      .map((row) => String(row.name));

    const hasLedger = tables.includes("d1_migrations");
    if (!hasLedger) {
      if (tables.length > 0) {
        fail(
          "Pre-migration snapshot has application tables without d1_migrations; refusing to rehearse.",
        );
      }
      database.exec(
        "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);",
      );
    }

    const applied = new Set(
      database
        .prepare("SELECT name FROM d1_migrations")
        .all()
        .map((row) => String(row.name)),
    );

    const migrationFiles = readdirSync(migrationsDir)
      .filter((entry) => entry.endsWith(".sql"))
      .sort(compareMigrationNames);

    const pending = migrationFiles.filter((fileName) => !applied.has(fileName));

    if (pendingOutput !== undefined) {
      const expected = parsePendingMigrationsOutput(pendingOutput);
      if (
        pending.length !== expected.length ||
        pending.some((name, index) => name !== expected[index])
      ) {
        fail(
          `pending migration list mismatch: snapshot expects [${pending.join(", ")}], Wrangler listed [${expected.join(", ")}]`,
        );
      }
    }

    const insertApplied = database.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
    for (const fileName of pending) {
      const sql = readFileSync(path.join(migrationsDir, fileName), "utf8");
      database.exec("PRAGMA foreign_keys = ON;");
      database.exec("BEGIN IMMEDIATE;");
      try {
        database.exec(sql);
        insertApplied.run(fileName);
        database.exec("COMMIT;");
      } catch (error) {
        try {
          database.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure when SQLite has already aborted the transaction.
        }
        const detail = error instanceof Error ? error.message : String(error);
        fail(`migration rehearsal failed on ${fileName}: ${detail}`);
      }
    }

    database.exec("PRAGMA foreign_keys = ON;");
    const integrityRows = database.prepare("PRAGMA integrity_check").all();
    if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== "ok") {
      fail("migration rehearsal failed PRAGMA integrity_check");
    }

    const foreignKeyRows = database.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyRows.length !== 0) {
      fail(
        `migration rehearsal left ${foreignKeyRows.length} foreign key violation(s) after applying pending migrations`,
      );
    }

    return {
      appliedCount: pending.length,
      appliedMigrations: pending,
      foreignKeyViolations: 0,
      integrityCheck: "ok",
    };
  } finally {
    database.close();
    if (tempDirectory !== null) {
      rmSync(tempDirectory, { force: true, recursive: true });
    }
  }
}

function parseArguments(args) {
  const allowed = new Set(["--sqlite", "--migrations-dir", "--pending-list", "--work-sqlite"]);
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!allowed.has(key) || value === undefined || value.startsWith("--")) {
      fail(
        "usage: rehearse-migrations.mjs --sqlite <snapshot.sqlite> --migrations-dir <dir> [--pending-list <file>] [--work-sqlite <path>]",
      );
    }
    const name = key.slice(2).replaceAll("-", "_");
    if (values[name] !== undefined) fail(`duplicate argument ${key}`);
    values[name] = value;
  }
  if (!values.sqlite || !values.migrations_dir) {
    fail("--sqlite and --migrations-dir are required");
  }
  return values;
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const pendingOutput =
    options.pending_list !== undefined ? readFileSync(options.pending_list, "utf8") : undefined;
  const result = rehearseMigrations({
    migrationsDir: path.resolve(options.migrations_dir),
    pendingOutput,
    sqlitePath: path.resolve(options.sqlite),
    workingPath: options.work_sqlite !== undefined ? path.resolve(options.work_sqlite) : undefined,
  });
  console.log(JSON.stringify(result));
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
