import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";

import { measurePreResolutionRetentionBacklog } from "../../src/storage/pre-resolution-retention.ts";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");
const reportCount = 2_048;
const sharedKey = "raw/unknown/2026-06-01/shared.eml";
const unreferencedKey = "raw/unknown/2026-06-02/unreferenced.eml";
const unreferencedAt = "2026-06-02T00:00:00.000Z";

it("seeks committed report references by global archive key after migration", async () => {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "report-r2-key-index-proof",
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
          env: { DB: { type: "d1", id: "report-r2-key-index-proof" } },
        },
      },
    ],
  });
  try {
    const db = await runtime.getD1Database("DB");
    let createIndex;
    for (const name of readdirSync(migrationsDirectory)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      const statements = unstable_splitSqlQuery(
        readFileSync(join(migrationsDirectory, name), "utf8"),
      );
      // Pin the schema at this migration, not at whatever later migrations may add.
      if (name.endsWith("_report_r2_key_lookup.sql")) {
        expect(statements).toHaveLength(1);
        createIndex = db.prepare(statements[0]);
        break;
      }
      await db.batch(statements.map((sql) => db.prepare(sql)));
    }
    await seed(db);

    const manifest = db.prepare("SELECT id, tenant_id, r2_key FROM report ORDER BY id");
    const schema = db.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'report' ORDER BY name",
    );
    const { results: reports } = await manifest.all();
    const { results: priorSchema } = await schema.all();
    const references = reports.filter(({ r2_key }) => r2_key === sharedKey);
    expect(reports).toHaveLength(reportCount);
    expect(references).toEqual([
      { id: reportCount - 1, tenant_id: "tenant-fixture-a", r2_key: sharedKey },
      { id: reportCount, tenant_id: "tenant-fixture-b", r2_key: sharedKey },
    ]);
    const before = await probeBacklog(db);
    // With the test-only red patch, probe the same table without applying any DDL.
    const indexBuild = createIndex ? await measureIndexBuild(createIndex) : null;
    const after = await probeBacklog(db);
    process.stdout.write(
      `${JSON.stringify({
        measurement: "report-r2-key-index",
        fixture: {
          reports: reports.length,
          tenants: 2,
          archiveLifecycles: 2,
          sharedKeyReferences: references.length,
        },
        before,
        indexBuild,
        after,
      })}\n`,
    );

    expect(before.backlog).toEqual({ eligible: 1, oldestEligibleAt: unreferencedAt });
    expect(after.backlog).toEqual(before.backlog);
    expect((await manifest.all()).results).toEqual(reports);
    expect(after.plan.join("\n"), "global report archive-key equality seek").toMatch(
      /\bSEARCH report USING (?:COVERING )?INDEX report_by_r2_key \(r2_key=\?\)/u,
    );
    expect(after.rowsRead).toBeGreaterThan(0);
    expect(after.rowsRead).toBeLessThan(before.rowsRead);
    const { results: appliedSchema } = await schema.all();
    expect(appliedSchema.filter(({ name }) => name !== "report_by_r2_key")).toEqual(priorSchema);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

async function probeBacklog(db) {
  let plan;
  let rowsRead;
  const backlog = await measurePreResolutionRetentionBacklog({
    now: new Date("2026-10-01T00:00:00.000Z"),
    database: {
      async all({ sql, params }) {
        const explained = await db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...params)
          .all();
        plan = explained.results.map(({ detail }) => detail);
        const query = await db
          .prepare(sql)
          .bind(...params)
          .all();
        rowsRead = query.meta.rows_read;
        expect(Number.isSafeInteger(rowsRead)).toBe(true);
        return query.results;
      },
    },
  });
  return { backlog, rowsRead, plan };
}

async function measureIndexBuild(statement) {
  const start = performance.now();
  const { success, meta } = await statement.run();
  const wall_ms = performance.now() - start;
  expect(success).toBe(true);
  return {
    duration_ms: meta?.duration ?? "unavailable",
    rows_read: meta?.rows_read ?? "unavailable",
    rows_written: meta?.rows_written ?? "unavailable",
    wall_ms,
    index_entries_written: "unavailable (D1 has no separate index-entry counter)",
  };
}

async function seed(db) {
  await db.batch([
    db.prepare(`INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-fixture-a', 'Synthetic A', '2026-01-01T00:00:00.000Z'),
      ('tenant-fixture-b', 'Synthetic B', '2026-01-01T00:00:00.000Z')`),
    db
      .prepare(`WITH RECURSIVE sequence(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?
    )
    INSERT INTO report (id, tenant_id, report_type, reporter_email, external_report_id,
                        policy_domain, period_start, period_end, r2_key, schema_generation,
                        received_at, record_count)
    SELECT n, CASE WHEN n % 2 = 1 THEN 'tenant-fixture-a' ELSE 'tenant-fixture-b' END,
           'dmarc-aggregate', 'sender@example.invalid', 'synthetic-' || n, 'example.invalid',
           1, 2, CASE WHEN n > ? - 2 THEN ? ELSE 'synthetic/report-history/' || n END,
           'rfc7489', '2026-06-01T00:00:00.000Z', 0 FROM sequence`)
      .bind(reportCount, reportCount, sharedKey),
    db
      .prepare(`INSERT INTO pre_resolution_ingest_archive
      (r2_key, received_at, resolution_outcome, first_observed_at)
      VALUES (?, '2026-06-01T00:00:00.000Z', 'unknown', '2026-06-01T00:00:00.000Z'),
             (?, ?, 'unknown', ?)`)
      .bind(sharedKey, unreferencedKey, unreferencedAt, unreferencedAt),
  ]);
}
