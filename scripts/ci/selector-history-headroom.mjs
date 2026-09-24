#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");
const budget = 80_000;
const warningFraction = 0.9;
const REQUIRED_SELECTOR_TABLES = Object.freeze([
  "domain_dns_snapshot",
  "domain_dns_snapshot_record",
]);
const SELECTOR_PROJECTION_TABLE = "dkim_selector_snapshot_history";
const SELECTOR_DRIFT_VIEW = "dkim_selector_snapshot_history_drift";

export function inspectSelectorSchema(rows) {
  if (!Array.isArray(rows)) throw new Error("Selector schema result is malformed.");
  const tables = new Set();
  const views = new Set();
  for (const row of rows) {
    if (
      row === null ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      typeof row.name !== "string" ||
      row.name.trim() === "" ||
      typeof row.type !== "string" ||
      !["table", "view"].includes(row.type)
    ) {
      throw new Error("Selector schema result is malformed.");
    }
    if (row.name.startsWith("sqlite_") || row.name.startsWith("_cf_")) continue;
    const collection = row.type === "table" ? tables : views;
    if (collection.has(row.name)) throw new Error("Selector schema result is duplicated.");
    collection.add(row.name);
  }
  if (tables.size === 0) {
    return {
      applicationTableCount: 0,
      projectionPresent: false,
      driftDetectorPresent: false,
      tableNames: [],
      viewNames: [],
    };
  }
  const missing = REQUIRED_SELECTOR_TABLES.filter((name) => !tables.has(name));
  if (missing.length > 0) {
    throw new Error(`Selector schema is partially initialized: missing ${missing.join(", ")}.`);
  }
  return {
    applicationTableCount: tables.size,
    projectionPresent: tables.has(SELECTOR_PROJECTION_TABLE),
    driftDetectorPresent: views.has(SELECTOR_DRIFT_VIEW),
    tableNames: [...tables].sort(),
    viewNames: [...views].sort(),
  };
}

export function initializationUnmeasuredResult(measuredAt, schema) {
  if (
    !Number.isSafeInteger(schema?.applicationTableCount) ||
    schema.applicationTableCount !== 0 ||
    schema.projectionPresent !== false
  ) {
    throw new Error("Initialization result requires an empty application schema.");
  }
  return {
    schemaVersion: 1,
    measuredAt,
    state: "initialization-unmeasured",
    applicationTableCount: 0,
    projectionPresent: false,
  };
}

export function allowEmptyStagingSchema(_workerEnvironment, deploymentEnvironment) {
  return deploymentEnvironment === "staging";
}

export function emptyPopulationUnmeasuredResult(measuredAt, schema, counts) {
  if (
    !Number.isSafeInteger(schema?.applicationTableCount) ||
    schema.applicationTableCount < 1 ||
    !Number.isSafeInteger(counts?.snapshot) ||
    !Number.isSafeInteger(counts?.report) ||
    counts.snapshot !== 0 ||
    counts.report !== 0
  ) {
    throw new Error("Empty selector population requires two zero source counts.");
  }
  return {
    schemaVersion: 1,
    measuredAt,
    state: "empty-population-unmeasured",
    projectionPresent: schema.projectionPresent,
    selectorPopulation: { snapshot: 0, report: 0 },
  };
}

export function measuredQuery(result, label) {
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    !Number.isSafeInteger(result.meta?.rows_read) ||
    result.meta.rows_read < 0
  ) {
    throw new Error(`${label} did not return measured metadata.`);
  }
  return result;
}

export function countResult(result, label) {
  const measured = measuredQuery(result, label);
  if (measured.results.length !== 1 || !Number.isSafeInteger(measured.results[0]?.n)) {
    throw new Error(`${label} did not return one integer count.`);
  }
  if (measured.results[0].n < 0) throw new Error(`${label} returned a negative count.`);
  return measured.results[0].n;
}

/** A low read count is meaningless when the sidecar has lost authoritative rows. */
export function requireSelectorHistoryConsistency(rows) {
  const counts = { missing: 0, unexpected: 0 };
  for (const row of rows) {
    if (!Object.hasOwn(counts, row.drift_kind) || !Number.isSafeInteger(row.n) || row.n < 0)
      throw new Error("Invalid selector drift measurement.");
    counts[row.drift_kind] += row.n;
  }
  if (counts.missing !== 0 || counts.unexpected !== 0)
    throw new Error("Selector projection drift prevents a headroom claim.");
  return counts;
}

/** Project only a positive measured slope; zero growth does not predict a date. */
export function projectSelectorHeadroom({
  rowsRead,
  snapshots,
  rowsPerSnapshot,
  snapshotsPerDay,
  now,
}) {
  if (
    ![rowsRead, snapshots].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    ![rowsPerSnapshot, snapshotsPerDay].every((value) => Number.isFinite(value) && value >= 0) ||
    !Number.isFinite(Date.parse(now))
  )
    throw new Error("Invalid selector growth measurement.");
  const remainingReads = Math.max(0, budget - rowsRead);
  const remainingSnapshots =
    rowsPerSnapshot > 0 ? Math.floor(remainingReads / rowsPerSnapshot) : null;
  const days =
    remainingSnapshots !== null && snapshotsPerDay > 0
      ? remainingSnapshots / snapshotsPerDay
      : null;
  return {
    rowsRead,
    snapshots,
    budget,
    remainingReads,
    rowsPerSnapshot,
    snapshotsPerDay,
    remainingSnapshots,
    projectedCeilingAt:
      days === null || days * 86_400_000 > 8.64e15 - Date.parse(now)
        ? null
        : new Date(Date.parse(now) + days * 86_400_000).toISOString(),
    state: rowsRead >= budget * warningFraction ? "approaching-ceiling" : "within-headroom",
  };
}

export function selectorGrowthSlope(cohorts) {
  if (!Array.isArray(cohorts) || cohorts.length < 2) return 0;
  let slope = 0;
  for (let index = 1; index < cohorts.length; index += 1) {
    const prior = cohorts[index - 1];
    const current = cohorts[index];
    const growth = current.snapshots - prior.snapshots;
    if (growth > 0) slope = Math.max(slope, (current.rowsRead - prior.rowsRead) / growth);
  }
  return Math.max(0, slope);
}

export function bindSelectorHistoryScope(sql, tenantId, domain) {
  if (
    (sql.match(/\?/gu) ?? []).length !== 2 ||
    !/WHERE\s+history\.tenant_id\s*=\s*\?\s+AND\s+history\.domain\s*=\s*\?/u.test(sql)
  )
    throw new Error("Selector query tenant-then-domain binding contract changed.");
  const values = [literal(tenantId), literal(domain)];
  let index = 0;
  return sql.replace(/\?/gu, () => values[index++]);
}

export function selectorCurrentMeasurement(rowsRead, consistencyProven = false) {
  return {
    rowsRead,
    budget,
    projectionPresent: rowsRead !== null,
    measurement:
      rowsRead === null
        ? "legacy-fallback"
        : consistencyProven
          ? "current"
          : "integrity-unverified",
    state:
      rowsRead === null
        ? "unmeasured"
        : !consistencyProven
          ? "unproven"
          : rowsRead >= budget * warningFraction
            ? "approaching-ceiling"
            : "within-headroom",
    snapshotGrowth: rowsRead === null ? "retained-history" : "bounded-to-twelve-per-selector",
    selectorGrowth: "not-projected",
  };
}

function main() {
  const args = process.argv.slice(2);
  if (
    args.length !== 6 ||
    args[0] !== "--config" ||
    args[2] !== "--env" ||
    args[4] !== "--output"
  ) {
    throw new Error(
      "Usage: selector-history-headroom.mjs --config <absolute> --env <name> --output <file>",
    );
  }
  const [, config, , environment, , output] = args;
  if (!path.isAbsolute(config)) throw new Error("An absolute configuration is required.");
  const execute = (sql) => {
    const raw = execFileSync(
      path.join(root, "node_modules/.bin/wrangler"),
      [
        "d1",
        "execute",
        "DB",
        "--remote",
        "--cwd",
        "/tmp",
        "--config",
        config,
        "--env",
        environment,
        "--command",
        sql,
        "--json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return measuredQuery(JSON.parse(raw)[0], "Selector preflight query");
  };
  const writeResult = (result) => {
    writeFileSync(output, `${JSON.stringify(result)}\n`);
    console.log(JSON.stringify(result));
  };
  const schema = inspectSelectorSchema(
    execute(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
    ).results,
  );
  const now = new Date().toISOString();
  if (schema.applicationTableCount === 0) {
    if (!allowEmptyStagingSchema(environment, process.env.DEPLOYMENT_ENVIRONMENT)) {
      throw new Error("Selector preflight has no application schema outside staging.");
    }
    writeResult(initializationUnmeasuredResult(now, schema));
    return;
  }
  const scopeResult = execute(`SELECT s.tenant_id, s.domain FROM domain_dns_snapshot s
    WHERE EXISTS (SELECT 1 FROM domain_dns_snapshot_record r
      WHERE r.tenant_id=s.tenant_id AND r.snapshot_id=s.id AND r.record_kind='dkim'
        AND r.record_type='TXT' AND trim(r.selector_key)<>'')
    GROUP BY s.tenant_id,s.domain ORDER BY count(*) DESC LIMIT 1`);
  if (scopeResult.results.length > 1) {
    throw new Error("Selector preflight scope selection returned multiple rows.");
  }
  const scope = scopeResult.results[0] ?? null;
  if (!scope) {
    const counts = {
      snapshot: countResult(
        execute(`SELECT COUNT(*) AS n FROM domain_dns_snapshot AS snapshot
          WHERE EXISTS (SELECT 1 FROM domain_dns_snapshot_record AS record
            WHERE record.tenant_id=snapshot.tenant_id AND record.snapshot_id=snapshot.id
              AND record.record_kind='dkim' AND record.record_type='TXT'
              AND trim(record.selector_key)<>'')`),
        "selector snapshot population count",
      ),
      report: countResult(
        execute(`SELECT COUNT(*) AS n FROM report
          INNER JOIN dmarc_row AS row
            ON row.tenant_id=report.tenant_id AND row.report_id=report."id"
          INNER JOIN dmarc_auth_dkim AS auth
            ON auth.tenant_id=row.tenant_id AND auth.dmarc_row_id=row.id
          WHERE auth.selector IS NOT NULL AND trim(auth.selector)<>''`),
        "selector report population count",
      ),
    };
    if (
      allowEmptyStagingSchema(environment, process.env.DEPLOYMENT_ENVIRONMENT) &&
      counts.snapshot === 0 &&
      counts.report === 0
    ) {
      writeResult(emptyPopulationUnmeasuredResult(now, schema, counts));
      return;
    }
    throw new Error("Selector preflight has no populated scope; measurement is unproven.");
  }
  const tenant = literal(scope.tenant_id);
  const { domain: selectedDomain } = scope;
  const domain = literal(selectedDomain);
  const history = execute(`SELECT observed_at, count(*) AS n FROM domain_dns_snapshot
    WHERE tenant_id=${tenant} AND domain=${domain}
    GROUP BY observed_at ORDER BY observed_at`).results;
  const snapshots = history.reduce((count, row) => count + row.n, 0);
  const recent = history
    .filter((row) => Date.parse(row.observed_at) >= Date.parse(now) - 30 * 86_400_000)
    .reduce((count, row) => count + row.n, 0);
  const ageDays =
    history.length === 0
      ? 0
      : Math.min(30, (Date.parse(now) - Date.parse(history[0].observed_at)) / 86_400_000);
  const snapshotsPerDay = ageDays > 0 ? recent / ageDays : 0;
  const projectionPresent = schema.projectionPresent;
  const driftDetectorPresent = schema.driftDetectorPresent;
  const drift = driftDetectorPresent
    ? requireSelectorHistoryConsistency(
        execute(
          `SELECT drift_kind, count(*) AS n FROM dkim_selector_snapshot_history_drift
            WHERE tenant_id=${tenant} AND domain=${domain} GROUP BY drift_kind`,
        ).results,
      )
    : null;
  const source = readFileSync(path.join(root, "src/features/assessments/repository.ts"), "utf8");
  const currentSql = source.match(/const selectorSnapshotHistorySql = `([\s\S]*?)`;/u)?.[1];
  if (!currentSql) throw new Error("Current selector query is unavailable.");
  const cohorts = [];
  for (const fraction of [1 / 3, 2 / 3, 1]) {
    const row = history[Math.max(0, Math.ceil(history.length * fraction) - 1)];
    if (!row) continue;
    const cutoff = row.observed_at;
    const cohortSnapshots = history
      .filter((item) => item.observed_at <= cutoff)
      .reduce((sum, item) => sum + item.n, 0);
    const result = execute(legacyQuery(tenant, domain, literal(cutoff)));
    cohorts.push({ snapshots: cohortSnapshots, rowsRead: result.meta.rows_read });
  }
  const legacyRows = cohorts.at(-1)?.rowsRead;
  if (!Number.isSafeInteger(legacyRows)) throw new Error("Legacy growth population is absent.");
  const legacyProjection = projectSelectorHeadroom({
    rowsRead: legacyRows,
    snapshots,
    rowsPerSnapshot: selectorGrowthSlope(cohorts),
    snapshotsPerDay,
    now,
  });
  const current = projectionPresent
    ? execute(bindSelectorHistoryScope(currentSql, scope.tenant_id, selectedDomain))
    : null;
  const currentRowsRead = current?.meta.rows_read ?? null;
  const result = {
    schemaVersion: 1,
    measuredAt: now,
    cohorts,
    legacyProjection,
    current: selectorCurrentMeasurement(currentRowsRead, drift !== null),
    drift,
  };
  writeResult(result);
  const warningRows = currentRowsRead ?? legacyRows;
  if (warningRows >= budget * warningFraction) {
    console.log(
      `::warning::Selector history reads ${warningRows}/${budget} (${result.current.measurement}) before migrations or deployment; inspect measured headroom.`,
    );
  }
}

function literal(value) {
  if (typeof value !== "string" || !value) throw new Error("Selector scope is invalid.");
  return `'${value.replaceAll("'", "''")}'`;
}

function legacyQuery(tenant, domain, cutoff) {
  return `WITH ranked_records AS (
    SELECT snapshot.tenant_id,snapshot.id AS snapshot_id,snapshot.observed_at,
      record.selector_key,record.state,record.answer_index,record.value,
      DENSE_RANK() OVER(PARTITION BY lower(record.selector_key)
        ORDER BY snapshot.observed_at DESC,snapshot.id DESC) AS history_rank
    FROM domain_dns_snapshot AS snapshot CROSS JOIN domain_dns_snapshot_record AS record
    WHERE snapshot.tenant_id=${tenant} AND snapshot.domain=${domain} AND snapshot.observed_at<=${cutoff}
      AND record.tenant_id=snapshot.tenant_id AND record.snapshot_id=snapshot.id
      AND record.record_kind='dkim' AND record.record_type='TXT' AND trim(record.selector_key)<>''
  ) SELECT tenant_id,snapshot_id,observed_at,selector_key,state,answer_index,value
    FROM ranked_records WHERE history_rank<=12
    ORDER BY lower(selector_key),observed_at,snapshot_id,answer_index`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    // Wrangler failures can echo bound tenant/domain values. Keep CI output count-only.
    console.error("Selector history preflight failed; no measurement is claimed.");
    process.exitCode = 1;
  }
}
