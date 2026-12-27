import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { ApiAssessmentRepository, ApiAssessmentRun } from "../../../src/api/repository";
import type { TenantDatabase } from "../../../src/data/tenant";
import { projectSelectorHealth } from "../../../src/features/assessments/projection";
import { createAssessmentFeatureRepository } from "../../../src/features/assessments/repository";
import { migratedDatabase } from "../../support/migrated-database";

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

describe("assessment feature repository", () => {
  it("requires and binds the tenant first for every assessment data surface", async () => {
    const sourceCalls: unknown[][] = [];
    const captures: CapturedQuery[] = [];
    const repository = createAssessmentFeatureRepository(
      assessmentRepository(sourceCalls),
      database(captures),
    );

    await repository.listAssessmentRuns("tenant-a", {
      policyDomain: "example.invalid",
      limit: 10,
    });
    await repository.findAssessmentRun("tenant-a", 91);
    await repository.listSelectorPassRateBuckets("tenant-a", {
      policyDomain: "Example.Invalid",
      startEpoch: 1_786_579_200,
      endEpoch: 1_787_184_000,
    });
    await repository.listComplianceTrendRows("tenant-a", {
      policyDomain: "Example.Invalid",
      startEpoch: 1_786_579_200,
      endEpoch: 1_787_184_000,
    });

    expect(sourceCalls).toEqual([
      ["list", "tenant-a", "example.invalid", 10],
      ["find", "tenant-a", 91],
    ]);
    expect(captures).toHaveLength(2);
    for (const capture of captures) {
      expect(capture.sql).toMatch(/WHERE\s+\w+\.tenant_id\s*=\s*\?/iu);
      expect(capture.sql).not.toContain("tenant-a");
      expect(capture.bindings).toEqual([
        "tenant-a",
        "example.invalid",
        1_786_579_200,
        1_787_184_000,
      ]);
    }
  });

  it("rejects an empty tenant before calling storage", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createAssessmentFeatureRepository(
      assessmentRepository([]),
      database(captures),
    );

    await expect(
      repository.listComplianceTrendRows("  ", {
        policyDomain: "example.invalid",
        startEpoch: 1,
        endEpoch: 2,
      }),
    ).rejects.toThrow("tenantId");
    expect(captures).toHaveLength(0);
  });

  it("does not inspect DKIM results belonging to other policy domains", async () => {
    const sqlite = migratedDatabase();
    let evaluatedValues = 0;
    sqlite.function("lower", (value) => {
      evaluatedValues += 1;
      return typeof value === "string" ? value.toLowerCase() : null;
    });
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result)
        VALUES ('default', 11, 'example.invalid', 'selector-a', 'pass');
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );
      const range = {
        policyDomain: "example.invalid",
        startEpoch: 1_787_000_000,
        endEpoch: 1_787_200_000,
      };
      const before = await repository.listSelectorPassRateBuckets("default", range);
      const baselineEvaluations = evaluatedValues;
      expect(baselineEvaluations).toBeGreaterThan(0);

      sqlite.exec(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (
          8, 'default', 'dmarc-aggregate', 'receiver@other.invalid', 'report-8',
          'other.invalid', 1787011200, 1787097600, 'raw/other.xml', 'v1',
          '2026-08-18T00:00:00.000Z', 1
        );
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from
        ) VALUES (13, 'default', 8, '192.0.2.46', 20, 'none', 'pass', 'fail', 'other.invalid');
        INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result)
        VALUES ('default', 13, 'other.invalid', 'selector-b', 'pass');
      `);
      evaluatedValues = 0;
      await expect(repository.listSelectorPassRateBuckets("default", range)).resolves.toEqual(
        before,
      );
      expect(evaluatedValues).toBe(baselineEvaluations);
    } finally {
      sqlite.close();
    }
  });

  it("excludes unknown DKIM results from the selector pass-rate denominator", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_auth_dkim (
          tenant_id, dmarc_row_id, domain, selector, result, human_result
        ) VALUES
          ('default', 11, 'example.invalid', 'selector-a', 'pass', NULL),
          ('default', 12, 'example.invalid', 'selector-a', 'temperror', NULL)
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );

      await expect(
        repository.listSelectorPassRateBuckets("default", {
          policyDomain: "example.invalid",
          startEpoch: 1_787_000_000,
          endEpoch: 1_787_200_000,
        }),
      ).resolves.toEqual([
        {
          tenantId: "default",
          selector: "selector-a",
          sourceIp: "192.0.2.45",
          bucketDate: "2026-08-19",
          firstSeen: 1_787_011_200,
          lastSeen: 1_787_097_600,
          passMessages: 40,
          totalMessages: 40,
          inclusionOrigin: "unassessed",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("counts a repeated selector result for one message row once", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_auth_dkim (
          tenant_id, dmarc_row_id, domain, selector, result, human_result
        ) VALUES
          ('default', 11, 'example.invalid', 'selector-a', 'pass', NULL),
          ('default', 11, 'example.invalid', 'selector-a', 'pass', NULL)
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );

      const buckets = await repository.listSelectorPassRateBuckets("default", {
        policyDomain: "example.invalid",
        startEpoch: 1_787_000_000,
        endEpoch: 1_787_200_000,
      });

      expect(buckets).toMatchObject([
        { selector: "selector-a", passMessages: 40, totalMessages: 40 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("returns only provable aligned outcomes for the compliance trend", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
        ) VALUES
          (13, 'default', 7, '192.0.2.46', 30, 'none', 'unknown', 'pass',
           'example.invalid', 'bounce.invalid', NULL),
          (14, 'default', 7, '192.0.2.47', 20, 'reject', 'fail', 'fail',
           'example.invalid', 'bounce.invalid', NULL),
          (15, 'default', 7, '192.0.2.48', 50, 'none', 'unknown', 'unknown',
           'example.invalid', 'bounce.invalid', NULL)
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );

      await expect(
        repository.listComplianceTrendRows("default", {
          policyDomain: "example.invalid",
          startEpoch: 1_787_000_000,
          endEpoch: 1_787_200_000,
        }),
      ).resolves.toEqual([
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "fail",
          policyEvaluatedSpf: "fail",
          messageCount: 20,
          sampleInterval: 1,
          inclusionOrigin: "unassessed",
        },
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "pass",
          policyEvaluatedSpf: "pass",
          messageCount: 70,
          sampleInterval: 1,
          inclusionOrigin: "unassessed",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("excludes reports with an effective exclude disposition from analytics", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_org, reporter_email,
          external_report_id, policy_domain, period_start, period_end,
          r2_key, schema_generation, received_at, record_count,
          authenticity_confidence_score, authenticity_flagged,
          authenticity_excluded_by_default, authenticity_effective_disposition
        ) VALUES (
          8, 'default', 'dmarc-aggregate', 'Untrusted Receiver',
          'reports@untrusted.example.invalid', 'report-8', 'example.invalid',
          1787011200, 1787097600, 'raw/excluded.xml', 'v1',
          '2026-08-18T00:00:00.000Z', 1, 0, 1, 1, 'exclude'
        );
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
        ) VALUES (
          16, 'default', 8, '192.0.2.99', 100, 'reject', 'fail', 'fail',
          'example.invalid', 'bounce.invalid', NULL
        );
        INSERT INTO dmarc_auth_dkim (
          tenant_id, dmarc_row_id, domain, selector, result, human_result
        ) VALUES
          ('default', 11, 'example.invalid', 'selector-a', 'pass', NULL),
          ('default', 16, 'example.invalid', 'selector-excluded', 'fail', NULL);
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );
      const range = {
        policyDomain: "example.invalid",
        startEpoch: 1_787_000_000,
        endEpoch: 1_787_200_000,
      };

      await expect(repository.listSelectorPassRateBuckets("default", range)).resolves.toMatchObject(
        [{ selector: "selector-a", passMessages: 40, totalMessages: 40 }],
      );
      await expect(repository.listComplianceTrendRows("default", range)).resolves.toEqual([
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "pass",
          policyEvaluatedSpf: "pass",
          messageCount: 40,
          sampleInterval: 1,
          inclusionOrigin: "unassessed",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("bounds oversized stored message counts in selector pass-rate buckets and compliance trend rows", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
        ) VALUES
          (21, 'default', 7, '192.0.2.50', 9223372036854775807, 'none', 'pass', 'pass',
           'example.invalid', 'bounce.invalid', NULL),
          (22, 'default', 7, '192.0.2.50', 9223372036854775807, 'none', 'pass', 'pass',
           'example.invalid', 'bounce.invalid', NULL),
          (23, 'default', 7, '192.0.2.51', 15, 'reject', 'fail', 'fail',
           'example.invalid', 'bounce.invalid', NULL);
        INSERT INTO dmarc_auth_dkim (
          tenant_id, dmarc_row_id, domain, selector, result, human_result
        ) VALUES
          ('default', 21, 'example.invalid', 'selector-large', 'pass', NULL),
          ('default', 22, 'example.invalid', 'selector-large', 'pass', NULL),
          ('default', 11, 'example.invalid', 'selector-normal', 'pass', NULL);
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );
      const range = {
        policyDomain: "example.invalid",
        startEpoch: 1_787_000_000,
        endEpoch: 1_787_200_000,
      };

      const buckets = await repository.listSelectorPassRateBuckets("default", range);
      expect(buckets).toEqual([
        expect.objectContaining({
          selector: "selector-large",
          passMessages: Number.MAX_SAFE_INTEGER,
          totalMessages: Number.MAX_SAFE_INTEGER,
        }),
        expect.objectContaining({
          selector: "selector-normal",
          passMessages: 40,
          totalMessages: 40,
        }),
      ]);

      const trend = await repository.listComplianceTrendRows("default", range);
      expect(trend).toEqual([
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "fail",
          policyEvaluatedSpf: "fail",
          messageCount: 15,
          sampleInterval: 1,
          inclusionOrigin: "unassessed",
        },
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "pass",
          policyEvaluatedSpf: "pass",
          messageCount: Number.MAX_SAFE_INTEGER,
          sampleInterval: 1,
          inclusionOrigin: "unassessed",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("preserves selector pass-rate proportions when a bucket exceeds MAX_SAFE_INTEGER", async () => {
    const sqlite = migratedDatabase();
    try {
      seedAssessmentRows(sqlite);
      sqlite.exec(`
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
        ) VALUES
          (31, 'default', 7, '192.0.2.60', 9007199254740991, 'none', 'pass', 'pass',
           'example.invalid', 'bounce.invalid', NULL),
          (32, 'default', 7, '192.0.2.60', 9007199254740991, 'reject', 'fail', 'fail',
           'example.invalid', 'bounce.invalid', NULL);
        INSERT INTO dmarc_auth_dkim (
          tenant_id, dmarc_row_id, domain, selector, result, human_result
        ) VALUES
          ('default', 31, 'example.invalid', 'selector-half', 'pass', NULL),
          ('default', 32, 'example.invalid', 'selector-half', 'fail', NULL);
      `);
      const repository = createAssessmentFeatureRepository(
        assessmentRepository([]),
        sqliteTenantDatabase(sqlite),
      );
      const range = {
        policyDomain: "example.invalid",
        startEpoch: 1_787_000_000,
        endEpoch: 1_787_200_000,
      };

      const buckets = await repository.listSelectorPassRateBuckets("default", range);
      expect(buckets).toEqual([
        expect.objectContaining({
          selector: "selector-half",
          passMessages: Math.round(Number.MAX_SAFE_INTEGER / 2),
          totalMessages: Number.MAX_SAFE_INTEGER,
        }),
      ]);

      const health = projectSelectorHealth("example.invalid", buckets);
      expect(health.selectors).toEqual([
        expect.objectContaining({
          selector: "selector-half",
          passMessages: Math.round(Number.MAX_SAFE_INTEGER / 2),
          totalMessages: Number.MAX_SAFE_INTEGER,
          passRate: 50,
          passRateHistory: [
            {
              date: "2026-08-19",
              passMessages: Math.round(Number.MAX_SAFE_INTEGER / 2),
              totalMessages: Number.MAX_SAFE_INTEGER,
              passRate: 50,
            },
          ],
        }),
      ]);
    } finally {
      sqlite.close();
    }
  });
});

function assessmentRepository(calls: unknown[][]): ApiAssessmentRepository {
  return {
    listAssessmentRuns(tenantId, query) {
      calls.push(["list", tenantId, query.policyDomain, query.limit]);
      return Promise.resolve([]);
    },
    findAssessmentRun(tenantId, runId) {
      calls.push(["find", tenantId, runId]);
      return Promise.resolve(null as ApiAssessmentRun | null);
    },
  };
}

function database(captures: CapturedQuery[]): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          throw new Error("Unexpected first() call");
        },
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [] });
        },
        run() {
          throw new Error("Unexpected run() call");
        },
      };
      return statement;
    },
  };
}

function seedAssessmentRows(sqlite: DatabaseSync): void {
  sqlite.exec(`
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end,
      r2_key, schema_generation, received_at, record_count
    ) VALUES (
      7, 'default', 'dmarc-aggregate', 'Example Receiver',
      'receiver@example.invalid', 'report-7', 'example.invalid',
      1787011200, 1787097600, 'raw/example.xml', 'v1',
      '2026-08-18T00:00:00.000Z', 2
    );
    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
    ) VALUES
      (11, 'default', 7, '192.0.2.45', 40, 'none', 'pass', 'fail',
       'example.invalid', 'bounce.invalid', NULL),
      (12, 'default', 7, '192.0.2.45', 60, 'none', 'temperror', 'fail',
       'example.invalid', 'bounce.invalid', NULL)
  `);
}

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null);
        },
        all() {
          return Promise.resolve({
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)),
          });
        },
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...sqliteBindings(bindings)));
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): (string | number | bigint | null)[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new Error("test database received a non-SQL binding");
  });
}
