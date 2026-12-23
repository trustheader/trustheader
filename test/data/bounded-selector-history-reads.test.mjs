import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";

import { createD1DomainSnapshotStore } from "../../src/data/domain-snapshots";
import { migratedStatements } from "../support/migrated-database";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");
const selectors = Array.from({ length: 8 }, (_, index) => `selector-${String(index)}`);
const rowsReadBudget = 2_000;

// These are workerd SQLite cursor counters returned by local D1, including
// trigger work, not EXPLAIN estimates, changed-row counts or returned-row counts.
describe("selector history snapshot persist rows read", () => {
  it("pins real persist reads with 100, 1,000 and 10,000 authoritative snapshots", async () => {
    const measurements = [];
    for (const historyLength of [100, 1_000, 10_000]) {
      const measurement = await measurePersist(historyLength);
      measurements.push(measurement.rowsRead);
      process.stdout.write(`${JSON.stringify({ historyLength, ...measurement })}\n`);
      expect(measurement.rowsRead).toBeGreaterThan(0);
      expect(measurement.rowsRead).toBeLessThanOrEqual(rowsReadBudget);
    }
    expect(new Set(measurements).size).toBe(1);
  }, 120_000);

  it("detects the full-history reads of the 0081 insert trigger on the same persist", async () => {
    const measurement = await measurePersist(10_000, true);
    process.stdout.write(
      `${JSON.stringify({ baseline: "0081", historyLength: 10_000, ...measurement })}\n`,
    );
    expect(measurement.rowsRead).toBeGreaterThan(rowsReadBudget * 100);
  }, 120_000);
});

async function measurePersist(historyLength, baseline = false) {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "selector-history-read-proof",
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
          env: { DB: { type: "d1", id: "selector-history-read-proof" } },
        },
      },
    ],
  });
  try {
    const database = await runtime.getD1Database("DB");
    const base = "0080_inbound_receiving_channel_v2.sql";
    await database.batch(migratedStatements(base).map((sql) => database.prepare(sql)));
    const migrations = readdirSync(migrationsDirectory)
      .filter((name) => name.endsWith(".sql") && name > base)
      .sort();
    for (const name of migrations) {
      if (name.startsWith("0081_")) {
        // Bulk seed authoritative rows without quadratic historical trigger work.
        // 0081 then performs its real backfill before any measured persistence.
        await database.prepare("DROP TRIGGER dkim_selector_snapshot_history_insert").run();
        await seedHistory(database, historyLength);
        await database
          .prepare(insertTrigger("0079_selector_snapshot_history_projection.sql"))
          .run();
      }
      await executeSql(database, readFileSync(join(migrationsDirectory, name), "utf8"));
    }
    if (baseline) {
      await database.prepare("DROP TRIGGER dkim_selector_snapshot_history_insert").run();
      await database.prepare(insertTrigger("0081_selector_history_maintenance.sql")).run();
    }

    const snapshot = {
      tenantId: "tenant-a",
      domain: "scope.invalid",
      id: "measured-snapshot",
      observedAt: "2026-10-01T00:00:00.000Z",
      trigger: "scheduled",
      records: selectors.flatMap((selectorKey) =>
        [0, 1].map((answerIndex) => ({
          recordKind: "dkim",
          lookupName: `${selectorKey}._domainkey.scope.invalid`,
          recordType: "TXT",
          selectorKey,
          answerIndex,
          state: "present",
          value: "shape-only",
          preference: null,
          errorCode: null,
        })),
      ),
    };
    let persistResults;
    const store = createD1DomainSnapshotStore({
      prepare: database.prepare.bind(database),
      async batch(statements) {
        persistResults = await database.batch(statements);
        return persistResults;
      },
    });
    await store.persist(snapshot);
    expect(persistResults).toHaveLength(17);
    expect(persistResults.every((result) => result.success)).toBe(true);
    const readsByStatement = persistResults.map((result) => result.meta.rows_read);
    expect(readsByStatement.every(Number.isSafeInteger)).toBe(true);
    expect(await store.latest("tenant-a", "scope.invalid")).toEqual(snapshot);
    const drift = await database
      .prepare("SELECT * FROM dkim_selector_snapshot_history_drift LIMIT 1")
      .all();
    expect(drift.results).toEqual([]);
    const count = await database
      .prepare("SELECT count(*) AS count FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a'")
      .first();
    expect(count.count).toBe(historyLength + 1);
    return {
      rowsRead: readsByStatement.reduce((sum, count) => sum + count, 0),
      readsByStatement,
    };
  } finally {
    await runtime.dispose();
  }
}

function insertTrigger(migrationName) {
  const sql = readFileSync(join(migrationsDirectory, migrationName), "utf8");
  const trigger = unstable_splitSqlQuery(sql).find((query) =>
    query.trim().startsWith("CREATE TRIGGER dkim_selector_snapshot_history_insert\n"),
  );
  expect(trigger).toBeDefined();
  return trigger;
}

async function executeSql(database, sql) {
  await database.batch(unstable_splitSqlQuery(sql).map((query) => database.prepare(query)));
}

async function seedHistory(database, historyLength) {
  await executeSql(
    database,
    `INSERT INTO tenant (tenant_id, name, created_at)
       VALUES ('tenant-a', 'Shape tenant', '2026-01-01T00:00:00.000Z');
     INSERT INTO monitored_domain
       (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES ('tenant-a', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'shape-token', 1);
     WITH RECURSIVE sequence(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ${String(historyLength)}
     )
     INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
     SELECT 'tenant-a', printf('history-%08d', n), 'scope.invalid',
            '2026-09-01T00:00:00.000Z', 'scheduled' FROM sequence;
     WITH selectors(selector_key) AS (
       VALUES ${selectors.map((selector) => `('${selector}')`).join(", ")}
     ), answers(answer_index) AS (VALUES (0), (1))
     INSERT INTO domain_dns_snapshot_record
       (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
        answer_index, state, value, preference, error_code)
     SELECT snapshot.tenant_id, snapshot.id, 'dkim',
            selectors.selector_key || '._domainkey.scope.invalid', 'TXT', selectors.selector_key,
            answers.answer_index, 'present', 'shape-only', NULL, NULL
     FROM domain_dns_snapshot AS snapshot CROSS JOIN selectors CROSS JOIN answers
     WHERE snapshot.tenant_id = 'tenant-a';`,
  );
}
