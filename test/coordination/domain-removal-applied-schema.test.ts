import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1DomainCleanupStore } from "../../src/data/domain-cleanup";
import { createD1MonitoredDomainStore } from "../../src/data/domains";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

const tenantId = "domain-removal-applied";
const createdAt = "2026-12-01T00:00:00.000Z";

beforeAll(async () => {
  await applyD1Migrations(requiredDatabase(), env.TEST_MIGRATIONS);
});

describe("domain removal against the applied schema", () => {
  it("removes a domain that has MTA-STS policy history and enqueues the cleanup", async () => {
    const database = requiredDatabase();
    const domain = "history-cleanup.example.invalid";
    await seedDomainWithPolicyHistory(database, domain);

    const removed = await createD1DomainCleanupStore(database).removeAndEnqueue(tenantId, domain, {
      recordName: `${domain}._report._dmarc.reports.example.invalid`,
      recordValue: "v=DMARC1;",
      policyDomain: domain,
      reportingDomain: "reports.example.invalid",
      now: createdAt,
    });

    expect(removed).toBe(true);
    await expect(countRows(database, "monitored_domain", domain)).resolves.toBe(0);
    await expect(countRows(database, "mta_sts_policy_version", domain)).resolves.toBe(0);
  });

  it("removes a domain with MTA-STS policy history through the plain store", async () => {
    const database = requiredDatabase();
    const domain = "history-plain.example.invalid";
    await seedDomainWithPolicyHistory(database, domain);

    await expect(createD1MonitoredDomainStore(database).remove(tenantId, domain)).resolves.toBe(
      true,
    );
    await expect(countRows(database, "monitored_domain", domain)).resolves.toBe(0);
    await expect(countRows(database, "mta_sts_policy_version", domain)).resolves.toBe(0);
  });
});

describe("domain removal with a hosted MTA-STS policy", () => {
  async function seedCurrentPolicy(database: D1Database, domain: string) {
    await seedDomainWithPolicyHistory(database, domain);
    await database
      .prepare(
        `INSERT INTO mta_sts_policy
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
         VALUES (?, ?, 'Policy01', 'testing', '[]', 86400, ?)`,
      )
      .bind(tenantId, domain, createdAt)
      .run();
  }

  it("removes the current policy with the domain through removeAndEnqueue", async () => {
    const database = requiredDatabase();
    const domain = "policy-orphan-cleanup.example.invalid";
    await seedCurrentPolicy(database, domain);

    await createD1DomainCleanupStore(database).removeAndEnqueue(tenantId, domain, {
      recordName: `${domain}._report._dmarc.reports.example.invalid`,
      recordValue: "v=DMARC1;",
      policyDomain: domain,
      reportingDomain: "reports.example.invalid",
      now: createdAt,
    });

    await expect(countRows(database, "mta_sts_policy", domain)).resolves.toBe(0);
    await expect(countRows(database, "mta_sts_policy_version", domain)).resolves.toBe(0);
  });

  it("removes the current policy with the domain through the plain store", async () => {
    const database = requiredDatabase();
    const domain = "policy-orphan-plain.example.invalid";
    await seedCurrentPolicy(database, domain);

    await createD1MonitoredDomainStore(database).remove(tenantId, domain);

    await expect(countRows(database, "mta_sts_policy", domain)).resolves.toBe(0);
    await expect(countRows(database, "monitored_domain", domain)).resolves.toBe(0);
  });
});

describe("domain removal with large snapshot history", () => {
  const snapshotCount = 23;
  const batchSize = 5;

  it("keeps snapshots when the domain delete fails", async () => {
    const database = requiredDatabase();
    const domain = "rollback.example.invalid";
    await seedDomainWithSnapshots(database, domain, snapshotCount);
    await database
      .prepare(
        "CREATE TRIGGER fail_removal BEFORE DELETE ON monitored_domain WHEN OLD.domain = 'rollback.example.invalid' BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
      )
      .run();
    await expect(createD1MonitoredDomainStore(database).remove(tenantId, domain)).rejects.toThrow(
      /forced failure/,
    );
    await expect(countRows(database, "domain_dns_snapshot", domain)).resolves.toBe(snapshotCount);
  });

  it("purges snapshot history in bounded batches before the final delete", async () => {
    const database = requiredDatabase();
    const domain = "bulk-cleanup.example.invalid";
    await seedDomainWithSnapshots(database, domain, snapshotCount);
    const purgeStatements = countingDatabase(database);

    const removed = await createD1DomainCleanupStore(purgeStatements.database, {
      snapshotPurgeBatchSize: batchSize,
    }).removeAndEnqueue(tenantId, domain, {
      recordName: `${domain}._report._dmarc.reports.example.invalid`,
      recordValue: "v=DMARC1;",
      policyDomain: domain,
      reportingDomain: "reports.example.invalid",
      now: createdAt,
    });

    expect(removed).toBe(true);
    // Each statement takes at most one page within the removal transaction.
    expect(purgeStatements.purges()).toBeGreaterThanOrEqual(Math.ceil(snapshotCount / batchSize));
    await expect(countRows(database, "monitored_domain", domain)).resolves.toBe(0);
    await expect(countRows(database, "domain_dns_snapshot", domain)).resolves.toBe(0);
    await expect(countRows(database, "dkim_key_observation", domain)).resolves.toBe(0);
    await expect(countRows(database, "dkim_selector_snapshot_history", domain)).resolves.toBe(0);
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM dns_authorization_cleanup WHERE policy_domain = ?")
        .bind(domain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 1 });
  });

  it("purges in bounded batches through the plain store too", async () => {
    const database = requiredDatabase();
    const domain = "bulk-plain.example.invalid";
    await seedDomainWithSnapshots(database, domain, snapshotCount);
    const purgeStatements = countingDatabase(database);

    await expect(
      createD1MonitoredDomainStore(purgeStatements.database, {
        snapshotPurgeBatchSize: batchSize,
      }).remove(tenantId, domain),
    ).resolves.toBe(true);

    expect(purgeStatements.purges()).toBeGreaterThanOrEqual(Math.ceil(snapshotCount / batchSize));
    await expect(countRows(database, "domain_dns_snapshot", domain)).resolves.toBe(0);
  });
});

function countingDatabase(database: D1Database) {
  let purges = 0;
  const wrapped = {
    prepare(query: string) {
      if (/^\s*DELETE\s+FROM\s+domain_dns_snapshot\b/i.test(query)) purges += 1;
      return database.prepare(query);
    },
    batch: (statements: D1PreparedStatement[]) => database.batch(statements),
  } as unknown as D1Database;
  return { database: wrapped, purges: () => purges };
}

async function seedDomainWithSnapshots(database: D1Database, domain: string, count: number) {
  await seedDomain(database, domain);
  for (let index = 0; index < count; index += 1) {
    const snapshotId = `snap-${domain}-${index}`;
    const observedAt = `2026-12-01T00:${String(index).padStart(2, "0")}:00.000Z`;
    await database.batch([
      database
        .prepare(
          `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
           VALUES (?, ?, ?, ?, 'scheduled')`,
        )
        .bind(tenantId, snapshotId, domain, observedAt),
      database
        .prepare(
          `INSERT INTO domain_dns_snapshot_record
            (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
             answer_index, state, value)
           VALUES (?, ?, 'dkim', 'sel._domainkey', 'TXT', 'sel', 0, 'present', 'v=DKIM1')`,
        )
        .bind(tenantId, snapshotId),
      database
        .prepare(
          `INSERT INTO dkim_key_observation
            (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state,
             answer_count, key_fingerprint, cname_target)
           VALUES (?, ?, ?, 'sel', 'sel._domainkey', ?, 'present', 1, 'fp', NULL)`,
        )
        .bind(tenantId, snapshotId, domain, observedAt),
    ]);
  }
}

async function seedDomain(database: D1Database, domain: string) {
  await database
    .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(tenantId, "Domain removal applied schema", createdAt)
    .run();
  await database
    .prepare(
      `INSERT INTO monitored_domain
        (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES (?, ?, ?, 'central', ?, 1)`,
    )
    .bind(tenantId, domain, createdAt, `${tenantId}-${domain}`)
    .run();
}

async function seedDomainWithPolicyHistory(database: D1Database, domain: string) {
  await seedDomain(database, domain);
  await database
    .prepare(
      `INSERT INTO mta_sts_policy_version
        (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
       VALUES (?, ?, 'Policy01', 'testing', '[]', 86400, 'version: STSv1', ?, NULL)`,
    )
    .bind(tenantId, domain, createdAt)
    .run();
}

async function countRows(database: D1Database, table: string, domain: string): Promise<number> {
  const row = await database
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ? AND domain = ?`)
    .bind(tenantId, domain)
    .first<{ count: number }>();
  return row?.count ?? -1;
}

function requiredDatabase(): D1Database {
  const database = (env as { DB?: D1Database }).DB;
  if (database === undefined) throw new Error("DB binding missing");
  return database;
}
