#!/usr/bin/env node
/* global console */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";

const root = path.resolve(import.meta.dirname, "../..");
const migrationsDirectory = path.join(root, "migrations");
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

function migrationPrefixNumber(name) {
  return Number.parseInt(name.split("_")[0] ?? "0", 10);
}

async function applyAllMigrations(database) {
  const migrations = readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort((left, right) => {
      const diff = migrationPrefixNumber(left) - migrationPrefixNumber(right);
      return diff !== 0 ? diff : left.localeCompare(right);
    });
  for (const name of migrations) {
    const sql = readFileSync(path.join(migrationsDirectory, name), "utf8");
    const statements = unstable_splitSqlQuery(sql);
    if (statements.length > 0) {
      await database.batch(statements.map((query) => database.prepare(query)));
    }
  }
}

async function execStatements(database, sql) {
  const statements = unstable_splitSqlQuery(sql);
  if (statements.length > 0) {
    await database.batch(statements.map((query) => database.prepare(query)));
  }
}

async function seedSnapshotRange(database, { start, count, baseIso }) {
  await execStatements(
    database,
    `WITH RECURSIVE seq(n) AS (
       SELECT ${start} UNION ALL SELECT n + 1 FROM seq WHERE n < ${start + count - 1}
     )
     INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
     SELECT 'tenant-headroom', printf('snap-%06d', n), 'scope.invalid',
            strftime('%Y-%m-%dT%H:%M:%fZ', '${baseIso}', printf('+%d minutes', n * 10)),
            'scheduled'
     FROM seq;

     WITH RECURSIVE seq(n) AS (
       SELECT ${start} UNION ALL SELECT n + 1 FROM seq WHERE n < ${start + count - 1}
     ),
     selectors(s) AS (
       VALUES ('sel-0'), ('sel-1'), ('sel-2'), ('sel-3'), ('sel-4'), ('sel-5'), ('sel-6'), ('sel-7')
     ),
     answers(a) AS (VALUES (0), (1))
     INSERT INTO domain_dns_snapshot_record (
       tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
       answer_index, state, value
     )
     SELECT 'tenant-headroom', printf('snap-%06d', seq.n), 'dkim',
            selectors.s || '._domainkey.scope.invalid', 'TXT',
            selectors.s, answers.a, 'present', 'v=DKIM1; p=shape-only'
     FROM seq CROSS JOIN selectors CROSS JOIN answers;`,
  );
}

/**
 * Prove selector-history headroom on an ephemeral local Miniflare D1 with real
 * workerd SQLite cursor counters:
 * 1. The sidecar projection and drift view exist and report zero drift.
 * 2. Legacy full-history scan scales linearly past the 80,000-row ceiling
 *    (non-vacuous corpus proof).
 * 3. Current selectorSnapshotHistorySql stays strictly constant as snapshot
 *    history grows from 100 to 5,100 snapshots (well within the 80,000 budget).
 */
export async function measureLocalSelectorHeadroom({
  initialSnapshots = 100,
  totalSnapshots = 5_100,
  now = new Date().toISOString(),
} = {}) {
  if (initialSnapshots < 20 || totalSnapshots <= initialSnapshots) {
    throw new Error("Selector headroom requires strictly increasing snapshot cohorts.");
  }
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "selector-history-headroom-gate",
          compatibilityDate: "2026-09-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('unused'); } };",
              },
            },
          },
          env: { DB: { type: "d1", id: "selector-history-headroom-gate" } },
        },
      },
    ],
  });

  try {
    const database = await runtime.getD1Database("DB");
    await applyAllMigrations(database);
    const execute = async (sql, label = "Selector preflight query") =>
      measuredQuery(await database.prepare(sql).all(), label);

    const schema = inspectSelectorSchema(
      (
        await execute(
          "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
          "selector schema inspection",
        )
      ).results,
    );
    if (
      schema.applicationTableCount === 0 ||
      !schema.projectionPresent ||
      !schema.driftDetectorPresent
    ) {
      throw new Error(
        "Selector headroom schema is incomplete: projection and drift view are required.",
      );
    }

    await execStatements(
      database,
      `INSERT INTO tenant (tenant_id, name, created_at)
       VALUES
         ('tenant-headroom', 'Headroom Tenant', '2026-01-01T00:00:00.000Z'),
         ('tenant-noise', 'Noise Tenant', '2026-01-01T00:00:00.000Z');
       INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES
         ('tenant-headroom', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-headroom', 1),
         ('tenant-noise', 'noise.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-noise', 1);`,
    );

    const baseIso = "2026-08-01T00:00:00.000Z";
    const source = readFileSync(path.join(root, "src/features/assessments/repository.ts"), "utf8");
    const currentSql = source.match(/const selectorSnapshotHistorySql = `([\s\S]*?)`;/u)?.[1];
    if (!currentSql) throw new Error("Current selector query is unavailable.");

    await seedSnapshotRange(database, { start: 1, count: initialSnapshots, baseIso });
    const boundCurrentSql = bindSelectorHistoryScope(
      currentSql,
      "tenant-headroom",
      "scope.invalid",
    );
    const initialCurrent = await execute(boundCurrentSql, "initial selector snapshot history");
    if (initialCurrent.results.length === 0 || initialCurrent.meta.rows_read <= 0) {
      throw new Error("Initial selector snapshot history measurement was empty.");
    }

    await seedSnapshotRange(database, {
      start: initialSnapshots + 1,
      count: totalSnapshots - initialSnapshots,
      baseIso,
    });

    const tenant = literal("tenant-headroom");
    const domain = literal("scope.invalid");
    const drift = requireSelectorHistoryConsistency(
      (
        await execute(
          `SELECT drift_kind, count(*) AS n FROM dkim_selector_snapshot_history_drift
           WHERE tenant_id=${tenant} AND domain=${domain} GROUP BY drift_kind`,
          "selector drift check",
        )
      ).results,
    );

    const history = (
      await execute(
        `SELECT observed_at, count(*) AS n FROM domain_dns_snapshot
         WHERE tenant_id=${tenant} AND domain=${domain}
         GROUP BY observed_at ORDER BY observed_at`,
        "selector history timeline",
      )
    ).results;
    const snapshots = history.reduce((count, row) => count + row.n, 0);
    const cohorts = [];
    for (const fraction of [1 / 3, 2 / 3, 1]) {
      const row = history[Math.max(0, Math.ceil(history.length * fraction) - 1)];
      if (!row) continue;
      const cutoff = row.observed_at;
      const cohortSnapshots = history
        .filter((item) => item.observed_at <= cutoff)
        .reduce((sum, item) => sum + item.n, 0);
      const cohortResult = await execute(
        legacyQuery(tenant, domain, literal(cutoff)),
        "legacy selector cohort",
      );
      cohorts.push({ snapshots: cohortSnapshots, rowsRead: cohortResult.meta.rows_read });
    }

    const legacyRows = cohorts.at(-1)?.rowsRead;
    const slope = selectorGrowthSlope(cohorts);
    if (!Number.isSafeInteger(legacyRows) || slope <= 0 || legacyRows <= budget) {
      throw new Error(
        `Legacy selector corpus is non-discriminating (legacyRows=${String(legacyRows)}, slope=${String(slope)}).`,
      );
    }

    const finalCurrent = await execute(boundCurrentSql, "final selector snapshot history");
    if (finalCurrent.results.length === 0 || finalCurrent.meta.rows_read <= 0) {
      throw new Error("Final selector snapshot history measurement was empty.");
    }
    if (finalCurrent.meta.rows_read !== initialCurrent.meta.rows_read) {
      throw new Error(
        `Current selector history read count grew with history depth (${initialCurrent.meta.rows_read} -> ${finalCurrent.meta.rows_read}).`,
      );
    }

    const currentMeasurement = selectorCurrentMeasurement(finalCurrent.meta.rows_read, true);
    if (currentMeasurement.state !== "within-headroom") {
      throw new Error(
        `Current selector history exceeded headroom ceiling (${finalCurrent.meta.rows_read}/${budget}).`,
      );
    }

    const legacyProjection = projectSelectorHeadroom({
      rowsRead: legacyRows,
      snapshots,
      rowsPerSnapshot: slope,
      snapshotsPerDay: 24,
      now,
    });

    return {
      schemaVersion: 1,
      measuredAt: now,
      cohorts,
      currentByDepth: [
        { snapshots: initialSnapshots, rowsRead: initialCurrent.meta.rows_read },
        { snapshots: totalSnapshots, rowsRead: finalCurrent.meta.rows_read },
      ],
      legacyProjection,
      current: currentMeasurement,
      drift,
    };
  } finally {
    await runtime.dispose();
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

function parseArguments(args) {
  if (args.length !== 2 || args[0] !== "--output" || !args[1] || args[1].startsWith("--")) {
    throw new Error("Usage: selector-history-headroom.mjs --output <file>");
  }
  return { output: args[1] };
}

async function main() {
  const { output } = parseArguments(process.argv.slice(2));
  const result = await measureLocalSelectorHeadroom();
  writeFileSync(output, `${JSON.stringify(result)}\n`);
  console.log(JSON.stringify(result));
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
