import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const workflow = readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
const boundary = "Record and prove a restorable pre-migration database boundary";
const rehearsal =
  "Rehearse pending migrations against a disposable copy of the production snapshot";
const privateMarker = "synthetic_private_payload";
const directories = [];

// Lexical table order, inserts both inside and outside an explicit transaction,
// an index, a trigger, and a quoted value spanning statements/lines.
const snapshot = `PRAGMA foreign_keys = OFF;
CREATE TABLE assessment_run (id INTEGER PRIMARY KEY, report_id INTEGER REFERENCES report(id));
INSERT INTO assessment_run VALUES (10, 1);
CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
INSERT INTO d1_migrations VALUES (1, '0001_init.sql');
CREATE TABLE report (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
CREATE TABLE report_note (report_id INTEGER REFERENCES report(id), note TEXT);
CREATE INDEX report_label ON report(label);
CREATE TRIGGER note_report AFTER INSERT ON report
BEGIN
  INSERT INTO report_note VALUES (new.id, new.label);
END;
BEGIN;
INSERT INTO report VALUES (1, 'line one; it''s quoted
line two');
COMMIT;
INSERT INTO report VALUES (2, '${privateMarker}');
`;

function runScript(step) {
  const [, block] = workflow.split(`\n      - name: ${step}\n`, 2);
  const match = /^ {8}run: (\||>-)\n((?:^ {10}[^\n]*\n|^\n)+)/mu.exec(block ?? "");
  if (!match) throw new Error(`Cannot read the Bash body of ${step}`);
  const [, style, body] = match;
  const script = body.replace(/^ {10}/gmu, "");
  return style === "|" ? script : script.trim().replaceAll("\n", " ");
}

function fixture(sql, exportStatus = 0) {
  const directory = mkdtempSync(path.join(tmpdir(), "release-restore-boundary-"));
  directories.push(directory);
  const bin = path.join(directory, "bin");
  const migrations = path.join(directory, "migrations");
  const dump = path.join(directory, "production-before.sql");
  const db = path.join(directory, "restore-proof.sqlite");
  const counts = path.join(directory, "pre-migration-counts");
  mkdirSync(bin);
  mkdirSync(migrations);
  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "scripts", "ci"));
  writeFileSync(
    path.join(directory, "scripts", "ci", "rehearse-migrations.mjs"),
    readFileSync(path.join(root, "scripts", "ci", "rehearse-migrations.mjs")),
  );
  writeFileSync(path.join(migrations, "0001_init.sql"), "SELECT 1;");
  writeFileSync(
    path.join(migrations, "0002_pending.sql"),
    "CREATE UNIQUE INDEX report_label_unique ON report(label);",
  );
  writeFileSync(path.join(directory, "export.sql"), sql);
  // Replace only the network edge. Never pass through to npx/Wrangler.
  writeFileSync(
    path.join(bin, "npx"),
    `#!/bin/bash
set -eu
case "$*" in
  "wrangler d1 migrations list DB --remote --cwd $RUNNER_TEMP --config $RUNNER_TEMP/wrangler.production.json --env processor")
    printf '%s\\n' '│ 0002_pending.sql │' ;;
  "wrangler d1 execute DB --remote --cwd $RUNNER_TEMP --config $RUNNER_TEMP/wrangler.production.json --env processor --command PRAGMA quick_check --json")
    printf '%s\\n' '[{"success":true,"results":[{"quick_check":"ok"}]}]' ;;
  "wrangler d1 execute DB --remote --cwd $RUNNER_TEMP --config $RUNNER_TEMP/wrangler.production.json --env processor --command PRAGMA foreign_key_check --json")
    printf '%s\\n' '[{"success":true,"results":[]}]' ;;
  "wrangler d1 export DB --remote --cwd $RUNNER_TEMP --config $RUNNER_TEMP/wrangler.production.json --env processor --output $RUNNER_TEMP/production-before.sql --skip-confirmation")
    cp "$RUNNER_TEMP/export.sql" "$RUNNER_TEMP/production-before.sql"
    if [[ "$EXPORT_STATUS" != 0 ]]; then
      printf '%s\\n' '${privateMarker}' >&2
      exit "$EXPORT_STATUS"
    fi ;;
  *) exit 98 ;;
esac
`,
    { mode: 0o700 },
  );

  return {
    db,
    dump,
    counts,
    run(step) {
      const args = ["--noprofile", "--norc", "-eo", "pipefail", "-c", runScript(step)];
      const result = spawnSync("bash", args, {
        cwd: directory,
        encoding: "utf8",
        env: {
          EXPORT_STATUS: String(exportStatus),
          HOME: directory,
          LC_ALL: "C",
          PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
          RUNNER_TEMP: directory,
          TMPDIR: directory,
        },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 4_000,
      });
      if (result.error) throw result.error;
      return result;
    },
  };
}

function rows(db, query) {
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    return database.prepare(query).all();
  } finally {
    database.close();
  }
}

function stageLog(phase, status = 0) {
  return new RegExp(
    `^restore-boundary phase=${phase} event=finish exit=${status} elapsed_seconds=\\d+$`,
    "mu",
  );
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("release restore boundary", () => {
  it("times each phase, preserves the dump and data, and feeds the unchanged rehearsal step", () => {
    // This synthetic-only statement records the active connection setting.
    const sql = `${snapshot}CREATE TABLE import_setting AS SELECT synchronous FROM pragma_synchronous;\n`;
    const env = fixture(sql);
    const restored = env.run(boundary);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toBe("");
    expect(restored.stderr).not.toContain(privateMarker);
    const phases = [
      "migration-inventory",
      "pending-list",
      "remote-quick-check",
      "remote-quick-check-result",
      "remote-foreign-key-check",
      "remote-foreign-key-check-result",
      "export",
      "local-import",
      "local-integrity-check",
      "local-foreign-key-check",
      "local-report-count",
      "local-assessment-count",
    ];
    const lines = restored.stderr.trim().split("\n");
    expect(lines).toHaveLength(phases.length * 2);
    for (const [index, phase] of phases.entries()) {
      expect(lines[index * 2]).toBe(`restore-boundary phase=${phase} event=start`);
      expect(lines[index * 2 + 1]).toMatch(stageLog(phase));
    }
    expect(readFileSync(env.dump)).toEqual(Buffer.from(sql));
    expect(readFileSync(env.counts, "utf8")).toBe("2 1\n");
    expect(rows(env.db, "SELECT id, report_id FROM assessment_run")).toEqual([
      { id: 10, report_id: 1 },
    ]);
    expect(rows(env.db, "SELECT report_id, note FROM report_note ORDER BY report_id")).toEqual([
      { report_id: 1, note: "line one; it's quoted\nline two" },
      { report_id: 2, note: privateMarker },
    ]);
    expect(
      rows(env.db, "SELECT id, label FROM report INDEXED BY report_label ORDER BY id"),
    ).toEqual([
      { id: 1, label: "line one; it's quoted\nline two" },
      { id: 2, label: privateMarker },
    ]);
    expect(rows(env.db, "SELECT synchronous FROM import_setting")).toEqual([{ synchronous: 0 }]);
    const preimage = readFileSync(env.db);
    const rehearsed = env.run(rehearsal);
    expect(rehearsed.status, rehearsed.stderr).toBe(0);
    expect(JSON.parse(rehearsed.stdout)).toEqual({
      appliedCount: 1,
      appliedMigrations: ["0002_pending.sql"],
      foreignKeyViolations: 0,
      integrityCheck: "ok",
    });
    expect(readFileSync(env.db)).toEqual(preimage);
  }, 10_000);

  it("does not import a nonempty prefix when the exporter exits unsuccessfully", () => {
    const env = fixture(snapshot, 23);
    const restored = env.run(boundary);
    expect(restored.status).toBe(23);
    expect(readFileSync(env.dump, "utf8")).toBe(snapshot);
    expect(existsSync(env.db)).toBe(false);
    expect(existsSync(env.counts)).toBe(false);
    expect(restored.stderr).toMatch(stageLog("export", 23));
    expect(restored.stderr).not.toContain(privateMarker);
    expect(restored.stderr).not.toContain("phase=local-import");
  });

  it("rejects an empty successful export before SQLite opens the output database", () => {
    const env = fixture("");
    const restored = env.run(boundary);
    expect(restored.status).toBe(1);
    expect(existsSync(env.db)).toBe(false);
    expect(existsSync(env.counts)).toBe(false);
    expect(restored.stderr).toMatch(stageLog("local-import", 1));
  });

  it("bails on a late SQL error without executing the next statement or logging error text", () => {
    const env = fixture(`${snapshot}INSERT INTO ${privateMarker} VALUES (1);
INSERT INTO report VALUES (99, 'must not run');
`);
    const restored = env.run(boundary);
    expect(restored.status).toBe(1);
    expect(rows(env.db, "SELECT id FROM report ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
    expect(existsSync(env.counts)).toBe(false);
    expect(restored.stderr).toMatch(stageLog("local-import", 1));
    expect(restored.stderr).not.toContain(privateMarker);
    expect(restored.stderr).not.toContain("phase=local-integrity-check");
  });

  it("rejects a dump truncated inside a statement even when export reported success", () => {
    const env = fixture(`${snapshot}INSERT INTO report VALUES (99, '${privateMarker}`);
    const restored = env.run(boundary);
    expect(restored.status).toBe(1);
    expect(existsSync(env.counts)).toBe(false);
    expect(restored.stderr).toMatch(stageLog("export"));
    expect(restored.stderr).toMatch(stageLog("local-import", 1));
    expect(restored.stderr).not.toContain(privateMarker);
  });

  it.each([
    ["orphaned row", "INSERT INTO assessment_run VALUES (11, 99);"],
    [
      "foreign-key check error with no result rows",
      `CREATE TABLE ${privateMarker} (label TEXT REFERENCES report(label));`,
    ],
  ])("refuses an %s before writing counts", (_case, tail) => {
    const env = fixture(`${snapshot}${tail}\n`);
    const restored = env.run(boundary);
    expect(restored.status).toBe(1);
    expect(existsSync(env.counts)).toBe(false);
    expect(restored.stderr).toMatch(stageLog("local-integrity-check"));
    expect(restored.stderr).toMatch(stageLog("local-foreign-key-check", 1));
    expect(restored.stderr).not.toContain(privateMarker);
    expect(restored.stderr).not.toContain("phase=local-report-count");
  });
});
