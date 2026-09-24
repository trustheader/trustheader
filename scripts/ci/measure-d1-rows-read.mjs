#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");

export const SNAPSHOT_SCOPE_SQL = `
  SELECT snapshot.tenant_id, snapshot.domain
  FROM domain_dns_snapshot AS snapshot
  WHERE EXISTS (
    SELECT 1 FROM domain_dns_snapshot_record AS record
    WHERE record.tenant_id = snapshot.tenant_id
      AND record.snapshot_id = snapshot.id
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND trim(record.selector_key) <> ''
  )
  GROUP BY snapshot.tenant_id, snapshot.domain
  ORDER BY COUNT(*) DESC
  LIMIT 1
`;
export const SELECTOR_PASS_SCOPE_SQL = `
  SELECT report.tenant_id, report.policy_domain
  FROM report
  INNER JOIN dmarc_row AS row
    ON row.tenant_id = report.tenant_id AND row.report_id = report."id"
  INNER JOIN dmarc_auth_dkim AS auth
    ON auth.tenant_id = row.tenant_id AND auth.dmarc_row_id = row.id
  WHERE auth.selector IS NOT NULL AND trim(auth.selector) <> ''
  GROUP BY report.tenant_id, report.policy_domain
  ORDER BY COUNT(*) DESC
  LIMIT 1
`;
export const EXPORT_SCOPE_SQL = `
  SELECT tenant_id FROM assessment_finding
  GROUP BY tenant_id ORDER BY COUNT(*) DESC LIMIT 1
`;

export function measuredScope(result, label) {
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    !Number.isSafeInteger(result.meta?.rows_read) ||
    result.meta.rows_read < 0
  ) {
    throw new Error(`${label} did not return measured metadata.`);
  }
  if (result.results.length > 1) throw new Error(`${label} returned multiple rows.`);
  return result.results[0] ?? null;
}

export function measuredCount(result, label) {
  measuredScope(result, label);
  if (result.results.length !== 1 || !Number.isSafeInteger(result.results[0]?.n)) {
    throw new Error(`${label} did not return one integer count.`);
  }
  if (result.results[0].n < 0) throw new Error(`${label} returned a negative count.`);
  return result.results[0].n;
}

export function firstRemoteResult(results, label) {
  if (!Array.isArray(results) || results.length !== 1) {
    throw new Error(`${label} did not return exactly one D1 result.`);
  }
  return results[0];
}

export function operationMeasurement({ operation, name, result, population }) {
  if (!["populated", "empty"].includes(population)) {
    throw new Error(`Invalid D1 rows-read population for ${operation}.`);
  }
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    !Number.isSafeInteger(result.meta?.rows_read) ||
    result.meta.rows_read < 0
  ) {
    throw new Error(`D1 rows-read measurement failed for ${operation}.`);
  }
  if (population === "empty" && result.results.length !== 0) {
    throw new Error(`D1 rows-read empty scope returned rows for ${operation}.`);
  }
  return {
    operation,
    population,
    queries: [{ name, meta: { rows_read: result.meta.rows_read } }],
  };
}

export function privateEmptyScope() {
  const tenantId = `__staging_empty_scope_${randomUUID()}__`;
  return { tenantId, domain: `${tenantId}-empty` };
}

export function diagnosticsScopeSql({ previousFrom, to }) {
  return `SELECT tenant_id FROM ingest_receipt_event
    WHERE received_at >= ${literal(previousFrom)} AND received_at < ${literal(to)}
    GROUP BY tenant_id ORDER BY COUNT(*) DESC LIMIT 1`;
}

export function allowEmptyRowsReadScope(_workerEnvironment, deploymentEnvironment) {
  return deploymentEnvironment === "staging";
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const now = new Date();
  const toDay = utcDayAfter(now);
  const fromDay = shiftUtcDays(toDay, -30);
  const previousFromDay = shiftUtcDays(fromDay, -30);
  const to = midnightIso(toDay);
  const from = midnightIso(fromDay);
  const previousFrom = midnightIso(previousFromDay);
  const execute = (sql) =>
    firstRemoteResult(executeRemote(sql, options), "D1 rows-read scope query");
  const staging = allowEmptyRowsReadScope(options.env, process.env.DEPLOYMENT_ENVIRONMENT);
  const snapshotScopeResult = execute(SNAPSHOT_SCOPE_SQL);
  const selectorPassScopeResult = execute(SELECTOR_PASS_SCOPE_SQL);
  const diagnosticsScopeResult = execute(diagnosticsScopeSql({ previousFrom, to }));
  const exportScopeResult = execute(EXPORT_SCOPE_SQL);
  const snapshotScope = measuredScope(snapshotScopeResult, "snapshot scope selection");
  const selectorPassScope = measuredScope(selectorPassScopeResult, "selector-pass scope selection");
  const diagnosticsScope = measuredScope(diagnosticsScopeResult, "diagnostics scope selection");
  const exportScope = measuredScope(exportScopeResult, "export scope selection");
  const empty = staging ? privateEmptyScope() : null;
  const requireScope = (scope, label, sourceSql) => {
    if (scope !== null) return { scope, population: "populated" };
    if (!staging) throw new Error(`${label} has no populated scope; measurement is unproven.`);
    const count = measuredCount(execute(sourceSql(empty)), `${label} empty-source check`);
    if (count !== 0) throw new Error(`${label} empty-source check found a populated scope.`);
    return { scope: empty, population: "empty" };
  };
  const snapshot = requireScope(
    snapshotScope,
    "snapshot",
    ({ tenantId, domain }) => `SELECT COUNT(*) AS n FROM domain_dns_snapshot AS snapshot
      WHERE snapshot.tenant_id=${literal(tenantId)} AND snapshot.domain=${literal(domain)}
        AND EXISTS (SELECT 1 FROM domain_dns_snapshot_record AS record
          WHERE record.tenant_id=snapshot.tenant_id AND record.snapshot_id=snapshot.id
            AND record.record_kind='dkim' AND record.record_type='TXT'
            AND trim(record.selector_key)<>'')`,
  );
  const selectorPass = requireScope(
    selectorPassScope,
    "selector-pass",
    ({ tenantId, domain }) => `SELECT COUNT(*) AS n FROM report
      INNER JOIN dmarc_row AS row
        ON row.tenant_id=report.tenant_id AND row.report_id=report."id"
      INNER JOIN dmarc_auth_dkim AS auth
        ON auth.tenant_id=row.tenant_id AND auth.dmarc_row_id=row.id
      WHERE report.tenant_id=${literal(tenantId)} AND report.policy_domain=${literal(domain)}
        AND auth.selector IS NOT NULL AND trim(auth.selector)<>''`,
  );
  const diagnostics = requireScope(
    diagnosticsScope,
    "diagnostics",
    ({ tenantId }) => `SELECT COUNT(*) AS n FROM ingest_receipt_event
      WHERE tenant_id=${literal(tenantId)}
        AND received_at >= ${literal(previousFrom)} AND received_at < ${literal(to)}`,
  );
  const exported = requireScope(
    exportScope,
    "export",
    ({ tenantId }) => `SELECT COUNT(*) AS n FROM assessment_finding
      WHERE tenant_id=${literal(tenantId)}`,
  );

  const assessmentSource = source("src/features/assessments/repository.ts");
  const diagnosticsSource = source("src/features/diagnostics/repository.ts");
  const diagnosticsTotals = diagnosticsTotalsMeasurement(diagnosticsSource);
  const exportSource = source("src/features/exports/source.ts");
  const operationScope = (value, key) => {
    const raw =
      key === "tenantId"
        ? (value.scope.tenant_id ?? value.scope.tenantId)
        : key === "domain"
          ? (value.scope.domain ?? value.scope.policy_domain)
          : undefined;
    return requiredText(raw, `${key} scope`);
  };
  const operations = [
    operationMeasurement({
      operation: "app.assessment.selector-pass-rate",
      name: "assessment.selector-pass-rate",
      population: selectorPass.population,
      result: firstRemoteResult(
        executeRemote(
          bind(constantSql(assessmentSource, "selectorPassRateSql"), [
            operationScope(selectorPass, "tenantId"),
            operationScope(selectorPass, "domain"),
            0,
            Math.floor(now.valueOf() / 1_000),
          ]),
          options,
        ),
        "assessment.selector-pass-rate",
      ),
    }),
    operationMeasurement({
      operation: "app.assessment.selector-snapshot-history",
      name: "assessment.selector-snapshot-history",
      population: snapshot.population,
      result: firstRemoteResult(
        executeRemote(
          bind(constantSql(assessmentSource, "selectorSnapshotHistorySql"), [
            operationScope(snapshot, "tenantId"),
            operationScope(snapshot, "domain"),
          ]),
          options,
        ),
        "assessment.selector-snapshot-history",
      ),
    }),
    operationMeasurement({
      operation: "app.diagnostics.totals-30d",
      name: "diagnostics.totals",
      population: diagnostics.population,
      result: firstRemoteResult(
        executeRemote(
          bind(diagnosticsTotals.sql, [
            operationScope(diagnostics, "tenantId"),
            ...diagnosticsTotals.values({
              previousFrom,
              from,
              to,
              previousFromDay,
              fromDay,
              toDay,
            }),
          ]),
          options,
        ),
        "diagnostics.totals",
      ),
    }),
    operationMeasurement({
      operation: "scheduled-export.latest-findings",
      name: "exports.latest-findings",
      population: exported.population,
      result: firstRemoteResult(
        executeRemote(
          bind(loadFindingsSql(exportSource), [
            operationScope(exported, "tenantId"),
            to,
            operationScope(exported, "tenantId"),
            5_001,
          ]),
          options,
        ),
        "exports.latest-findings",
      ),
    }),
  ];

  writeFileSync(options.output, `${JSON.stringify({ schemaVersion: 1, operations })}\n`);
}

function parseArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!["--config", "--env", "--output"].includes(key) || value === undefined) {
      throw new Error(
        "Usage: measure-d1-rows-read.mjs --config <absolute> --env <name> --output <path>",
      );
    }
    values[key.slice(2)] = value;
  }
  if (!path.isAbsolute(values.config ?? "") || !values.env || !values.output) {
    throw new Error(
      "Usage: measure-d1-rows-read.mjs --config <absolute> --env <name> --output <path>",
    );
  }
  return values;
}

function source(relativePath) {
  return readFileSync(path.join(root, relativePath), "utf8");
}

function constantSql(contents, name) {
  const match = contents.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`, "u"));
  if (match?.[1] === undefined) throw new Error(`Unable to locate ${name}.`);
  return match[1];
}

function diagnosticsTotalsMeasurement(contents) {
  const match = contents.match(
    /export const DIAGNOSTICS_TOTALS_SOURCE = "(dual-read|projection)" as const;/u,
  );
  if (match?.[1] === "dual-read") {
    return {
      sql: constantSql(contents, "totalsSql"),
      values: ({ previousFrom, from, to }) => [previousFrom, from, to],
    };
  }
  if (match?.[1] === "projection") {
    return {
      sql: constantSql(contents, "projectionTotalsSql"),
      values: ({ previousFromDay, fromDay, toDay }) => [previousFromDay, fromDay, toDay],
    };
  }
  throw new Error("Diagnostics totals source is missing or invalid.");
}

function utcDayAfter(value) {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate() + 1))
    .toISOString()
    .slice(0, 10);
}

function shiftUtcDays(day, days) {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function midnightIso(day) {
  return `${day}T00:00:00.000Z`;
}

function loadFindingsSql(contents) {
  const body = contents.slice(contents.indexOf("async function loadFindings"));
  const match = body.match(/\.prepare\(\n\s*`([\s\S]*?)`,\n\s*\)\n\s*\.bind/u);
  if (match?.[1] === undefined) throw new Error("Unable to locate loadFindings SQL.");
  return match[1].replaceAll("${scoped.sql}", "");
}

function bind(sql, values) {
  let result = sql;
  for (const value of values) result = result.replace("?", () => literal(value));
  if (result.includes("?")) throw new Error("Rows-read harness left an unbound SQL value.");
  return result;
}

function literal(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && !value.includes("?")) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw new Error("Rows-read harness received an unsupported SQL value.");
}

function executeRemote(command, options) {
  const output = execFileSync(
    path.join(root, "node_modules/.bin/wrangler"),
    [
      "d1",
      "execute",
      "DB",
      "--remote",
      "--cwd",
      "/tmp",
      "--config",
      options.config,
      "--env",
      options.env,
      "--command",
      command,
      "--json",
    ],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(output);
}

function requiredText(value, label) {
  if (typeof value !== "string" || value === "") throw new Error(`${label} is missing.`);
  return value;
}

if (process.argv[1] !== undefined && import.meta.url === new URL(process.argv[1], "file:").href) {
  try {
    main();
  } catch {
    // Remote SQL failures can echo the private empty-scope literals. Keep CI output count-only.
    console.error("D1 rows-read measurement failed; no measurement is claimed.");
    process.exitCode = 1;
  }
}
