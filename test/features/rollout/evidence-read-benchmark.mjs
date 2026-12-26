import { Miniflare } from "miniflare";

import { createD1RolloutRepository } from "../../../src/features/rollout/repository.ts";

const tenant = "tenant-fixture-a";
const domains = [
  "empty",
  "excluded",
  "expired",
  "mixed",
  "tls-only",
  "unreceived",
  "zero-record-detail",
];

export async function measureRolloutEvidenceReads(schema) {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "rollout-evidence-read-benchmark",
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
          env: { DB: { type: "d1", id: "rollout-evidence-read-benchmark" } },
        },
      },
    ],
  });
  try {
    const db = await runtime.getD1Database("DB");
    await db.batch(schema.map((sql) => db.prepare(sql)));
    await seed(db);
    const availabilityQueries = [];
    const instrumented = {
      prepare(sql) {
        return {
          bind(...params) {
            const statement = db.prepare(sql).bind(...params);
            return {
              first: () => statement.first(),
              async all() {
                const result = await statement.all();
                // Only the availability read takes the entire requested domain list.
                if (params.length === domains.length + 1) {
                  const explained = await db
                    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                    .bind(...params)
                    .all();
                  availabilityQueries.push({
                    rows_read: result.meta.rows_read,
                    duration_ms: result.meta.duration,
                    plan: explained.results.map(({ detail }) => detail),
                  });
                }
                return result;
              },
            };
          },
        };
      },
    };
    const assessments = await createD1RolloutRepository(
      instrumented,
      undefined,
      () => new Date("2026-01-02T00:00:00.000Z"),
    ).load(tenant);
    return { assessments, availabilityQueries };
  } finally {
    await runtime.dispose();
  }
}

async function seed(db) {
  await db.batch([
    db.prepare(`INSERT INTO tenant VALUES
      ('tenant-fixture-a', 'Synthetic A', '2024-01-01T00:00:00.000Z'),
      ('tenant-fixture-b', 'Synthetic B', '2024-01-01T00:00:00.000Z')`),
    ...domains.map((name, index) =>
      db
        .prepare(`INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES (?, ?, '2024-01-01T00:00:00.000Z', 'central', ?, 1)`)
        .bind(tenant, `${name}.example.invalid`, index.toString(16).padStart(48, "0")),
    ),
    db.prepare(`WITH RECURSIVE days(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM days WHERE n < 730),
      domains(name, shift) AS (VALUES ('mixed', 0), ('expired', 1000))
      INSERT INTO report (id, tenant_id, report_type, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count)
      SELECT n + shift, 'tenant-fixture-a', 'dmarc-aggregate', 'reporter@example.invalid', name || '-' || n,
        name || '.example.invalid', 1704067200 + n * 86400, 1704067200 + (n+1) * 86400,
        'synthetic/' || name || '/' || n, 'rfc9990',
        strftime('%Y-%m-%dT%H:%M:%fZ', '2024-01-01', '+' || n || ' days'), 32
      FROM days CROSS JOIN domains`),
    db.prepare(`INSERT INTO report (id, tenant_id, report_type, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count,
        authenticity_effective_disposition, authenticity_confidence_score, authenticity_flagged,
        authenticity_excluded_by_default)
      VALUES
        (2001, 'tenant-fixture-a', 'dmarc-aggregate', 'reporter@example.invalid', 'empty', 'empty.example.invalid',
          1704067200, 1704153600, 'synthetic/empty', 'rfc9990', '2024-01-02T00:00:00.000Z', 0, NULL, NULL, NULL, NULL),
        (2002, 'tenant-fixture-a', 'dmarc-aggregate', 'reporter@example.invalid', 'excluded', 'excluded.example.invalid',
          1704067200, 1704153600, 'synthetic/excluded', 'rfc9990', '2024-01-02T00:00:00.000Z', 32, 'exclude', 10, 1, 1),
        (2003, 'tenant-fixture-b', 'dmarc-aggregate', 'reporter@example.invalid', 'foreign', 'unreceived.example.invalid',
          1704067200, 1704153600, 'synthetic/foreign', 'rfc9990', '2024-01-02T00:00:00.000Z', 32, NULL, NULL, NULL, NULL),
        (2004, 'tenant-fixture-a', 'tlsrpt', 'reporter@example.invalid', 'tls-only', 'tls-only.example.invalid',
          1704067200, 1704153600, 'synthetic/tls-only', 'tlsrpt', '2024-01-02T00:00:00.000Z', 2, NULL, NULL, NULL, NULL),
        (2005, 'tenant-fixture-a', 'dmarc-aggregate', 'reporter@example.invalid', 'zero-record-detail', 'zero-record-detail.example.invalid',
          1704067200, 1704153600, 'synthetic/zero-detail', 'rfc9990', '2024-01-02T00:00:00.000Z', 0, NULL, NULL, NULL, NULL),
        (2006, 'tenant-fixture-a', 'dmarc-aggregate', 'reporter@example.invalid', 'zero-record-expired', 'zero-record-detail.example.invalid',
          1704153600, 1704240000, 'synthetic/zero-expired', 'rfc9990', '2024-01-03T00:00:00.000Z', 1, NULL, NULL, NULL, NULL)`),
    db.prepare(`WITH RECURSIVE details(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM details WHERE n < 32)
      INSERT INTO dmarc_row (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
      SELECT tenant_id, id, '192.0.2.' || (1 + n % 8), 2 + n % 8, 'none', 'pass', 'fail', policy_domain
      FROM report CROSS JOIN details WHERE id BETWEEN 366 AND 730 OR id IN (2002, 2003, 2005)`),
    db.prepare(`INSERT INTO source (tenant_id, ip, first_seen, last_seen)
      SELECT tenant_id, source_ip, '2024-01-02T00:00:00.000Z', '2025-12-31T00:00:00.000Z'
      FROM dmarc_row GROUP BY tenant_id, source_ip`),
  ]);
}
