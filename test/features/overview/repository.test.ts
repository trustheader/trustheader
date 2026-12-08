import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { createD1MonitoredDomainStore } from "../../../src/data/domains";
import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1OverviewRepository, projectOverview } from "../../../src/features/overview";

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
              results: sql.includes("FROM dmarc_row")
                ? [
                    {
                      tenant_id: "tenant-a",
                      sample_interval: 1,
                      message_count: 12,
                      source_ip: "192.0.2.1",
                      dkim_evaluated: "pass",
                      spf_evaluated: "fail",
                      inclusion_origin: "authentically-included",
                    },
                    {
                      tenant_id: "tenant-a",
                      sample_interval: 1,
                      message_count: 3,
                      source_ip: "192.0.2.1",
                      dkim_evaluated: "pass",
                      spf_evaluated: "fail",
                      inclusion_origin: "operator-included",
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
    expect(result.rollups).toEqual([
      {
        _sample_interval: 1,
        messageCount: 12,
        sourceIp: "192.0.2.1",
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        inclusionOrigin: "authentically-included",
      },
      {
        _sample_interval: 1,
        messageCount: 3,
        sourceIp: "192.0.2.1",
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        inclusionOrigin: "operator-included",
      },
    ]);
    const rollupQuery = queries.find(({ sql }) => sql.includes("FROM dmarc_row"));
    expect(rollupQuery?.sql).toContain("SUM(row.count)");
    expect(rollupQuery?.sql).not.toContain("COUNT(*)");
    expect(rollupQuery?.sql).toContain("report_authenticity_override");
    expect(rollupQuery?.sql).toContain("ORDER BY override.commit_order DESC");
    expect(rollupQuery?.sql).toContain("'operator-included'");
    expect(rollupQuery?.sql).toContain("LIMIT 5001");
    expect(rollupQuery?.values.slice(0, 2)).toEqual(["tenant-a", "tenant-a"]);
  });

  it("uses the 5,001st grouped row as a fail-visible truncation sentinel", async () => {
    const rollup = {
      tenant_id: "tenant-a",
      sample_interval: 1,
      message_count: 1,
      source_ip: "192.0.2.1",
      dkim_evaluated: "pass",
      spf_evaluated: "pass",
    };
    const database: TenantDatabase = {
      prepare(sql) {
        return {
          bind() {
            return this;
          },
          first: () => Promise.resolve(null),
          run: () => Promise.resolve(),
          all: () =>
            Promise.resolve({
              results: sql.includes("FROM dmarc_row") ? Array(5_001).fill(rollup) : [],
            }),
        };
      },
    };
    const repository = createD1OverviewRepository({
      database,
      domains: { list: vi.fn(() => Promise.resolve([])) } as never,
      snapshots: {} as never,
      alerts: {
        listRules: vi.fn(() => Promise.resolve([])),
        listHistory: vi.fn(() => Promise.resolve([])),
      } as never,
      reportingDomain: "reports.example.invalid",
      now: () => new Date("2026-08-19T12:00:00.000Z"),
    });

    await expect(repository.load("tenant-a")).rejects.toThrow("overview rollup row limit exceeded");
  });
  it("projects dated alignment, received reports and DNS review from stored evidence", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const migrations = fileURLToPath(new URL("../../../migrations", import.meta.url));
      for (const name of readdirSync(migrations)
        .filter((file) => file.endsWith(".sql"))
        .sort()) {
        sqlite.exec(readFileSync(join(migrations, name), "utf8"));
      }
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

      expect(
        result.rollups.map(({ messageCount, inclusionOrigin }) => ({
          messageCount,
          inclusionOrigin,
        })),
      ).toEqual([
        { messageCount: 7, inclusionOrigin: "unassessed" },
        { messageCount: 5, inclusionOrigin: "authentically-included" },
      ]);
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
});
