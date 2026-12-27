import { Miniflare } from "miniflare";

import { createD1ReportsFeatureRepository } from "../../../src/features/reports/repository.ts";
import { loadSourceEntitiesPage } from "../../../src/features/sources/entities.ts";
import {
  createD1SourceDatabase,
  loadSourceInventory,
} from "../../../src/features/sources/repository.ts";

const tenant = "tenant-fixture-a";
const domain = "example.invalid";

// Measure the mounted repositories' actual SQL rather than a copy of their queries.
export async function measureCoreReads(schema, { repeatedFailures = false } = {}) {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "core-read-benchmark",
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
          env: { DB: { type: "d1", id: "core-read-benchmark" } },
        },
      },
    ],
  });
  try {
    const db = await runtime.getD1Database("DB");
    await db.batch(schema.map((sql) => db.prepare(sql)));
    await seed(db);
    let queries = [];
    const measured = {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              async all() {
                const explained = await db
                  .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                  .bind(...params)
                  .all();
                const result = await db
                  .prepare(sql)
                  .bind(...params)
                  .all();
                queries.push({
                  plan: explained.results.map(({ detail }) => detail),
                  rows_read: result.meta.rows_read,
                  duration_ms: result.meta.duration,
                });
                return result;
              },
            };
          },
        };
      },
    };
    const reports = createD1ReportsFeatureRepository(measured);
    const sources = createD1SourceDatabase(measured);
    async function probe(read) {
      queries = [];
      const value = await read();
      return { value, queries };
    }
    const result = {
      availability: await probe(() => reports.getEvidenceAvailability(tenant, domain)),
      expired: await probe(() =>
        reports.getEvidenceAvailability(tenant, "expired.example.invalid"),
      ),
      emptyReport: await probe(() =>
        reports.getEvidenceAvailability(tenant, "empty.example.invalid"),
      ),
      neverReceived: await probe(() =>
        reports.getEvidenceAvailability(tenant, "other.example.invalid"),
      ),
      volume: await probe(() => reports.getSourceVolume(tenant, domain, 3)),
      filteredVolume: await probe(() =>
        reports.getSourceVolume(tenant, domain, 3, {
          periodStart: 721 * 86_400,
          periodEnd: 730 * 86_400,
        }),
      ),
      filteredAlignment: await probe(() =>
        reports.listAlignmentObservations(tenant, domain, 25, {
          periodStart: 721 * 86_400,
          periodEnd: 730 * 86_400,
        }),
      ),
      filteredAvailability: await probe(() =>
        reports.getEvidenceAvailability(tenant, domain, {
          periodStart: 721 * 86_400,
          periodEnd: 730 * 86_400,
        }),
      ),
      inventory: await probe(() => loadSourceInventory(sources, tenant)),
      entities: await probe(() => loadSourceEntitiesPage(sources, tenant)),
      emptyFailures: await probe(() => reports.listFailureReports(tenant, domain, 10)),
    };
    await seedFailures(db);
    const failureReads = {
      failures: await probe(() => reports.listFailureReports(tenant, domain, 10)),
      failureWithoutSource: await probe(() => reports.listFailureReports(tenant, domain, 1)),
      failureDetail: await probe(() => reports.findFailureReport(tenant, 2001)),
    };
    if (!repeatedFailures) return { ...result, ...failureReads };
    await seedRepeatedFailures(db);
    return {
      ...result,
      ...failureReads,
      failurePreview: await probe(() => reports.listFailureReports(tenant, domain, 4)),
      repeatedFailures: await probe(() => reports.listFailureReports(tenant, domain, 100)),
    };
  } finally {
    await runtime.dispose();
  }
}

async function seed(db) {
  await db.batch([
    db.prepare(`INSERT INTO tenant VALUES
      ('tenant-fixture-a', 'Synthetic A', '2024-01-01T00:00:00.000Z'),
      ('tenant-fixture-b', 'Synthetic B', '2024-01-01T00:00:00.000Z')`),
    db.prepare(`WITH RECURSIVE dates(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM dates WHERE n < 730
    )
    INSERT INTO report (id, tenant_id, report_type, reporter_email, external_report_id,
                        policy_domain, period_start, period_end, r2_key, schema_generation,
                        received_at, record_count, authenticity_effective_disposition,
                        authenticity_confidence_score, authenticity_flagged,
                        authenticity_excluded_by_default)
    SELECT n * 2 - (tenant_id = 'tenant-fixture-a'), tenant_id, 'dmarc-aggregate',
           'receiver.example.invalid', 'synthetic-' || n, 'example.invalid', n * 86400,
           (n + 1) * 86400, 'synthetic/' || tenant_id || '/' || n, 'rfc9990',
           strftime('%Y-%m-%dT%H:%M:%fZ', '2024-01-01', '+' || n || ' days'), 32,
           CASE n % 4 WHEN 0 THEN 'exclude' WHEN 1 THEN NULL ELSE 'include' END,
           CASE WHEN n % 4 <> 1 THEN 80 END,
           CASE WHEN n % 4 <> 1 THEN 0 END,
           CASE WHEN n % 4 <> 1 THEN n % 4 = 0 END
    FROM dates CROSS JOIN tenant WHERE tenant_id IN ('tenant-fixture-a', 'tenant-fixture-b')`),
    db.prepare(`WITH RECURSIVE rows(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 32
    )
    INSERT INTO dmarc_row (
      tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
    )
    SELECT tenant_id, id, '192.0.2.' || (1 + n % 8), 2 + n % 8, 'none',
           CASE WHEN n % 2 = 0 THEN 'pass' ELSE 'fail' END, 'fail', 'example.invalid'
    FROM report CROSS JOIN rows`),
    db.prepare(`INSERT INTO source (tenant_id, ip, first_seen, last_seen)
    SELECT tenant_id, source_ip, '2024-01-02T00:00:00.000Z', '2025-12-31T00:00:00.000Z'
    FROM dmarc_row GROUP BY tenant_id, source_ip`),
    db.prepare(`INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak)
    SELECT tenant_id, 'address:' || ip, ip, 'unresolved', 0 FROM source`),
    db.prepare(`INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
    SELECT tenant_id, ip, 'address:' || ip FROM source`),
    db.prepare(`WITH commits(n) AS (VALUES (1), (2))
    INSERT INTO report_authenticity_override (tenant_id, report_id, override_id, decision, reason, actor, at, commit_order)
    SELECT tenant_id, id, 'synthetic-' || n,
           CASE WHEN n = 1 OR period_start / 86400 % 4 = 3 THEN 'include'
                WHEN authenticity_effective_disposition = 'exclude' THEN 'exclude' ELSE 'clear' END,
           'Synthetic decision', 'fixture-operator', received_at, n
    FROM report CROSS JOIN commits WHERE authenticity_effective_disposition IS NOT NULL`),
    db.prepare(`INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
      period_start, period_end, r2_key, schema_generation, received_at, record_count
    ) VALUES
      (1501, 'tenant-fixture-a', 'dmarc-aggregate', 'receiver.example.invalid', 'expired',
       'expired.example.invalid', 1, 2, 'synthetic/expired', 'rfc9990', '2024-01-02T00:00:00.000Z', 4),
      (1502, 'tenant-fixture-a', 'dmarc-aggregate', 'receiver.example.invalid', 'empty',
       'empty.example.invalid', 1, 2, 'synthetic/empty', 'rfc9990', '2024-01-02T00:00:00.000Z', 0),
      (1503, 'tenant-fixture-b', 'dmarc-aggregate', 'receiver.example.invalid', 'other',
       'other.example.invalid', 1, 2, 'synthetic/other', 'rfc9990', '2024-01-02T00:00:00.000Z', 4)`),
  ]);
}

async function seedFailures(db) {
  await db.batch([
    db.prepare(`INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
      period_start, period_end, r2_key, schema_generation, received_at, record_count
    ) VALUES
      (2001, 'tenant-fixture-a', 'dmarc-failure', 'receiver.example.invalid', 'failure-1',
       'example.invalid', 1, 1, 'synthetic/failure-1', 'rfc9991', '2026-01-01T00:00:00.000Z', 1),
      (2002, 'tenant-fixture-a', 'dmarc-failure', 'receiver.example.invalid', 'failure-2',
       'example.invalid', 1, 1, 'synthetic/failure-2', 'rfc9991', '2026-01-01T00:00:00.000Z', 1)`),
    db.prepare(`INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, reported_domain, source_ip, schema_generation
    ) VALUES
      ('tenant-fixture-a', 2001, 'auth-failure', '["dmarc"]', 'EXAMPLE.INVALID', '192.0.2.8', 'rfc9991'),
      ('tenant-fixture-a', 2002, 'auth-failure', '["dmarc"]', NULL, NULL, 'rfc9991')`),
  ]);
}

async function seedRepeatedFailures(db) {
  await db.batch([
    db.prepare(`INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
      period_start, period_end, r2_key, schema_generation, received_at, record_count
    ) VALUES
      (2200, 'tenant-fixture-a', 'dmarc-aggregate', 'receiver.example.invalid', 'neighbour',
       'neighbour.example.invalid', 1, 2, 'synthetic/neighbour', 'rfc9990', '2026-01-01T00:00:00.000Z', 1),
      (2201, 'tenant-fixture-b', 'dmarc-aggregate', 'receiver.example.invalid', 'foreign',
       'EXAMPLE.INVALID', 1, 2, 'synthetic/foreign', 'rfc9990', '2026-01-01T00:00:00.000Z', 1)`),
    db.prepare(`INSERT INTO dmarc_row (
      tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
    ) SELECT tenant_id, id, '192.0.2.9', 42, 'none', 'pass', 'fail', policy_domain
      FROM report WHERE id IN (2200, 2201)`),
    db.prepare(`WITH RECURSIVE failures(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM failures WHERE n < 100
    ) INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
      period_start, period_end, r2_key, schema_generation, received_at, record_count
    ) SELECT 3000 + n, 'tenant-fixture-a', 'dmarc-failure', 'receiver.example.invalid',
      'repeat-' || n, 'example.invalid', 1, 1, 'synthetic/repeat-' || n, 'rfc9991',
      '2026-01-02T00:00:00.000Z', 1 FROM failures`),
    db.prepare(`INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, reported_domain, source_ip, schema_generation
    ) SELECT tenant_id, id, 'auth-failure', '["dmarc"]',
      CASE WHEN id % 2 = 0 THEN 'EXAMPLE.INVALID' END,
      CASE id % 4 WHEN 0 THEN '192.0.2.9' WHEN 3 THEN '192.0.2.10' WHEN 2 THEN '192.0.2.8' END,
      'rfc9991' FROM report WHERE id BETWEEN 3001 AND 3100`),
  ]);
}
