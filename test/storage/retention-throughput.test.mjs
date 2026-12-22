import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";

import {
  createD1DetailRetentionDatabase,
  drainReportDetails,
  expireReportDetails,
  measureReportDetailRetentionBacklog,
} from "../../src/storage/detail-retention";
import {
  createD1PreResolutionArchiveDatabase,
  drainPreResolutionArchives,
  maintainPreResolutionArchives,
  measurePreResolutionRetentionBacklog,
} from "../../src/storage/pre-resolution-retention";

const referenceDetailPerDay = 10_000;
// The issue cites 960 per month (32/day at 30 days). Drive both expiry stages
// above that reference, with additional backlog on the first simulated day.
const referenceArchivePerDay = 32;
const retentionDays = 730;
const dayMs = 86_400_000;
const firstTick = Date.parse("2026-12-01T12:00:00.000Z");
const migrations = join(import.meta.dirname, "..", "..", "migrations");

it("bounds D1 work for one archive retention page", async () => {
  await withRetentionDatabase(async (db) => {
    const now = new Date(firstTick);
    const archive = syntheticArchive();
    await seedArchives(db, archive, "archive-page", iso(firstTick - 30 * dayMs), 32, true);
    const d1 = instrumentD1(db);
    const result = await maintainPreResolutionArchives({
      database: createD1PreResolutionArchiveDatabase(d1.binding),
      archive,
      now,
    });
    expect(result).toMatchObject({ rawDeleted: 32, lifecycleDeleted: 0 });
    expect(await census(db, archive)).toMatchObject({
      raw: 0,
      lifecycles: 32,
      markedRawDeleted: 32,
      leases: 0,
    });
    expect(archive.deleteCalls).toBe(1);
    expect(
      d1.work.calls,
      "archive retention D1 binding calls for one full page",
    ).toBeLessThanOrEqual(4);
  });
}, 30_000);

it("bounds D1 work for one detail retention page", async () => {
  await withRetentionDatabase(async (db) => {
    const now = new Date(firstTick);
    await seedDetails(db, "detail-page", iso(firstTick - retentionDays * dayMs - 1), 40);
    const d1 = instrumentD1(db);
    const result = await expireReportDetails({
      database: createD1DetailRetentionDatabase(d1.binding),
      now,
      retentionDays,
    });
    expect(result).toEqual({ dmarcRowsDeleted: 20, tlsrptPoliciesDeleted: 12, hasMore: true });
    expect(await census(db, syntheticArchive())).toMatchObject({
      detailRoots: 8,
      detailChildren: 8,
      reports: 2,
    });
    expect(
      d1.writeBatch.statements,
      "detail retention D1 delete statements for one mixed page",
    ).toBeLessThanOrEqual(6);
  });
}, 30_000);

// workerd takes seconds to replay the migrations, so one database is migrated
// once and each test starts from its own copy of those files.
const scratch = mkdtempSync(join(tmpdir(), "retention-throughput-"));
const template = join(scratch, "template");

beforeAll(async () => {
  await withD1(template, async (db) => {
    for (const migration of readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      await db.batch(
        unstable_splitSqlQuery(readFileSync(join(migrations, migration), "utf8")).map((sql) =>
          db.prepare(sql),
        ),
      );
    }
    await db
      .prepare(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-b', 'Synthetic B', ?)",
      )
      .bind(iso(firstTick))
      .run();
  });
}, 60_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function withRetentionDatabase(run) {
  const copy = mkdtempSync(join(scratch, "copy-"));
  cpSync(template, copy, { recursive: true });
  await withD1(copy, run);
}

async function withD1(persistence, run) {
  const runtime = new Miniflare({
    resourcePersistencePath: persistence,
    workers: [
      {
        config: {
          name: "retention-throughput",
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
          env: { DB: { type: "d1", id: "retention-throughput" } },
        },
      },
    ],
  });
  try {
    await run(await runtime.getD1Database("DB"));
  } finally {
    await runtime.dispose();
  }
}

it("outdrains the reference daily load within the synthetic retention work budget", async () => {
  await withRetentionDatabase(async (db) => {
    // Off-clock setup supplies cohorts ageing into each cutoff, not arriving already expired.
    const archive = syntheticArchive();
    const controlKey = archiveKey("report-protected", iso(firstTick - 91 * dayMs), 1);
    const busyKey = archiveKey("lease-protected", iso(firstTick - 91 * dayMs), 1);
    await seedDetails(db, "retained-control", iso(firstTick), 1_000, controlKey);
    for (const [label, key] of [
      ["report-protected", controlKey],
      ["lease-protected", busyKey],
    ]) {
      await seedArchives(db, archive, label, iso(firstTick - 91 * dayMs), 1, true);
      expect(archive.keys.has(key)).toBe(true);
    }
    await db
      .prepare(`INSERT INTO pre_resolution_processing_lease
      (r2_key, claim_token, claim_kind, claimed_at, expires_at)
      VALUES (?, 'fixture', 'processing', ?, ?)`)
      .bind(busyKey, firstTick - 1, firstTick + 2 * dayMs)
      .run();

    for (const day of [0, 1]) {
      const tick = firstTick + day * dayMs;
      await seedDetails(
        db,
        `expiry-${day}`,
        iso(tick - retentionDays * dayMs - 1),
        day === 0 ? 10_240 : 10_000,
      );
      await seedArchives(
        db,
        archive,
        `raw-${day}`,
        iso(tick - 30 * dayMs),
        day === 0 ? 1_024 : 40,
        true,
      );
      await seedArchives(
        db,
        archive,
        `lifecycle-${day}`,
        iso(tick - 90 * dayMs),
        day === 0 ? 1_024 : 40,
        false,
      );
    }

    const measurements = [];
    for (const day of [0, 1]) {
      const tick = firstTick + day * dayMs;
      const now = new Date(tick);
      const initial = await census(db, archive);
      const insertStart = performance.now();
      await seedDetails(db, `arrival-${day}`, iso(tick), referenceDetailPerDay);
      await seedArchives(db, archive, `arrival-${day}`, iso(tick), 40, true);
      const insertWallMs = performance.now() - insertStart;
      const before = await census(db, archive);

      const detail = instrumentD1(db);
      const detailInputs = {
        database: createD1DetailRetentionDatabase(detail.binding),
        now,
        retentionDays,
      };
      const detailStart = performance.now();
      const detailBefore = await measureReportDetailRetentionBacklog(detailInputs);
      const detailResult = await drainReportDetails(detailInputs);
      const detailAfter = await measureReportDetailRetentionBacklog(detailInputs);
      const detailWallMs = performance.now() - detailStart;
      const archiveDb = instrumentD1(db);
      const archiveInputs = {
        database: createD1PreResolutionArchiveDatabase(archiveDb.binding),
        archive,
        now,
      };
      const deleteCallsBefore = archive.deleteCalls;
      const archiveStart = performance.now();
      const archiveBefore = await measurePreResolutionRetentionBacklog(archiveInputs);
      const archiveResult = await drainPreResolutionArchives(archiveInputs);
      const archiveAfter = await measurePreResolutionRetentionBacklog(archiveInputs);
      const archiveWallMs = performance.now() - archiveStart;
      const after = await census(db, archive);

      const detailDeleted = before.detailRoots - after.detailRoots;
      const rawDeleted = before.raw - after.raw;
      const lifecycleDeleted = before.lifecycles - after.lifecycles;
      const measurement = {
        simulatedDay: day + 1,
        insertsPerSimulatedDay: {
          detailRoots: before.detailRoots - initial.detailRoots,
          raw: before.raw - initial.raw,
          lifecycles: before.lifecycles - initial.lifecycles,
          wallMs: insertWallMs,
        },
        detail: {
          eligibleBefore: detailBefore,
          eligibleAfter: detailAfter,
          deletedPerSimulatedDay: detailDeleted,
          deletedPerWallSecond: (detailDeleted * 1_000) / detailWallMs,
          wallMs: detailWallMs,
          batches: detailResult.batches,
          hasMore: detailResult.hasMore,
          ...detail.work,
          select: detail.read,
          deleteBatch: detail.writeBatch,
        },
        archive: {
          eligibleBefore: archiveBefore,
          eligibleAfter: archiveAfter,
          rawDeletedPerSimulatedDay: rawDeleted,
          lifecycleDeletedPerSimulatedDay: lifecycleDeleted,
          rawDeletedPerWallSecond: (rawDeleted * 1_000) / archiveWallMs,
          lifecycleDeletedPerWallSecond: (lifecycleDeleted * 1_000) / archiveWallMs,
          wallMs: archiveWallMs,
          batches: archiveResult.batches,
          hasMore: archiveResult.hasMore,
          deleteCalls: archive.deleteCalls - deleteCallsBefore,
          ...archiveDb.work,
        },
        populationAfter: after,
      };
      measurements.push(measurement);
      process.stdout.write(`retention-throughput ${JSON.stringify(measurement)}\n`);

      expect(measurement.insertsPerSimulatedDay).toMatchObject({
        detailRoots: 10_000,
        raw: 40,
        lifecycles: 40,
      });
      expect(detailBefore).toEqual({
        eligible: day === 0 ? 10_240 : 10_000,
        oldestEligibleAt: iso(tick - retentionDays * dayMs - 1),
      });
      expect(archiveBefore).toEqual({
        eligible: day === 0 ? 2_048 : 80,
        oldestEligibleAt: iso(tick - 90 * dayMs),
      });
      expect(detailAfter).toEqual({ eligible: 0, oldestEligibleAt: null });
      expect(archiveAfter).toEqual({ eligible: 0, oldestEligibleAt: null });
      expect(detailResult.hasMore).toBe(false);
      expect(archiveResult.hasMore).toBe(false);
      expect(detailDeleted).toBe(detailBefore.eligible);
      expect(detailResult.dmarcRowsDeleted).toBe(detailDeleted / 2);
      expect(detailResult.tlsrptPoliciesDeleted).toBe(detailDeleted / 2);
      expect(before.detailChildren - after.detailChildren).toBe(2 * detailDeleted);
      expect(after.reports).toBe(before.reports);
      expect(rawDeleted).toBe(day === 0 ? 1_024 : 40);
      expect(lifecycleDeleted).toBe(rawDeleted);
      expect(archiveResult).toMatchObject({ rawDeleted, lifecycleDeleted });
      expect(after.markedRawDeleted - before.markedRawDeleted).toBe(0);
      expect(after.leases).toBe(1);
      expect(
        await db
          .prepare(`SELECT count(*) AS n FROM pre_resolution_ingest_archive
        WHERE r2_key IN (?, ?) AND raw_deleted_at IS NULL`)
          .bind(controlKey, busyKey)
          .first(),
      ).toEqual({ n: 2 });
      expect(archive.keys.has(controlKey)).toBe(true);
      expect(archive.keys.has(busyKey)).toBe(true);
    }

    const [catchUp, steady] = measurements;
    expect(catchUp.detail.deletedPerSimulatedDay).toBeGreaterThan(referenceDetailPerDay);
    expect(steady.populationAfter).toMatchObject({
      detailRoots: catchUp.populationAfter.detailRoots,
      detailChildren: catchUp.populationAfter.detailChildren,
      raw: catchUp.populationAfter.raw,
      lifecycles: catchUp.populationAfter.lifecycles,
    });
    for (const { detail, archive: work } of measurements) {
      expect(work.rawDeletedPerSimulatedDay).toBeGreaterThan(referenceArchivePerDay);
      expect(work.lifecycleDeletedPerSimulatedDay).toBeGreaterThan(referenceArchivePerDay);
      expect(detail.wallMs).toBeLessThan(60_000);
      expect(work.wallMs).toBeLessThan(60_000);
      expect(detail.calls).toBeLessThanOrEqual(1_000);
      expect(detail.statements).toBeLessThanOrEqual(42_000);
      expect(detail.rowsRead).toBeGreaterThan(0);
      expect(detail.rowsRead).toBeLessThanOrEqual(50_000_000);
      expect(detail.rowsWritten).toBeGreaterThan(0);
      expect(detail.rowsWritten).toBeLessThanOrEqual(150_000);
      expect(work.deleteCalls).toBeGreaterThan(0);
      expect(work.deleteCalls).toBeLessThanOrEqual(64);
      expect(work.statements).toBeLessThanOrEqual(8_000);
      expect(work.rowsRead).toBeGreaterThan(0);
      expect(work.rowsRead).toBeLessThanOrEqual(20_000_000);
      expect(work.rowsWritten).toBeGreaterThan(0);
      expect(work.rowsWritten).toBeLessThanOrEqual(30_000);
      expect(work.calls, "archive retention D1 binding calls per invocation").toBeLessThanOrEqual(
        300,
      );
    }
  });
}, 180_000);

function iso(ms) {
  return new Date(ms).toISOString();
}

function archiveKey(label, at, n) {
  return `raw/unknown/${at.slice(0, 10)}/${label}-${n}.eml`;
}

function syntheticArchive() {
  return {
    keys: new Set(),
    deleteCalls: 0,
    async delete(keys) {
      this.deleteCalls += 1;
      for (const key of keys) expect(this.keys.delete(key)).toBe(true);
    },
  };
}

function instrumentD1(db) {
  const work = { calls: 0, statements: 0, rowsRead: 0, rowsWritten: 0 };
  const read = { wallMs: 0, calls: 0, statements: 0, rowsRead: 0, rowsWritten: 0 };
  const writeBatch = { wallMs: 0, calls: 0, statements: 0, rowsRead: 0, rowsWritten: 0 };
  function record(results, stage, elapsed) {
    work.calls += 1;
    if (stage) {
      stage.wallMs += elapsed;
      stage.calls += 1;
    }
    for (const { meta, success } of results) {
      if (
        !success ||
        !Number.isSafeInteger(meta.rows_read) ||
        !Number.isSafeInteger(meta.rows_written)
      ) {
        throw new Error("missing workerd D1 work counters");
      }
      work.statements += 1;
      work.rowsRead += meta.rows_read;
      work.rowsWritten += meta.rows_written;
      if (stage) {
        stage.statements += 1;
        stage.rowsRead += meta.rows_read;
        stage.rowsWritten += meta.rows_written;
      }
    }
  }
  return {
    work,
    read,
    writeBatch,
    binding: {
      prepare(sql) {
        return {
          bind(...params) {
            const statement = db.prepare(sql).bind(...params);
            return {
              statement,
              async all() {
                const start = performance.now();
                const result = await statement.all();
                record([result], read, performance.now() - start);
                return result;
              },
              async run() {
                const result = await statement.run();
                record([result]);
                return result;
              },
            };
          },
        };
      },
      async batch(statements) {
        const start = performance.now();
        const results = await db.batch(statements.map(({ statement }) => statement));
        record(results, writeBatch, performance.now() - start);
        return results;
      },
    },
  };
}

async function census(db, archive) {
  const counts = await db
    .prepare(`SELECT
    ((SELECT count(*) FROM dmarc_row) + (SELECT count(*) FROM tlsrpt_policy)) AS detailRoots,
    ((SELECT count(*) FROM dmarc_auth_dkim) + (SELECT count(*) FROM dmarc_auth_spf) +
     (SELECT count(*) FROM dmarc_override) + (SELECT count(*) FROM tlsrpt_failure)) AS detailChildren,
    (SELECT count(*) FROM report) AS reports,
    (SELECT count(*) FROM pre_resolution_ingest_archive) AS lifecycles,
    (SELECT count(*) FROM pre_resolution_ingest_archive WHERE raw_deleted_at IS NOT NULL) AS markedRawDeleted,
    (SELECT count(*) FROM pre_resolution_processing_lease) AS leases`)
    .first();
  return { ...counts, raw: archive.keys.size };
}

async function seedArchives(db, archive, label, at, count, hasRaw) {
  const prefix = archiveKey(label, at, "");
  await db
    .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
    INSERT INTO pre_resolution_ingest_archive (r2_key, received_at, resolution_outcome, first_observed_at, raw_deleted_at)
    SELECT replace(?, '.eml', n || '.eml'), ?, 'unknown', ?, ? FROM seq`)
    .bind(count, prefix, at, at, hasRaw ? null : iso(Date.parse(at) + 30 * dayMs))
    .run();
  if (hasRaw) for (let n = 1; n <= count; n += 1) archive.keys.add(archiveKey(label, at, n));
}

async function seedDetails(db, label, at, roots, reportKey = null) {
  // 20 roots per report; alternate report types and tenants independently.
  const statements = [
    [
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
      INSERT INTO report (tenant_id, report_type, reporter_email, external_report_id, policy_domain,
                          period_start, period_end, r2_key, schema_generation, received_at, record_count)
      SELECT CASE WHEN n % 4 IN (1, 2) THEN 'default' ELSE 'tenant-b' END,
             CASE WHEN n % 2 = 1 THEN 'dmarc-aggregate' ELSE 'tlsrpt' END,
             'sender@example.invalid', ? || n, 'fixture.invalid', 1, 2,
             CASE WHEN n = 1 AND ? IS NOT NULL THEN ? ELSE 'synthetic/' || ? || n END,
             CASE WHEN n % 2 = 1 THEN 'rfc7489' ELSE 'rfc8460' END, ?, 20 FROM seq`,
      [roots / 20, `${label}/`, reportKey, reportKey, `${label}/`, at],
    ],
    [
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 20)
      INSERT INTO dmarc_row (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
      SELECT tenant_id, id, '192.0.2.1', 1, 'none', 'pass', 'pass', 'fixture.invalid'
      FROM report CROSS JOIN seq WHERE report_type = 'dmarc-aggregate' AND external_report_id GLOB ?`,
      [`${label}/*`],
    ],
    [
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 20)
      INSERT INTO tlsrpt_policy (tenant_id, report_id, policy_type, policy_domain, success_count, failure_count)
      SELECT tenant_id, id, 'sts', 'fixture.invalid', 1, 0
      FROM report CROSS JOIN seq WHERE report_type = 'tlsrpt' AND external_report_id GLOB ?`,
      [`${label}/*`],
    ],
    ...[
      ["dmarc_auth_dkim", "dmarc_row_id, domain, result", "'fixture.invalid', 'pass'", "dmarc_row"],
      [
        "dmarc_auth_spf",
        "dmarc_row_id, domain, scope, result",
        "'fixture.invalid', 'mfrom', 'pass'",
        "dmarc_row",
      ],
      ["dmarc_override", "dmarc_row_id, reason_type", "'other'", "dmarc_row"],
      [
        "tlsrpt_failure",
        "tlsrpt_policy_id, result_type, failed_session_count",
        "'other', 1",
        "tlsrpt_policy",
      ],
    ].map(([table, columns, values, parent]) => [
      `INSERT INTO ${table} (tenant_id, ${columns}) SELECT d.tenant_id, d.id, ${values}
       FROM ${parent} AS d INNER JOIN report AS r ON r.tenant_id = d.tenant_id AND r.id = d.report_id
       WHERE r.external_report_id GLOB ?`,
      [`${label}/*`],
    ]),
  ];
  await db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
}
