import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";
import { createD1MonitoredDomainStore } from "../../../src/data/domains";
import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1OverviewRepository, projectOverview } from "../../../src/features/overview";
import { loadMigrations } from "../../support/migrated-database";

describe("overview repository", () => {
  it("separates an active operator include from authentically included rollups", async () => {
    const queries: { sql: string; values: unknown[] }[] = [];
    const database: TenantDatabase = {
      prepare(sql) {
        const query = { sql, values: [] as unknown[] };
        queries.push(query);
        return {
          bind(...values) {
            query.values = values;
            return this;
          },
          first: () => Promise.resolve(null),
          run: () => Promise.resolve(),
          all: () =>
            Promise.resolve({
              results: sql.includes("COUNT(DISTINCT source_ip)")
                ? [
                    {
                      tenant_id: "tenant-a",
                      bucket: "total",
                      message_volume: 15,
                      aligned_messages: 15,
                      evaluated_messages: 15,
                      sending_sources: 1,
                    },
                    {
                      tenant_id: "tenant-a",
                      bucket: "authentically-included",
                      message_volume: 12,
                      aligned_messages: 12,
                      evaluated_messages: 12,
                      sending_sources: 1,
                    },
                    {
                      tenant_id: "tenant-a",
                      bucket: "operator-included",
                      message_volume: 3,
                      aligned_messages: 3,
                      evaluated_messages: 3,
                      sending_sources: 1,
                    },
                  ]
                : [],
            }),
        };
      },
    };
    const repository = createD1OverviewRepository({
      database,
      domains: {
        list: vi.fn(() => Promise.resolve([])),
      } as never,
      snapshots: {} as never,
      alerts: {
        listRules: vi.fn(() =>
          Promise.resolve([
            { enabled: true, config: { channelIds: [] } },
            { enabled: false, config: { channelIds: [] } },
            { enabled: true, config: { channelIds: ["primary"] } },
          ]),
        ),
        listHistory: vi.fn(() => Promise.resolve([])),
      } as never,
      reportingDomain: "reports.example.invalid",
      now: () => new Date("2026-08-19T12:00:00.000Z"),
    });

    const result = await repository.load("tenant-a");

    expect(result.undeliverableAlertRules).toBe(1);
    expect(result.rollupSummary).toEqual({
      messageVolume: 15,
      alignedPassRate: 100,
      sendingSources: 1,
      authenticityOrigins: {
        authenticallyIncluded: { messageVolume: 12, alignedPassRate: 100, sendingSources: 1 },
        operatorIncluded: { messageVolume: 3, alignedPassRate: 100, sendingSources: 1 },
        unassessed: { messageVolume: 0, alignedPassRate: null, sendingSources: 0 },
      },
    });
    const rollupQuery = queries.find(({ sql }) => sql.includes("COUNT(DISTINCT source_ip)"));
    expect(rollupQuery?.sql).toContain("SUM(count)");
    expect(rollupQuery?.sql).toContain("report.report_type = 'dmarc-aggregate'");
    expect(rollupQuery?.sql).toContain("report_authenticity_override");
    expect(rollupQuery?.sql).toContain("ORDER BY override.commit_order DESC");
    expect(rollupQuery?.sql).toContain("'operator-included'");
    expect(rollupQuery?.values.slice(0, 2)).toEqual(["tenant-a", "tenant-a"]);
  });

  it("aggregates more than 5,000 distinct source IPs in SQL without crashing", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      loadMigrations(sqlite);
      const period = Math.floor(Date.parse("2026-08-18T00:00:00.000Z") / 1_000);
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z')
        ON CONFLICT (tenant_id) DO NOTHING;
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.com', '2026-08-01T00:00:00.000Z', 'central', printf('%048x', 42), 1);
        INSERT INTO report
          (tenant_id, report_type, reporter_email, external_report_id, policy_domain,
           period_start, period_end, r2_key, schema_generation, received_at, record_count)
        VALUES ('tenant-a', 'dmarc-aggregate', 'noreply@reporter.example', 'many-sources',
                'example.com', ${String(period)}, ${String(period + 86_400)}, 'raw/many', 1,
                '2026-08-18T12:00:00.000Z', 5050);
        WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5050
        )
        INSERT INTO dmarc_row
          (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
        SELECT 'tenant-a', 1, printf('198.51.%d.%d', (n / 256) % 256, n % 256), 1, 'none', 'pass', 'fail', 'example.com'
        FROM seq;
      `);
      const database: TenantDatabase = {
        prepare(sql) {
          let values: unknown[] = [];
          return {
            bind(...bound) {
              values = bound;
              return this;
            },
            first: () => Promise.resolve(sqlite.prepare(sql).get(...(values as never[])) ?? null),
            run: () => Promise.resolve(),
            all: () =>
              Promise.resolve({ results: sqlite.prepare(sql).all(...(values as never[])) }),
          };
        },
      };
      const repository = createD1OverviewRepository({
        database,
        domains: createD1MonitoredDomainStore(database),
        snapshots: { latest: async () => null } as never,
        alerts: {
          listRules: vi.fn(() => Promise.resolve([])),
          listHistory: vi.fn(() => Promise.resolve([])),
        } as never,
        reportingDomain: "reports.example.invalid",
        now: () => new Date("2026-08-19T12:00:00.000Z"),
      });

      const overview = projectOverview(await repository.load("tenant-a"));
      expect(overview.sendingSources).toBe(5_050);
      expect(overview.messageVolume).toBe(5_050);
      expect(overview.alignedPassRate).toBe(100);
    } finally {
      sqlite.close();
    }
  });
  it("projects dated alignment, received reports and DNS review from stored evidence", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      loadMigrations(sqlite);
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z')
        ON CONFLICT (tenant_id) DO NOTHING;
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.com', '2026-08-01T00:00:00.000Z', 'central', printf('%048x', 42), 1);
      `);
      const period = Math.floor(Date.parse("2026-08-18T00:00:00.000Z") / 1_000);
      const insertReport = sqlite.prepare(
        `INSERT INTO report
           (tenant_id, report_type, reporter_email, external_report_id, policy_domain,
            period_start, period_end, r2_key, schema_generation, received_at, record_count,
            authenticity_provenance_source, authenticity_provenance_observed_at,
            authenticity_confidence_score, authenticity_flagged,
            authenticity_excluded_by_default, authenticity_effective_disposition)
         SELECT 'tenant-a', 'dmarc-aggregate', 'noreply@reporter.example', ?1, 'example.com',
                ?2, ?3, ?4, 1, '2026-08-18T12:00:00.000Z', 1,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 'operator-upload' END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE '2026-08-18T12:00:00.000Z' END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 1 END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 0 END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 0 END,
                ?5`,
      );
      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row
           (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated,
            spf_evaluated, header_from)
         VALUES ('tenant-a', ?, '192.0.2.1', ?, 'none', ?, 'fail', 'example.com')`,
      );
      for (const [externalId, disposition, count, dkim] of [
        ["authentic", "include", 5, "pass"],
        ["unassessed", null, 7, "fail"],
      ] as const) {
        const report = insertReport.run(
          externalId,
          period,
          period + 86_400,
          `raw/${externalId}`,
          disposition,
        );
        insertRow.run(Number(report.lastInsertRowid), count, dkim);
      }
      const assessment = sqlite.prepare(`INSERT INTO assessment_run
        (tenant_id, domain, started_at, finished_at, outcome)
        VALUES ('tenant-a', 'example.com', '2026-08-19T06:00:00Z', '2026-08-19T06:05:00Z', ?)`);
      for (let index = 0; index < 12; index++) assessment.run(index > 0 ? "complete" : "failed");
      const database: TenantDatabase = {
        prepare(sql) {
          let values: unknown[] = [];
          return {
            bind(...bound) {
              values = bound;
              return this;
            },
            first: () => Promise.resolve(sqlite.prepare(sql).get(...(values as never[])) ?? null),
            run: () => Promise.resolve(),
            all: () =>
              Promise.resolve({
                results: sqlite.prepare(sql).all(...(values as never[])),
              }),
          };
        },
      };
      const repository = createD1OverviewRepository({
        database,
        domains: createD1MonitoredDomainStore(database),
        snapshots: {
          latest: async () => ({
            observedAt: "2026-08-19T10:00:00Z",
            records: [
              { recordKind: "dmarc", lookupName: "_dmarc.example.com", state: "unresolved" },
              {
                recordKind: "external-authorization",
                lookupName: "example.com._report._dmarc.reports.example.invalid",
                state: "absent",
              },
            ],
          }),
        } as never,
        alerts: {
          listRules: vi.fn(() => Promise.resolve([])),
          listHistory: vi.fn(() => Promise.resolve([])),
        } as never,
        reportingDomain: "reports.example.invalid",
        now: () => new Date("2026-08-19T12:00:00.000Z"),
      });

      const result = await repository.load("tenant-a");

      expect(result.rollupSummary).toEqual({
        messageVolume: 12,
        alignedPassRate: 41.67,
        sendingSources: 1,
        authenticityOrigins: {
          authenticallyIncluded: { messageVolume: 5, alignedPassRate: 100, sendingSources: 1 },
          operatorIncluded: { messageVolume: 0, alignedPassRate: null, sendingSources: 0 },
          unassessed: { messageVolume: 7, alignedPassRate: 0, sendingSources: 1 },
        },
      });
      expect(projectOverview(result)).toMatchObject({
        alignmentTrend: [
          ...Array.from({ length: 28 }, () =>
            expect.objectContaining({ alignedPassRate: null, evaluatedMessages: 0 }),
          ),
          { day: "2026-08-18", alignedPassRate: 41.67, evaluatedMessages: 12 },
          { day: "2026-08-19", alignedPassRate: null, evaluatedMessages: 0 },
        ],
        activityFeed: [
          { kind: "report", href: "/reports?policyDomain=example.com" },
          { kind: "report", href: "/reports?policyDomain=example.com" },
          {
            kind: "assessment",
            title: "12 assessments finished",
            detail: "11 complete · 1 failed",
          },
        ],
        attention: [
          {
            policyDomain: "example.com",
            recordsToReview: [
              { name: "_dmarc.example.com", kind: "dmarc-policy", status: "unverifiable" },
              {
                name: "example.com._report._dmarc.reports.example.invalid",
                kind: "external-authorization",
                status: "missing",
              },
            ],
          },
        ],
      });
    } finally {
      sqlite.close();
    }
  });

  it("saturates oversized DMARC row sums in overview summary and alignment trend", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      loadMigrations(sqlite);
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z')
        ON CONFLICT (tenant_id) DO NOTHING;
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.com', '2026-08-01T00:00:00.000Z', 'central', printf('%048x', 42), 1);
      `);
      const dayTwo = Math.floor(Date.parse("2026-08-18T00:00:00.000Z") / 1_000);
      const dayOne = dayTwo - 86_400;
      const insertReport = sqlite.prepare(
        `INSERT INTO report
           (tenant_id, report_type, reporter_email, external_report_id, policy_domain,
            period_start, period_end, r2_key, schema_generation, received_at, record_count,
            authenticity_provenance_source, authenticity_provenance_observed_at,
            authenticity_confidence_score, authenticity_flagged,
            authenticity_excluded_by_default, authenticity_effective_disposition)
         SELECT 'tenant-a', 'dmarc-aggregate', 'noreply@reporter.example', ?1, 'example.com',
                ?2, ?3, ?4, 1, '2026-08-18T12:00:00.000Z', 2,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 'operator-upload' END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE '2026-08-18T12:00:00.000Z' END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 1 END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 0 END,
                CASE WHEN ?5 IS NULL THEN NULL ELSE 0 END,
                ?5`,
      );
      const includedReport = Number(
        insertReport.run("oversized-safe", dayTwo, dayTwo + 86_400, "raw/safe", "include")
          .lastInsertRowid,
      );
      const unassessedReport = Number(
        insertReport.run("oversized-int64", dayOne, dayOne + 86_400, "raw/int64", null)
          .lastInsertRowid,
      );
      sqlite.exec(`
        INSERT INTO dmarc_row
          (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
        VALUES
          ('tenant-a', ${String(includedReport)}, '192.0.2.1', 9007199254740991, 'none', 'pass', 'pass', 'example.com'),
          ('tenant-a', ${String(includedReport)}, '192.0.2.2', 9007199254740991, 'none', 'fail', 'fail', 'example.com'),
          ('tenant-a', ${String(unassessedReport)}, '198.51.100.1', 9223372036854775807, 'none', 'pass', 'pass', 'example.com'),
          ('tenant-a', ${String(unassessedReport)}, '198.51.100.2', 9223372036854775807, 'none', 'pass', 'pass', 'example.com');
      `);
      const database: TenantDatabase = {
        prepare(sql) {
          let values: unknown[] = [];
          return {
            bind(...bound) {
              values = bound;
              return this;
            },
            first: () => Promise.resolve(sqlite.prepare(sql).get(...(values as never[])) ?? null),
            run: () => Promise.resolve(),
            all: () =>
              Promise.resolve({ results: sqlite.prepare(sql).all(...(values as never[])) }),
          };
        },
      };
      const repository = createD1OverviewRepository({
        database,
        domains: createD1MonitoredDomainStore(database),
        snapshots: { latest: async () => null } as never,
        alerts: {
          listRules: vi.fn(() => Promise.resolve([])),
          listHistory: vi.fn(() => Promise.resolve([])),
        } as never,
        reportingDomain: "reports.example.invalid",
        now: () => new Date("2026-08-19T12:00:00.000Z"),
      });

      const overview = projectOverview(await repository.load("tenant-a"));
      expect(overview.messageVolume).toBe(Number.MAX_SAFE_INTEGER);
      expect(overview.sendingSources).toBe(4);
      expect(overview.authenticityOrigins.authenticallyIncluded).toEqual({
        messageVolume: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 50,
        sendingSources: 2,
      });
      expect(overview.authenticityOrigins.unassessed).toEqual({
        messageVolume: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 100,
        sendingSources: 2,
      });
      expect(overview.alignmentTrend.find((entry) => entry.day === "2026-08-18")).toEqual({
        day: "2026-08-18",
        evaluatedMessages: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 50,
      });
      expect(overview.alignmentTrend.find((entry) => entry.day === "2026-08-17")).toEqual({
        day: "2026-08-17",
        evaluatedMessages: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 100,
      });
    } finally {
      sqlite.close();
    }
  });

  it("saturates two safe-integer DMARC row counts whose sum reaches 2^53", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      loadMigrations(sqlite);
      const period = Math.floor(Date.parse("2026-08-18T00:00:00.000Z") / 1_000);
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-01T00:00:00.000Z')
        ON CONFLICT (tenant_id) DO NOTHING;
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.com', '2026-08-01T00:00:00.000Z', 'central', printf('%048x', 42), 1);
        INSERT INTO report
          (id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
           period_start, period_end, r2_key, schema_generation, received_at, record_count)
        VALUES (1, 'tenant-a', 'dmarc-aggregate', 'noreply@reporter.example', 'boundary-sum',
                'example.com', ${String(period)}, ${String(period + 86_400)}, 'raw/boundary', 1,
                '2026-08-18T12:00:00.000Z', 2);
        INSERT INTO dmarc_row
          (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
        VALUES
          ('tenant-a', 1, '192.0.2.1', 9007199254740991, 'none', 'pass', 'pass', 'example.com'),
          ('tenant-a', 1, '192.0.2.2', 1, 'none', 'pass', 'pass', 'example.com');
      `);
      const toNumbers = (row: unknown) =>
        row === undefined || row === null || typeof row !== "object"
          ? row
          : Object.fromEntries(
              Object.entries(row).map(([key, value]) => [
                key,
                typeof value === "bigint" ? Number(value) : value,
              ]),
            );
      const database: TenantDatabase = {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          statement.setReadBigInts(true);
          let values: unknown[] = [];
          return {
            bind(...bound) {
              values = bound;
              return this;
            },
            first: () => Promise.resolve(toNumbers(statement.get(...(values as never[]))) ?? null),
            run: () => Promise.resolve(),
            all: () =>
              Promise.resolve({
                results: statement.all(...(values as never[])).map(toNumbers),
              }),
          };
        },
      };
      const repository = createD1OverviewRepository({
        database,
        domains: createD1MonitoredDomainStore(database),
        snapshots: { latest: async () => null } as never,
        alerts: {
          listRules: vi.fn(() => Promise.resolve([])),
          listHistory: vi.fn(() => Promise.resolve([])),
        } as never,
        reportingDomain: "reports.example.invalid",
        now: () => new Date("2026-08-19T12:00:00.000Z"),
      });

      const overview = projectOverview(await repository.load("tenant-a"));
      expect(overview.messageVolume).toBe(Number.MAX_SAFE_INTEGER);
      expect(overview.alignedPassRate).toBe(100);
      expect(overview.sendingSources).toBe(2);
      expect(overview.alignmentTrend.find((entry) => entry.day === "2026-08-18")).toEqual({
        day: "2026-08-18",
        evaluatedMessages: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 100,
      });
    } finally {
      sqlite.close();
    }
  });
});
