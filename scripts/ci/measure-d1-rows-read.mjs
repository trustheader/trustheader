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

export function operationMeasurement({ operation, name, result, population = "populated" }) {
  if (population !== "populated") {
    throw new Error(`D1 rows-read requires a populated measurement for ${operation}.`);
  }
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    !Number.isSafeInteger(result.meta?.rows_read) ||
    result.meta.rows_read <= 0
  ) {
    throw new Error(`D1 rows-read measurement failed or returned zero reads for ${operation}.`);
  }
  if (result.results.length === 0) {
    throw new Error(`D1 rows-read populated scope returned zero rows for ${operation}.`);
  }
  return {
    operation,
    population,
    queries: [{ name, meta: { rows_read: result.meta.rows_read } }],
  };
}

export function diagnosticsScopeSql({ previousFrom, to }) {
  return `SELECT tenant_id FROM ingest_receipt_event
    WHERE received_at >= ${literal(previousFrom)} AND received_at < ${literal(to)}
    GROUP BY tenant_id ORDER BY COUNT(*) DESC LIMIT 1`;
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

/**
 * Seed a deterministic, scaled multi-tenant/multi-domain synthetic corpus whose
 * noise populations exceed each per-operation budget if scanned linearly, while
 * the indexed/projected queries stay tightly bounded and return non-empty results.
 */
export async function seedScaledRowsReadCorpus(database, { previousFromDay, fromDay, toDay }) {
  const reportPeriodEnd = Math.floor(Date.parse(`${toDay}T00:00:00.000Z`) / 1_000) - 3_600;
  const reportPeriodStart = reportPeriodEnd - 86_400;

  // Tenants and monitored domains:
  // - tenant-target is busiest on every scope selector so scope queries pick it deterministically.
  // - 25 noise tenants carry 40,000 assessment_finding rows (> 35,000 budget).
  // - 100 noise domains carry 2,000 dmarc_auth_dkim rows (> 750 budget).
  // - 15,000 ingest_receipt_event rows fire migration 0085's trigger into diagnostics_daily_counters
  //   across both the previous and current 30-day windows (> 13,000 budget if scanned raw).
  // - 5,100 snapshots x 8 selectors x 2 answers = 81,600 snapshot records (> 80,000 budget if scanned raw).
  await execStatements(
    database,
    `INSERT INTO tenant (tenant_id, name, created_at)
     VALUES ('tenant-target', 'Target Synthetic Tenant', '2026-01-01T00:00:00.000Z');

     WITH RECURSIVE noise_tenants(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM noise_tenants WHERE n < 25
     )
     INSERT INTO tenant (tenant_id, name, created_at)
     SELECT printf('tenant-noise-%02d', n), printf('Noise Tenant %02d', n), '2026-01-01T00:00:00.000Z'
     FROM noise_tenants;

     INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
     VALUES
       ('tenant-target', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-scope', 1),
       ('tenant-target', 'scope-2.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-scope-2', 1),
       ('tenant-target', 'scope-3.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-scope-3', 1),
       ('tenant-target', 'scope-4.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-scope-4', 1),
       ('tenant-target', 'scope-5.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-scope-5', 1);

     WITH RECURSIVE noise_domains(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM noise_domains WHERE n < 100
     )
     INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
     SELECT 'tenant-target', printf('noise-%03d.invalid', n), '2026-01-01T00:00:00.000Z',
            'central', printf('tok-noise-%03d', n), 1
     FROM noise_domains;

     INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
     VALUES ('tenant-noise-01', 'other-tenant.invalid', '2026-01-01T00:00:00.000Z', 'central', 'tok-other', 1);`,
  );

  // 1. Selector pass rate: 15 target reports (60 DKIM auth rows) + 500 noise reports across
  // 100 noise domains (2,000 noise DKIM auth rows > 750 budget).
  await execStatements(
    database,
    `WITH RECURSIVE target_reports(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM target_reports WHERE n < 15
     )
     INSERT INTO report (
       id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
       policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
     )
     SELECT n, 'tenant-target', 'dmarc-aggregate', 'Synthetic Receiver', 'reports@receiver.example.invalid',
            printf('target-rpt-%04d', n), 'scope.invalid', ${reportPeriodStart}, ${reportPeriodEnd},
            printf('raw/target/%04d.xml', n), 'rfc9990', '${fromDay}T12:00:00.000Z', 2
     FROM target_reports;

     WITH RECURSIVE noise_reports(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM noise_reports WHERE n < 500
     )
     INSERT INTO report (
       id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
       policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
     )
     SELECT 1000 + n, 'tenant-target', 'dmarc-aggregate', 'Synthetic Receiver', 'reports@receiver.example.invalid',
            printf('noise-rpt-%04d', n), printf('noise-%03d.invalid', ((n - 1) % 100) + 1),
            ${reportPeriodStart}, ${reportPeriodEnd},
            printf('raw/noise/%04d.xml', n), 'rfc9990', '${fromDay}T12:00:00.000Z', 2
     FROM noise_reports;

     WITH row_slots(slot) AS (VALUES (0), (1))
     INSERT INTO dmarc_row (
       id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
     )
     SELECT r.id * 10 + s.slot, r.tenant_id, r.id,
            CASE WHEN s.slot = 0 THEN '192.0.2.10' ELSE '198.51.100.10' END,
            10, 'none', 'pass', 'pass', r.policy_domain
     FROM report AS r CROSS JOIN row_slots AS s;

     WITH auth_slots(slot, sel, res) AS (VALUES (0, 'sel-a', 'pass'), (1, 'sel-b', 'fail'))
     INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result)
     SELECT row.tenant_id, row.id, row.header_from, a.sel, a.res
     FROM dmarc_row AS row CROSS JOIN auth_slots AS a;`,
  );

  // 2. Diagnostics 30d totals: 15,000 ingest_receipt_event rows for tenant-target across all 60 days
  // (7,500 in previous window, 7,500 in current window) firing migration 0085's trigger into
  // diagnostics_daily_counters, plus 600 noise-tenant receipts.
  await execStatements(
    database,
    `WITH RECURSIVE seq(n) AS (
       SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 15000
     )
     INSERT INTO ingest_receipt_event (tenant_id, r2_key, reporter_domain, received_at)
     SELECT 'tenant-target', printf('raw/diag/target-%06d.eml', n), 'receiver.example.invalid',
            strftime('%Y-%m-%dT12:00:00.000Z', '${previousFromDay}', printf('+%d days', n % 60))
     FROM seq WHERE n < 15000;

     WITH RECURSIVE seq(n) AS (
       SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 600
     )
     INSERT INTO ingest_receipt_event (tenant_id, r2_key, reporter_domain, received_at)
     SELECT 'tenant-noise-01', printf('raw/diag/noise-%06d.eml', n), 'receiver.example.invalid',
            strftime('%Y-%m-%dT12:00:00.000Z', '${previousFromDay}', printf('+%d days', n % 60))
     FROM seq WHERE n < 600;`,
  );

  // 3. Scheduled-export latest findings:
  // - tenant-target: 5 domains x 20 historical runs x 20 findings = 2,000 findings (100 latest returned).
  // - 25 noise tenants: 25 x 4 domains x 20 runs x 20 findings = 40,000 findings (1,600 per noise tenant < 2,000).
  // Total assessment_finding = 42,000 rows (> 35,000 budget if scanned).
  await execStatements(
    database,
    `WITH target_domains(idx, domain) AS (
       VALUES (1, 'scope.invalid'), (2, 'scope-2.invalid'), (3, 'scope-3.invalid'),
              (4, 'scope-4.invalid'), (5, 'scope-5.invalid')
     ),
     runs(r) AS (
       SELECT 1 UNION ALL SELECT r + 1 FROM runs WHERE r < 20
     )
     INSERT INTO assessment_run (id, tenant_id, domain, started_at, finished_at, score, grade, kind, outcome)
     SELECT (d.idx - 1) * 20 + runs.r, 'tenant-target', d.domain,
            strftime('%Y-%m-%dT00:00:00.000Z', '${previousFromDay}', printf('+%d days', runs.r)),
            strftime('%Y-%m-%dT00:05:00.000Z', '${previousFromDay}', printf('+%d days', runs.r)),
            95, 'A', 'scheduled', 'complete'
     FROM target_domains AS d CROSS JOIN runs;

     WITH RECURSIVE noise_t(t) AS (SELECT 1 UNION ALL SELECT t + 1 FROM noise_t WHERE t < 25),
     noise_d(d) AS (VALUES (1), (2), (3), (4)),
     runs(r) AS (SELECT 1 UNION ALL SELECT r + 1 FROM runs WHERE r < 20)
     INSERT INTO assessment_run (id, tenant_id, domain, started_at, finished_at, score, grade, kind, outcome)
     SELECT 10000 + ((noise_t.t - 1) * 80) + ((noise_d.d - 1) * 20) + runs.r,
            printf('tenant-noise-%02d', noise_t.t),
            printf('noise-t%02d-d%d.invalid', noise_t.t, noise_d.d),
            strftime('%Y-%m-%dT00:00:00.000Z', '${previousFromDay}', printf('+%d days', runs.r)),
            strftime('%Y-%m-%dT00:05:00.000Z', '${previousFromDay}', printf('+%d days', runs.r)),
            85, 'B', 'scheduled', 'complete'
     FROM noise_t CROSS JOIN noise_d CROSS JOIN runs;

     WITH RECURSIVE checks(c) AS (SELECT 1 UNION ALL SELECT c + 1 FROM checks WHERE c < 20)
     INSERT INTO assessment_finding (tenant_id, assessment_run_id, check_id, status, severity, detail)
     SELECT run.tenant_id, run.id, printf('hygiene-check-%02d', checks.c), 'pass', 'info', 'Synthetic finding'
     FROM assessment_run AS run CROSS JOIN checks;`,
  );

  // 4. Selector snapshot history: 5,100 snapshots x 8 selectors x 2 answers = 81,600 records
  // (> 80,000 budget if scanned raw; migration 0089 keeps dkim_selector_snapshot_history bounded
  // to 12 snapshots per selector = 96 projection rows).
  await execStatements(
    database,
    `WITH RECURSIVE seq(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5100
     )
     INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
     SELECT 'tenant-target', printf('snap-%06d', n), 'scope.invalid',
            strftime('%Y-%m-%dT%H:%M:%fZ', '${previousFromDay}T00:00:00.000Z', printf('+%d minutes', n * 10)),
            'scheduled'
     FROM seq;

     WITH selectors(s) AS (
       VALUES ('sel-0'), ('sel-1'), ('sel-2'), ('sel-3'), ('sel-4'), ('sel-5'), ('sel-6'), ('sel-7')
     ),
     answers(a) AS (VALUES (0), (1))
     INSERT INTO domain_dns_snapshot_record (
       tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
       answer_index, state, value
     )
     SELECT snap.tenant_id, snap.id, 'dkim', selectors.s || '._domainkey.scope.invalid', 'TXT',
            selectors.s, answers.a, 'present', 'v=DKIM1; p=shape-only'
     FROM domain_dns_snapshot AS snap CROSS JOIN selectors CROSS JOIN answers
     WHERE snap.tenant_id = 'tenant-target' AND snap.domain = 'scope.invalid';`,
  );
}

export async function measureLocalD1RowsRead({ now = new Date() } = {}) {
  const toDay = utcDayAfter(now);
  const fromDay = shiftUtcDays(toDay, -30);
  const previousFromDay = shiftUtcDays(fromDay, -30);
  const to = midnightIso(toDay);
  const from = midnightIso(fromDay);
  const previousFrom = midnightIso(previousFromDay);

  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "d1-rows-read-budget-gate",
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
          env: { DB: { type: "d1", id: "d1-rows-read-budget-gate" } },
        },
      },
    ],
  });

  try {
    const database = await runtime.getD1Database("DB");
    await applyAllMigrations(database);
    await seedScaledRowsReadCorpus(database, { previousFromDay, fromDay, toDay });

    const execute = (sql, params = []) =>
      (params.length > 0 ? database.prepare(sql).bind(...params) : database.prepare(sql)).all();

    const snapshotScope = measuredScope(
      await execute(SNAPSHOT_SCOPE_SQL),
      "snapshot scope selection",
    );
    const selectorPassScope = measuredScope(
      await execute(SELECTOR_PASS_SCOPE_SQL),
      "selector-pass scope selection",
    );
    const diagnosticsScope = measuredScope(
      await execute(diagnosticsScopeSql({ previousFrom, to })),
      "diagnostics scope selection",
    );
    const exportScope = measuredScope(await execute(EXPORT_SCOPE_SQL), "export scope selection");

    if (
      snapshotScope === null ||
      selectorPassScope === null ||
      diagnosticsScope === null ||
      exportScope === null
    ) {
      throw new Error("Local scaled corpus failed to populate all four measurement scopes.");
    }

    const assessmentSource = source("src/features/assessments/repository.ts");
    const diagnosticsSource = source("src/features/diagnostics/repository.ts");
    const diagnosticsTotals = diagnosticsTotalsMeasurement(diagnosticsSource);
    const exportSource = source("src/features/exports/source.ts");

    const selectorPassResult = await execute(constantSql(assessmentSource, "selectorPassRateSql"), [
      requiredText(selectorPassScope.tenant_id, "selector-pass tenantId"),
      requiredText(selectorPassScope.policy_domain, "selector-pass domain"),
      0,
      Math.floor(now.valueOf() / 1_000),
    ]);

    const snapshotHistoryResult = await execute(
      constantSql(assessmentSource, "selectorSnapshotHistorySql"),
      [
        requiredText(snapshotScope.tenant_id, "snapshot tenantId"),
        requiredText(snapshotScope.domain, "snapshot domain"),
      ],
    );

    const diagnosticsResult = await execute(diagnosticsTotals.sql, [
      requiredText(diagnosticsScope.tenant_id, "diagnostics tenantId"),
      ...diagnosticsTotals.values({
        previousFrom,
        from,
        to,
        previousFromDay,
        fromDay,
        toDay,
      }),
    ]);

    const windows = new Set(diagnosticsResult.results.map((row) => row.window));
    if (
      diagnosticsResult.results.length !== 2 ||
      !windows.has("previous") ||
      !windows.has("current") ||
      diagnosticsResult.results.some((row) => Number(row.tenant_attributed_received_payloads) <= 0)
    ) {
      throw new Error(
        "D1 rows-read diagnostics totals did not return populated previous and current windows.",
      );
    }

    const exportTenantId = requiredText(exportScope.tenant_id, "export tenantId");
    const exportResult = await execute(loadFindingsSql(exportSource), [
      exportTenantId,
      to,
      exportTenantId,
      5_001,
    ]);

    const operations = [
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "populated",
        result: selectorPassResult,
      }),
      operationMeasurement({
        operation: "app.assessment.selector-snapshot-history",
        name: "assessment.selector-snapshot-history",
        population: "populated",
        result: snapshotHistoryResult,
      }),
      operationMeasurement({
        operation: "app.diagnostics.totals-30d",
        name: "diagnostics.totals",
        population: "populated",
        result: diagnosticsResult,
      }),
      operationMeasurement({
        operation: "scheduled-export.latest-findings",
        name: "exports.latest-findings",
        population: "populated",
        result: exportResult,
      }),
    ];

    return { schemaVersion: 1, operations };
  } finally {
    await runtime.dispose();
  }
}

function parseArguments(args) {
  if (args.length !== 2 || args[0] !== "--output" || !args[1] || args[1].startsWith("--")) {
    throw new Error("Usage: measure-d1-rows-read.mjs --output <path>");
  }
  return { output: args[1] };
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

function literal(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && !value.includes("?")) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw new Error("Rows-read harness received an unsupported SQL value.");
}

function requiredText(value, label) {
  if (typeof value !== "string" || value === "") throw new Error(`${label} is missing.`);
  return value;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const payload = await measureLocalD1RowsRead();
  writeFileSync(options.output, `${JSON.stringify(payload)}\n`);
  console.log(JSON.stringify(payload));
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
