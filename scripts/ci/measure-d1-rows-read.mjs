#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const options = parseArguments(process.argv.slice(2));
const now = new Date();
const toDay = utcDayAfter(now);
const fromDay = shiftUtcDays(toDay, -30);
const previousFromDay = shiftUtcDays(fromDay, -30);
const to = midnightIso(toDay);
const from = midnightIso(fromDay);
const previousFrom = midnightIso(previousFromDay);

const snapshotScope = selectOne(`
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
`);
const selectorPassScope = selectOne(`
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
`);
const diagnosticsScope = selectOne(`
  SELECT tenant_id FROM ingest_receipt_event
  GROUP BY tenant_id ORDER BY COUNT(*) DESC LIMIT 1
`);
const exportScope = selectOne(`
  SELECT tenant_id FROM assessment_finding
  GROUP BY tenant_id ORDER BY COUNT(*) DESC LIMIT 1
`);

const assessmentSource = source("src/features/assessments/repository.ts");
const diagnosticsSource = source("src/features/diagnostics/repository.ts");
const diagnosticsTotals = diagnosticsTotalsMeasurement(diagnosticsSource);
const exportSource = source("src/features/exports/source.ts");
const exportTenant = requiredText(exportScope.tenant_id, "export tenant");
const operations = [
  measure(
    "app.assessment.selector-pass-rate",
    "assessment.selector-pass-rate",
    bind(constantSql(assessmentSource, "selectorPassRateSql"), [
      requiredText(selectorPassScope.tenant_id, "selector-pass tenant"),
      requiredText(selectorPassScope.policy_domain, "selector-pass domain"),
      0,
      Math.floor(now.valueOf() / 1_000),
    ]),
  ),
  measure(
    "app.assessment.selector-snapshot-history",
    "assessment.selector-snapshot-history",
    bind(constantSql(assessmentSource, "selectorSnapshotHistorySql"), [
      requiredText(snapshotScope.tenant_id, "snapshot tenant"),
      requiredText(snapshotScope.domain, "snapshot domain"),
    ]),
  ),
  measure(
    "app.diagnostics.totals-30d",
    "diagnostics.totals",
    bind(diagnosticsTotals.sql, [
      requiredText(diagnosticsScope.tenant_id, "diagnostics tenant"),
      ...diagnosticsTotals.values({ previousFrom, from, to, previousFromDay, fromDay, toDay }),
    ]),
  ),
  measure(
    "scheduled-export.latest-findings",
    "exports.latest-findings",
    bind(loadFindingsSql(exportSource), [exportTenant, to, exportTenant, 5_001]),
  ),
];

writeFileSync(options.output, `${JSON.stringify({ schemaVersion: 1, operations })}\n`);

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

function selectOne(sql) {
  const result = executeRemote(sql)[0];
  if (result?.success !== true || result.results?.length !== 1) {
    throw new Error("D1 rows-read scope selection did not return exactly one row.");
  }
  return result.results[0];
}

function measure(operation, name, sql) {
  const result = executeRemote(sql)[0];
  if (result?.success !== true || !Number.isSafeInteger(result.meta?.rows_read)) {
    throw new Error(`D1 rows-read measurement failed for ${operation}.`);
  }
  return { operation, queries: [{ name, meta: { rows_read: result.meta.rows_read } }] };
}

function executeRemote(command) {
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
