import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
  diagnosticsScopeSql,
  EXPORT_SCOPE_SQL,
  SELECTOR_PASS_SCOPE_SQL,
  SNAPSHOT_SCOPE_SQL,
} from "../../scripts/ci/measure-d1-rows-read.mjs";
import { inspectSelectorSchema } from "../../scripts/ci/selector-history-headroom.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const temporaryPaths = [];

afterEach(() => {
  for (const directory of temporaryPaths.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

// Wrangler starts a runtime for each migration file, so applying them takes longer
// with every one added. This limit and the test's leave room for that on a busy machine.
const commandTimeoutMs = 240_000;

function runLocalD1(context, label, command, { json = false } = {}) {
  const env = { ...process.env };
  for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"])
    delete env[name];
  const result = spawnSync(
    "npx",
    [
      "--no-install",
      "wrangler",
      "d1",
      ...command,
      "DB",
      "--local",
      "--persist-to",
      context.persistence,
      "--config",
      context.configPath,
      "--env",
      "processor",
      ...(json ? ["--json"] : []),
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: commandTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...env,
        CI: "1",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_WRITE_LOGS: "false",
      },
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label}: ${result.error?.message ?? result.stderr.trim().slice(-1000) ?? "failed"}`,
    );
  }
  return result.stdout;
}

function execute(context, label, flag, value) {
  const raw = runLocalD1(context, label, ["execute", `--${flag}`, value], { json: true });
  const payload = JSON.parse(raw.slice(raw.indexOf("[")));
  expect(
    payload.every((result) => result.success === true),
    label,
  ).toBe(true);
  return payload;
}

function query(context, label, sql) {
  const batches = execute(context, label, "command", sql);
  expect(batches, label).toHaveLength(1);
  return batches[0];
}

describe("fresh local D1 migration and seed rehearsal", () => {
  it("applies every migration from zero and loads the synthetic local seed", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "empty-target-deploy-"));
    temporaryPaths.push(directory);
    const context = {
      configPath: path.join(directory, "wrangler.json"),
      persistence: path.join(directory, "state"),
    };
    // The tracked configuration, resolved as CI preflights it, so that a broken D1
    // binding or `migrations_dir` in wrangler.jsonc fails here.
    const resolved = spawnSync(
      process.execPath,
      [
        "scripts/ci/resolve-config.mjs",
        "--preflight",
        "--input",
        "wrangler.jsonc",
        "--output",
        context.configPath,
      ],
      { cwd: root, encoding: "utf8", timeout: 30_000 },
    );
    expect(resolved.status, resolved.stderr).toBe(0);

    const emptySchema = query(
      context,
      "selector preflight schema",
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
    );
    expect(emptySchema.results).toEqual([]);
    expect(inspectSelectorSchema(emptySchema.results).applicationTableCount).toBe(0);

    runLocalD1(context, "migrations from zero", ["migrations", "apply"]);
    const scopes = [
      SNAPSHOT_SCOPE_SQL,
      SELECTOR_PASS_SCOPE_SQL,
      diagnosticsScopeSql({
        previousFrom: "2026-08-01T00:00:00.000Z",
        to: "2026-10-01T00:00:00.000Z",
      }),
      EXPORT_SCOPE_SQL,
    ];
    const migratedAndScopes = execute(
      context,
      "migration ledger and rows-read scopes",
      "command",
      ["SELECT COUNT(*) AS n FROM d1_migrations", ...scopes].join(";\n"),
    );
    expect(migratedAndScopes).toHaveLength(5);
    const migrationFiles = readdirSync(path.join(root, "migrations")).filter((name) =>
      name.endsWith(".sql"),
    );
    expect(migratedAndScopes[0].results[0].n).toBe(migrationFiles.length);
    for (const [index, result] of migratedAndScopes.slice(1).entries()) {
      expect(result.results, `rows-read scope ${index + 1}`).toEqual([]);
      expect(result.meta.rows_read).toBeUndefined();
    }

    execute(context, "local seed SQL", "file", path.join(root, "test/fixtures/dx/seed.sql"));
    const seededCounts = query(
      context,
      "seed population count",
      `SELECT (SELECT COUNT(*) FROM tenant) AS tenants,
              (SELECT COUNT(*) FROM monitored_domain) AS domains,
              (SELECT COUNT(*) FROM report) AS reports,
              (SELECT COUNT(*) FROM report WHERE report_type = 'dmarc-aggregate') AS aggregates,
              (SELECT COUNT(DISTINCT r."id") FROM report r JOIN tlsrpt_policy p
               ON p.tenant_id = r.tenant_id AND p.report_id = r."id"
               WHERE r.report_type = 'tlsrpt') AS tlsReportsWithPolicy`,
    );
    expect(seededCounts.results[0]).toEqual({
      tenants: 1,
      domains: 6,
      reports: 8,
      aggregates: 5,
      tlsReportsWithPolicy: 3,
    });
  }, 300_000);
});
