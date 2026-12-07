import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1DomainCleanupStore } from "../../src/data/domain-cleanup";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

// Issue #656: removing a long-monitored domain timed out because deleting each snapshot
// re-ranked selector history across the whole tenant. The shape below is a scaled-down copy of
// a long-monitored production domain: many DKIM TXT selectors per snapshot, one selector seen
// only once, one seen every third snapshot, other record kinds and DKIM key observations, and a
// neighbouring domain in the same tenant with the same history.
const tenantId = "domain-purge-cost";
const createdAt = "2026-12-01T00:00:00.000Z";
const commonSelectors = 40;
const otherRecords = 40;
const observations = 30;
// Records (common, rare and sporadic DKIM selectors plus other kinds), DKIM observations and at
// most one selector history row per DKIM selector.
const rowsOwnedPerSnapshot =
  commonSelectors + 2 + otherRecords + observations + (commonSelectors + 2);

interface StatementCost {
  readonly sql: string;
  readonly rowsRead: number;
}

beforeAll(async () => {
  await applyD1Migrations(requiredDatabase(), env.TEST_MIGRATIONS);
  await ensureTenant(requiredDatabase(), tenantId, "Domain purge cost");
});

describe("domain removal cost with long snapshot history", () => {
  it("reads a bounded number of rows per snapshot however long the history is", async () => {
    const short = await removeAndMeasure("short", 12);
    const long = await removeAndMeasure("long", 36);

    // Rows read per deleted snapshot must not grow with history length: three times the
    // history may cost at most half as much again per snapshot (slack, not growth).
    expect(long.rowsReadPerSnapshot).toBeLessThanOrEqual(short.rowsReadPerSnapshot * 1.5);
    // No purge statement reads more than ten snapshots' own rows. Before #656 was fixed one
    // statement here read over a million rows, and in production hit D1's CPU limit.
    expect(long.maxPurgeStatementRowsRead).toBeLessThanOrEqual(10 * rowsOwnedPerSnapshot);
    // The whole removal, including the final atomic delete, stays far below D1's limits.
    expect(long.maxStatementRowsRead).toBeLessThanOrEqual(25_000);
  });

  it("does not scan other domains' DKIM key observations when deleting a monitored domain", async () => {
    const database = requiredDatabase();
    const cascadeTenant = "domain-purge-observation-cost";
    await ensureTenant(database, cascadeTenant, "Domain purge observation cost");

    const measureDomainDelete = async (label: string, neighbourSnapshots: number) => {
      const target = `${label}-target.example.invalid`;
      const neighbour = `${label}-neighbour.example.invalid`;
      await seedDomain(database, target, 1, cascadeTenant);
      await seedDomain(database, neighbour, neighbourSnapshots, cascadeTenant);
      const measured = measuringDatabase(database);

      const removed = await createD1DomainCleanupStore(measured.database).removeAndEnqueue(
        cascadeTenant,
        target,
        {
          recordName: `${target}._report._dmarc.reports.example.invalid`,
          recordValue: "v=DMARC1;",
          policyDomain: target,
          reportingDomain: "reports.example.invalid",
          now: createdAt,
        },
      );

      expect(removed).toBe(true);
      await expect(
        countRows(database, "dkim_key_observation", target, cascadeTenant),
      ).resolves.toBe(0);
      await expect(
        countRows(database, "dkim_key_observation", neighbour, cascadeTenant),
      ).resolves.toBe(neighbourSnapshots * observations);

      const domainDelete = measured.costs.find((cost) =>
        /^\s*DELETE\s+FROM\s+monitored_domain\b/i.test(cost.sql),
      );
      expect(domainDelete).toBeDefined();
      expect(domainDelete?.rowsRead ?? 0).toBeGreaterThan(0);
      return domainDelete?.rowsRead ?? -1;
    };

    const smallNeighbour = await measureDomainDelete("small", 12);
    const largeNeighbour = await measureDomainDelete("large", 36);

    // Deleting a domain after its own snapshots are purged must not scale with other domains'
    // DKIM key observations (12 vs 12 + 36 neighbour snapshots = 360 vs 1,440 observation rows).
    expect(smallNeighbour).toBeLessThanOrEqual(100);
    expect(largeNeighbour).toBeLessThanOrEqual(100);
    expect(largeNeighbour).toBeLessThanOrEqual(Math.max(smallNeighbour * 1.5, 25));
  });

  it("does not scan other domains' snapshot records in selector-history update triggers", async () => {
    const database = requiredDatabase();
    const updateTenant = "domain-purge-update-cost";
    await ensureTenant(database, updateTenant, "Domain purge update cost");
    const target = "update-target.example.invalid";
    await seedDomain(database, target, 2, updateTenant);

    const measureUpdates = async (
      nextSelector: string,
      previousSelector: string,
      nextObservedAt: string,
    ) => {
      const measured = measuringDatabase(database);
      const recordResult = await measured.database
        .prepare(
          `UPDATE domain_dns_snapshot_record
           SET selector_key = ?3, lookup_name = ?3 || '._domainkey'
           WHERE tenant_id = ?1 AND snapshot_id = ?2 AND record_kind = 'dkim'
             AND record_type = 'TXT' AND selector_key = ?4 AND answer_index = 0`,
        )
        .bind(updateTenant, `${target}-0000`, nextSelector, previousSelector)
        .run();
      const snapshotResult = await measured.database
        .prepare(
          `UPDATE domain_dns_snapshot
           SET observed_at = ?3
           WHERE tenant_id = ?1 AND id = ?2`,
        )
        .bind(updateTenant, `${target}-0001`, nextObservedAt)
        .run();
      // D1 counts trigger DML inside meta.changes, so assert >= 1 and confirm the updated rows.
      expect(recordResult.meta.changes).toBeGreaterThanOrEqual(1);
      expect(snapshotResult.meta.changes).toBeGreaterThanOrEqual(1);
      await expect(
        database
          .prepare(
            `SELECT selector_key FROM domain_dns_snapshot_record
             WHERE tenant_id = ?1 AND snapshot_id = ?2 AND record_kind = 'dkim'
               AND record_type = 'TXT' AND selector_key = ?3 AND answer_index = 0`,
          )
          .bind(updateTenant, `${target}-0000`, nextSelector)
          .first(),
      ).resolves.toEqual({ selector_key: nextSelector });
      await expect(
        database
          .prepare(
            `SELECT observed_at FROM domain_dns_snapshot
             WHERE tenant_id = ?1 AND id = ?2`,
          )
          .bind(updateTenant, `${target}-0001`)
          .first(),
      ).resolves.toEqual({ observed_at: nextObservedAt });
      await expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM dkim_selector_snapshot_history_drift")
          .first(),
      ).resolves.toEqual({ count: 0 });
      const recordUpdateRowsRead = measured.costs[0]?.rowsRead ?? -1;
      const snapshotUpdateRowsRead = measured.costs[1]?.rowsRead ?? -1;
      expect(recordUpdateRowsRead).toBeGreaterThan(0);
      expect(snapshotUpdateRowsRead).toBeGreaterThan(0);
      return { recordUpdateRowsRead, snapshotUpdateRowsRead };
    };

    await seedDomain(database, "update-neighbour-small.example.invalid", 12, updateTenant);
    const smallNeighbour = await measureUpdates(
      "rotated-1",
      "common-0",
      "2026-12-10T00:00:00.000Z",
    );

    await seedDomain(database, "update-neighbour-large.example.invalid", 48, updateTenant);
    const largeNeighbour = await measureUpdates(
      "rotated-2",
      "rotated-1",
      "2026-12-11T00:00:00.000Z",
    );

    // Target owns 2 snapshots; neighbour history grows from 12 to 60 snapshots (~500 -> ~2,500
    // DKIM TXT records). Both update triggers must read only target's snapshots and records.
    expect(largeNeighbour.recordUpdateRowsRead).toBeLessThanOrEqual(
      smallNeighbour.recordUpdateRowsRead * 1.5,
    );
    expect(largeNeighbour.recordUpdateRowsRead).toBeLessThanOrEqual(600);
    expect(largeNeighbour.snapshotUpdateRowsRead).toBeLessThanOrEqual(
      smallNeighbour.snapshotUpdateRowsRead * 1.5,
    );
    expect(largeNeighbour.snapshotUpdateRowsRead).toBeLessThanOrEqual(1200);
  });
});

async function removeAndMeasure(label: string, snapshotCount: number) {
  const database = requiredDatabase();
  const domain = `${label}-history.example.invalid`;
  const neighbour = `${label}-neighbour.example.invalid`;
  await seedDomain(database, domain, snapshotCount);
  await seedDomain(database, neighbour, snapshotCount);
  const measured = measuringDatabase(database);

  const removed = await createD1DomainCleanupStore(measured.database).removeAndEnqueue(
    tenantId,
    domain,
    {
      recordName: `${domain}._report._dmarc.reports.example.invalid`,
      recordValue: "v=DMARC1;",
      policyDomain: domain,
      reportingDomain: "reports.example.invalid",
      now: createdAt,
    },
  );

  expect(removed).toBe(true);
  for (const table of [
    "monitored_domain",
    "domain_dns_snapshot",
    "dkim_key_observation",
    "dkim_selector_snapshot_history",
  ]) {
    await expect(countRows(database, table, domain)).resolves.toBe(0);
  }
  // The neighbour keeps its full history and a projection equal to the authoritative store.
  await expect(countRows(database, "domain_dns_snapshot", neighbour)).resolves.toBe(snapshotCount);
  await expect(
    database.prepare("SELECT COUNT(*) AS count FROM dkim_selector_snapshot_history_drift").first(),
  ).resolves.toEqual({ count: 0 });

  const purges = measured.costs.filter((cost) =>
    /^\s*DELETE\s+FROM\s+domain_dns_snapshot\b/i.test(cost.sql),
  );
  expect(purges.length).toBeGreaterThan(0);
  const purgeRowsRead = purges.reduce((total, cost) => total + cost.rowsRead, 0);
  return {
    rowsReadPerSnapshot: purgeRowsRead / snapshotCount,
    maxPurgeStatementRowsRead: Math.max(...purges.map((cost) => cost.rowsRead)),
    maxStatementRowsRead: Math.max(...measured.costs.map((cost) => cost.rowsRead)),
  };
}

async function ensureTenant(database: D1Database, scopedTenantId: string, name: string) {
  await database
    .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(scopedTenantId, name, createdAt)
    .run();
}

async function seedDomain(
  database: D1Database,
  domain: string,
  snapshotCount: number,
  scopedTenantId = tenantId,
) {
  await database
    .prepare(
      `INSERT INTO monitored_domain
        (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES (?, ?, ?, 'central', ?, 1)`,
    )
    .bind(scopedTenantId, domain, createdAt, `${scopedTenantId}-${domain}`)
    .run();
  await database.batch([
    database
      .prepare(
        `WITH RECURSIVE ordinal(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM ordinal WHERE n < ?3 - 1)
         INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
         SELECT ?1, ?2 || '-' || printf('%04d', n), ?2,
                strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || n || ' hours'), 'scheduled'
         FROM ordinal`,
      )
      .bind(scopedTenantId, domain, snapshotCount),
    // Common selectors, a selector unique to each snapshot and one seen every third snapshot.
    database
      .prepare(
        `WITH RECURSIVE ordinal(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM ordinal WHERE n < ?3 - 1),
           selector(key, every) AS (
             SELECT 'common-' || n, 1 FROM ordinal WHERE n < ?4
             UNION ALL SELECT 'rare', 0
             UNION ALL SELECT 'sporadic', 3
           )
         INSERT INTO domain_dns_snapshot_record
           (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
            answer_index, state, value)
         SELECT snapshot.tenant_id, snapshot.id, 'dkim',
                (CASE selector.every WHEN 0 THEN 'rare-' || snapshot.id ELSE selector.key END)
                  || '._domainkey', 'TXT',
                CASE selector.every WHEN 0 THEN 'rare-' || snapshot.id ELSE selector.key END,
                0, 'present', 'v=DKIM1; p=shape-only'
         FROM domain_dns_snapshot AS snapshot
         CROSS JOIN selector
         WHERE snapshot.tenant_id = ?1 AND snapshot.domain = ?2
           AND (selector.every IN (0, 1)
                OR CAST(substr(snapshot.id, -4) AS INTEGER) % selector.every = 0)
         ORDER BY snapshot.observed_at, snapshot.id`,
      )
      .bind(
        scopedTenantId,
        domain,
        Math.max(commonSelectors, otherRecords, observations),
        commonSelectors,
      ),
    database
      .prepare(
        `WITH RECURSIVE ordinal(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM ordinal WHERE n < ?3 - 1)
         INSERT INTO domain_dns_snapshot_record
           (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
            answer_index, state, value)
         SELECT snapshot.tenant_id, snapshot.id, 'mx', '@', 'MX', '', ordinal.n, 'present',
                'mx-' || ordinal.n
         FROM domain_dns_snapshot AS snapshot
         CROSS JOIN ordinal
         WHERE snapshot.tenant_id = ?1 AND snapshot.domain = ?2`,
      )
      .bind(scopedTenantId, domain, otherRecords),
    database
      .prepare(
        `WITH RECURSIVE ordinal(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM ordinal WHERE n < ?3 - 1)
         INSERT INTO dkim_key_observation
           (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state,
            answer_count, key_fingerprint, cname_target)
         SELECT snapshot.tenant_id, snapshot.id, snapshot.domain, 'common-' || ordinal.n,
                'common-' || ordinal.n || '._domainkey', snapshot.observed_at, 'present', 1,
                'fp', NULL
         FROM domain_dns_snapshot AS snapshot
         CROSS JOIN ordinal
         WHERE snapshot.tenant_id = ?1 AND snapshot.domain = ?2`,
      )
      .bind(scopedTenantId, domain, observations),
  ]);
}

function measuringDatabase(database: D1Database) {
  const costs: StatementCost[] = [];
  const sources = new WeakMap<object, { statement: D1PreparedStatement; sql: string }>();
  const record = (sql: string, result: unknown) => {
    const meta = (result as { meta?: { rows_read?: number } } | null)?.meta;
    costs.push({ sql, rowsRead: meta?.rows_read ?? 0 });
  };
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      run: async () => {
        const result = await statement.run();
        record(sql, result);
        return result;
      },
      all: async () => {
        const result = await statement.all();
        record(sql, result);
        return result;
      },
      first: (column?: string) =>
        column === undefined ? statement.first() : statement.first(column),
      raw: () => statement.raw(),
    } as unknown as D1PreparedStatement;
    sources.set(wrapped, { statement, sql });
    return wrapped;
  };
  const wrappedDatabase = {
    prepare: (sql: string) => wrap(database.prepare(sql), sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const unwrapped = statements.map((statement) => {
        const source = sources.get(statement);
        if (source === undefined) throw new Error("statement was not prepared through the wrapper");
        return source;
      });
      const results = await database.batch(unwrapped.map((source) => source.statement));
      for (const [index, result] of results.entries()) {
        record(unwrapped[index]?.sql ?? "", result);
      }
      return results;
    },
  } as unknown as D1Database;
  return { database: wrappedDatabase, costs };
}

async function countRows(
  database: D1Database,
  table: string,
  domain: string,
  scopedTenantId = tenantId,
): Promise<number> {
  const row = await database
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ? AND domain = ?`)
    .bind(scopedTenantId, domain)
    .first<{ count: number }>();
  return row?.count ?? -1;
}

function requiredDatabase(): D1Database {
  const database = (env as { DB?: D1Database }).DB;
  if (database === undefined) throw new Error("DB binding missing");
  return database;
}
