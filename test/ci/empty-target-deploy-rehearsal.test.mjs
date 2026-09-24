import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { evaluateRowsReadBudget } from "../../scripts/ci/d1-rows-read-budget.mjs";
import {
  allowEmptyRowsReadScope,
  diagnosticsScopeSql,
  EXPORT_SCOPE_SQL,
  measuredCount,
  measuredScope,
  operationMeasurement,
  SELECTOR_PASS_SCOPE_SQL,
  SNAPSHOT_SCOPE_SQL,
} from "../../scripts/ci/measure-d1-rows-read.mjs";
import { assertStaging } from "../../scripts/ci/seed-staging.mjs";
import {
  allowEmptyStagingSchema,
  initializationUnmeasuredResult,
  inspectSelectorSchema,
} from "../../scripts/ci/selector-history-headroom.mjs";

const remoteResult = (results = []) => ({
  success: true,
  results,
  meta: { rows_read: 0 },
});
const root = path.resolve(import.meta.dirname, "../..");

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
      timeout: 90_000,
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
  const raw = runLocalD1(context, label, ["execute", "--" + flag, value], { json: true });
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

describe("empty staging D1 deploy decisions", () => {
  it("rehearses a fresh local D1 through Deploy order", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "empty-target-deploy-"));
    const context = {
      configPath: path.join(directory, "wrangler.json"),
      persistence: path.join(directory, "state"),
    };
    const config = {
      compatibility_date: "2026-08-17",
      env: {
        processor: {
          name: "sta-trustheader-processor-local",
          d1_databases: [
            {
              binding: "DB",
              database_name: "sta-trustheader-local-rehearsal",
              database_id: "00000000-0000-0000-0000-000000000001",
              migrations_dir: path.join(root, "migrations"),
            },
          ],
        },
      },
    };
    writeFileSync(context.configPath, JSON.stringify(config));
    const observations = [];

    const emptySchema = query(
      context,
      "selector preflight schema",
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
    );
    expect(emptySchema.results).toEqual([]);
    expect(
      initializationUnmeasuredResult(
        "2026-09-24T00:00:00.000Z",
        inspectSelectorSchema(emptySchema.results),
      ).state,
    ).toBe("initialization-unmeasured");
    observations.push([
      "selector preflight",
      "empty schema, unmeasured",
      "empty schema, unmeasured",
    ]);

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
    const migratedCount = migratedAndScopes[0].results[0].n;
    expect(migratedCount).toBeGreaterThan(0);
    observations.push(["migrations", "applied from zero", `${migratedCount} applied`]);
    for (const [index, result] of migratedAndScopes.slice(1).entries()) {
      expect(result.results, `rows-read scope ${index + 1}`).toEqual([]);
      expect(result.meta.rows_read).toBeUndefined();
    }
    observations.push([
      "rows-read scopes",
      "four empty scopes",
      "four empty scopes; no local rows_read",
    ]);

    assertStaging({ "--deployment-environment": "staging" }, config);
    execute(context, "guarded seed SQL", "file", path.join(root, "test/fixtures/dx/seed.sql"));
    execute(
      context,
      "managed-record setup",
      "file",
      path.join(root, "e2e/fixtures/wave77-managed-records-setup.sql"),
    );
    const fixtureCountSql = `SELECT
      (SELECT COUNT(*) FROM domain_dns_snapshot WHERE id IN ('wave77-managed-proof-previous','wave77-managed-proof-current')) AS snapshots,
      (SELECT COUNT(*) FROM domain_dns_snapshot_record WHERE snapshot_id IN ('wave77-managed-proof-previous','wave77-managed-proof-current')) AS records`;
    const seededAndSetup = execute(
      context,
      "seed population and managed-record setup count",
      "command",
      [
        "SELECT (SELECT COUNT(*) FROM tenant) AS tenants, (SELECT COUNT(*) FROM monitored_domain) AS domains, (SELECT COUNT(*) FROM report) AS reports",
        fixtureCountSql,
      ].join(";\n"),
    );
    expect(seededAndSetup).toHaveLength(2);
    expect(seededAndSetup[0].results[0]).toEqual({ tenants: 1, domains: 6, reports: 7 });
    observations.push([
      "guarded seed SQL",
      "synthetic population",
      "1 tenant, 6 domains, 7 reports",
    ]);
    expect(seededAndSetup[1].results[0]).toEqual({
      snapshots: 2,
      records: 6,
    });
    observations.push(["fixture setup", "2 snapshots, 6 records", "2 snapshots, 6 records"]);

    execute(
      context,
      "managed-record teardown",
      "file",
      path.join(root, "e2e/fixtures/wave77-managed-records-teardown.sql"),
    );
    expect(query(context, "managed-record teardown count", fixtureCountSql).results[0]).toEqual({
      snapshots: 0,
      records: 0,
    });
    observations.push(["fixture teardown", "0 snapshots, 0 records", "0 snapshots, 0 records"]);
    console.log(JSON.stringify({ emptyTargetRehearsal: observations }));
  }, 90_000);

  it("admits an unmeasured selector initialization before migrations only for staging", () => {
    const schema = inspectSelectorSchema([]);
    expect(allowEmptyStagingSchema("processor", "staging")).toBe(true);
    expect(allowEmptyStagingSchema("processor", "production")).toBe(false);
    expect(initializationUnmeasuredResult("2026-09-24T00:00:00.000Z", schema)).toMatchObject({
      state: "initialization-unmeasured",
      applicationTableCount: 0,
    });
  });

  it("admits empty rows-read scopes for staging with the processor Worker environment", () => {
    expect(allowEmptyRowsReadScope("processor", "staging")).toBe(true);
    expect(allowEmptyRowsReadScope("processor", "production")).toBe(false);
    expect(measuredScope(remoteResult(), "fresh scope")).toBeNull();
    expect(measuredCount(remoteResult([{ n: 0 }]), "fresh source count")).toBe(0);
  });

  it("keeps all four empty-scope budgets enforceable on D1 remote metadata", () => {
    const operations = [
      "app.assessment.selector-pass-rate",
      "app.assessment.selector-snapshot-history",
      "app.diagnostics.totals-30d",
      "scheduled-export.latest-findings",
    ];
    const measurements = operations.map((operation) =>
      operationMeasurement({
        operation,
        name: operation,
        result: remoteResult(),
        population: "empty",
      }),
    );
    expect(evaluateRowsReadBudget(measurements).map(({ rowsRead }) => rowsRead)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(() => measuredScope({ success: true, results: [], meta: {} }, "local result")).toThrow(
      "local result did not return measured metadata.",
    );
  });

  it("keeps the seed guard on staging-shaped configuration", () => {
    const options = { "--deployment-environment": "staging" };
    const config = {
      env: {
        processor: {
          name: "sta-trustheader-processor",
          d1_databases: [{ binding: "DB", database_name: "sta-trustheader-local" }],
        },
      },
    };
    expect(() => assertStaging(options, config)).not.toThrow();
    expect(() => assertStaging({ "--deployment-environment": "production" }, config)).toThrow(
      "seed refused: deployment environment is not staging",
    );
  });
});
