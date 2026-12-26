import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../src/data/tenant";
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from "../../src/api/repository";

interface CapturedQuery {
  sql: string;
  bindings: unknown[];
}

function database(
  rows: readonly Record<string, unknown>[],
  captures: CapturedQuery[],
): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function reportRow(tenantId: string, id: number): Record<string, unknown> {
  return {
    id,
    tenant_id: tenantId,
    report_type: "dmarc-aggregate",
    policy_domain: "example.invalid",
    period_start: 1_787_011_200,
    period_end: 1_787_097_600,
    received_at: "2026-08-18T00:00:00.000Z",
    record_count: 3,
  };
}

describe("tenant-scoped API repository", () => {
  it("requires tenantId at both repository and storage query boundaries", async () => {
    const captures: CapturedQuery[] = [];
    const store = createD1TenantReportStore(database([reportRow("tenant-a", 41)], captures));
    const repository = createApiReportRepository(store);

    const reports = await repository.listReports("tenant-a", {
      policyDomain: "example.invalid",
      limit: 25,
    });

    expect(reports).toHaveLength(1);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toMatch(/WHERE\s+tenant_id\s*=\s*\?/iu);
    expect(captures[0]?.sql).not.toContain("tenant-a");
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", 25]);
  });

  it("fails closed if a storage result crosses the requested tenant", async () => {
    const store = createD1TenantReportStore(database([reportRow("tenant-b", 41)], []));
    const repository = createApiReportRepository(store);

    await expect(repository.findReport("tenant-a", 41)).rejects.toThrow("tenant boundary");
  });

  it("binds report cursor positions into stable timestamp and id keysets", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiReportRepository(createD1TenantReportStore(database([], captures)));

    await repository.listReports("tenant-a", {
      policyDomain: "example.invalid",
      limit: 26,
      cursor: { receivedAt: "2026-08-18T00:00:00.000Z", id: 41 },
    });

    expect(captures[0]?.sql).toMatch(
      /received_at\s*<\s*\?[\s\S]*received_at\s*=\s*\?[\s\S]*id\s*<\s*\?/iu,
    );
    expect(captures[0]?.sql).toMatch(/ORDER BY\s+received_at\s+DESC,\s*id\s+DESC/iu);
    expect(captures[0]?.bindings).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-18T00:00:00.000Z",
      "2026-08-18T00:00:00.000Z",
      41,
      26,
    ]);
  });

  it("rejects an empty tenant before preparing a query", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiReportRepository(createD1TenantReportStore(database([], captures)));

    await expect(
      repository.listReports("   ", {
        policyDomain: "example.invalid",
        limit: 25,
      }),
    ).rejects.toThrow("tenantId");
    expect(captures).toHaveLength(0);
  });

  it("applies optional reportType and liveInboundOnly filters when requested", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiReportRepository(createD1TenantReportStore(database([], captures)));

    await repository.listReports("tenant-a", {
      policyDomain: "example.invalid",
      limit: 1,
      reportType: "dmarc-aggregate",
      liveInboundOnly: true,
    });

    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toContain("AND report_type = ?");
    expect(captures[0]?.sql).toContain("authenticity_provenance_source <> 'operator-upload'");
    expect(captures[0]?.sql).toContain("authenticity_effective_disposition = 'include'");
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", "dmarc-aggregate", 1]);
  });
});

describe("tenant-scoped assessment history repository", () => {
  it("renders a legacy NULL outcome as unknown and binds tenant first", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiAssessmentRepository(
      createD1TenantAssessmentStore(
        database(
          [
            {
              id: 91,
              tenant_id: "tenant-a",
              domain: "example.invalid",
              started_at: "2026-08-18T00:00:00.000Z",
              finished_at: null,
              score: null,
              grade: null,
              outcome: null,
              error_code: null,
            },
          ],
          captures,
        ),
      ),
    );

    await expect(
      repository.listAssessmentRuns("tenant-a", {
        policyDomain: "example.invalid",
        limit: 10,
      }),
    ).resolves.toEqual([
      {
        id: 91,
        policyDomain: "example.invalid",
        startedAt: "2026-08-18T00:00:00.000Z",
        finishedAt: null,
        score: null,
        grade: null,
        outcome: "unknown",
        errorCode: null,
      },
    ]);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", 10]);
  });

  it("binds assessment cursor positions into stable timestamp and id keysets", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiAssessmentRepository(
      createD1TenantAssessmentStore(database([], captures)),
    );

    await repository.listAssessmentRuns("tenant-a", {
      policyDomain: "example.invalid",
      limit: 11,
      cursor: { startedAt: "2026-08-18T00:00:00.000Z", id: 91 },
    });

    expect(captures[0]?.sql).toMatch(
      /started_at\s*<\s*\?[\s\S]*started_at\s*=\s*\?[\s\S]*id\s*<\s*\?/iu,
    );
    expect(captures[0]?.bindings).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-18T00:00:00.000Z",
      "2026-08-18T00:00:00.000Z",
      91,
      11,
    ]);
  });
});
