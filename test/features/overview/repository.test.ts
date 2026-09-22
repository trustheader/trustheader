import { describe, expect, it, vi } from "vitest";
import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1OverviewRepository } from "../../../src/features/overview";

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
        listHistory: vi.fn(() => Promise.resolve([])),
      } as never,
      reportingDomain: "reports.example.invalid",
      now: () => new Date("2026-08-19T12:00:00.000Z"),
    });

    const result = await repository.load("tenant-a");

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
      alerts: { listHistory: vi.fn(() => Promise.resolve([])) } as never,
      reportingDomain: "reports.example.invalid",
      now: () => new Date("2026-08-19T12:00:00.000Z"),
    });

    await expect(repository.load("tenant-a")).rejects.toThrow("overview rollup row limit exceeded");
  });
});
