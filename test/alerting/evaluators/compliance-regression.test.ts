import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import type { AlertRuleRecord } from "../../../src/alerting/repository";
import {
  COMPLIANCE_REGRESSION_DEFAULTS,
  createComplianceRegressionEvaluator,
  createD1ComplianceRegressionProvider,
  type ComplianceRegressionData,
  type ComplianceRegressionProvider,
} from "../../../src/alerting/evaluators/compliance-regression";
import { migratedDatabase } from "../../support/migrated-database";

const now = new Date("2026-08-19T10:30:00.000Z");

describe("compliance regression evaluator", () => {
  it("detects a volume-significant aligned-pass regression and names its sources", async () => {
    const evaluator = createComplianceRegressionEvaluator(
      provider({
        baseline: period([["receiver-a", 950, 1_000]]),
        comparison: period([["receiver-a", 700, 1_000]]),
        responsibleSources: ["192.0.2.44"],
      }),
    );

    const result = await evaluator.evaluate(context());

    expect(result).toMatchObject({
      value: 25,
      eventType: "aligned-pass-rate-regression",
      severity: "critical",
    });
    expect(JSON.parse(result?.detail ?? "{}")).toEqual({
      baselineAlignedPercent: 95,
      comparisonAlignedPercent: 70,
      reporterCoverageChanged: false,
      reportInclusion: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
        operatorIncludedNotAuthentic:
          "Operator-included reports are review decisions, not authentic receipt verdicts.",
      },
      responsibleSources: ["192.0.2.44"],
    });
  });

  it("detects an assessment-score regression and names its findings", async () => {
    const evaluator = createComplianceRegressionEvaluator(
      provider({
        previousAssessmentScore: 94,
        currentAssessmentScore: 79,
        responsibleFindings: ["dmarc-policy", "dkim-key-strength"],
      }),
    );

    const result = await evaluator.evaluate(context());

    expect(result).toMatchObject({
      value: 15,
      eventType: "assessment-score-regression",
      severity: "critical",
    });
    expect(JSON.parse(result?.detail ?? "{}")).toEqual({
      previousScore: 94,
      currentScore: 79,
      responsibleFindings: ["dmarc-policy", "dkim-key-strength"],
      reportInclusion: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
        operatorIncludedNotAuthentic:
          "Operator-included reports are review decisions, not authentic receipt verdicts.",
      },
    });
  });

  it("ignores a large percentage change when the message volume is noise", async () => {
    const evaluator = createComplianceRegressionEvaluator(
      provider({
        baseline: period([["receiver-a", 9, 10]]),
        comparison: period([["receiver-a", 1, 10]]),
      }),
    );

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("does not turn a quiet reporter into a compliance regression", async () => {
    const evaluator = createComplianceRegressionEvaluator(
      provider({
        baseline: period([
          ["steady", 900, 1_000],
          ["quiet", 1_000, 1_000],
        ]),
        comparison: period([["steady", 900, 1_000]]),
      }),
    );

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("does not alert without both sides of the baseline", async () => {
    const evaluator = createComplianceRegressionEvaluator(
      provider({ comparison: period([["receiver-a", 100, 1_000]]) }),
    );

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("uses current UTC evaluation time without midnight truncation and documented defaults", async () => {
    const load = vi.fn<ComplianceRegressionProvider["load"]>(() => Promise.resolve(data()));
    const evaluator = createComplianceRegressionEvaluator({ load });

    await evaluator.evaluate(context());

    const expectedEndEpoch = Math.floor(now.getTime() / 1_000);
    expect(COMPLIANCE_REGRESSION_DEFAULTS).toEqual({
      baselineWindowDays: 14,
      comparisonWindowDays: 1,
      minimumDropPercentagePoints: 10,
      minimumComparedMessages: 100,
    });
    expect(load).toHaveBeenCalledWith("tenant-a", "example.invalid", {
      baselineStartEpoch: expectedEndEpoch - 15 * 86_400,
      comparisonStartEpoch: expectedEndEpoch - 86_400,
      endEpoch: expectedEndEpoch,
    });
  });

  it("honours rule window and significance parameters", async () => {
    const load = vi.fn<ComplianceRegressionProvider["load"]>(() =>
      Promise.resolve(
        data({
          baseline: period([["receiver-a", 180, 200]]),
          comparison: period([["receiver-a", 140, 200]]),
        }),
      ),
    );
    const evaluator = createComplianceRegressionEvaluator({ load });

    const result = await evaluator.evaluate(
      context({
        baselineWindowDays: 7,
        comparisonWindowDays: 2,
        parameters: {
          minimumDropPercentagePoints: 15,
          minimumComparedMessages: 20,
        },
      }),
    );

    const expectedEndEpoch = Math.floor(now.getTime() / 1_000);
    expect(result).toMatchObject({
      value: 20,
      eventType: "aligned-pass-rate-regression",
    });
    expect(load).toHaveBeenCalledWith("tenant-a", "example.invalid", {
      baselineStartEpoch: expectedEndEpoch - 9 * 86_400,
      comparisonStartEpoch: expectedEndEpoch - 2 * 86_400,
      endEpoch: expectedEndEpoch,
    });
  });
});

describe("D1 compliance regression provider", () => {
  it("binds tenant and domain on every read and maps existing D1 shapes", async () => {
    const captures: CapturedQuery[] = [];
    const provider = createD1ComplianceRegressionProvider(
      database(captures, {
        reporters: [
          {
            tenant_id: "tenant-a",
            period_kind: "baseline",
            reporter_key: "receiver-a",
            aligned_messages: 90,
            evaluated_messages: 100,
          },
          {
            tenant_id: "tenant-a",
            period_kind: "comparison",
            reporter_key: "receiver-a",
            aligned_messages: 70,
            evaluated_messages: 100,
          },
        ],
        sources: [{ tenant_id: "tenant-a", source_ip: "192.0.2.44" }],
        assessments: [
          { tenant_id: "tenant-a", id: 12, score: 75 },
          { tenant_id: "tenant-a", id: 11, score: 90 },
        ],
        findings: [{ tenant_id: "tenant-a", check_id: "dmarc-policy" }],
      }),
    );

    await expect(
      provider.load("tenant-a", "example.invalid", {
        baselineStartEpoch: 100,
        comparisonStartEpoch: 200,
        endEpoch: 300,
      }),
    ).resolves.toEqual({
      baseline: period([["receiver-a", 90, 100]]),
      comparison: period([["receiver-a", 70, 100]]),
      previousAssessmentScore: 90,
      currentAssessmentScore: 75,
      responsibleSources: ["192.0.2.44"],
      responsibleFindings: ["dmarc-policy"],
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });
    expect(captures).toHaveLength(4);
    for (const capture of captures) {
      expect(capture.sql).toMatch(/tenant_id\s*=\s*\?/u);
      expect(capture.bindings[0]).toBe("tenant-a");
      expect(capture.bindings[1]).toBe("example.invalid");
    }
    // Findings query is bounded to the same comparison window as assessments.
    expect(captures[3]?.bindings).toEqual(["tenant-a", "example.invalid", 200, 300]);
  });

  it("rejects a storage row that crosses the tenant boundary", async () => {
    const provider = createD1ComplianceRegressionProvider(
      database([], {
        reporters: [
          {
            tenant_id: "tenant-b",
            period_kind: "baseline",
            reporter_key: "receiver-a",
            aligned_messages: 90,
            evaluated_messages: 100,
          },
        ],
        sources: [],
        assessments: [],
        findings: [],
      }),
    );

    await expect(
      provider.load("tenant-a", "example.invalid", {
        baselineStartEpoch: 100,
        comparisonStartEpoch: 200,
        endEpoch: 300,
      }),
    ).rejects.toThrow("tenant boundary");
  });

  it("bounds oversized stored message counts while preserving compliance regression ratios", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");

      const endEpoch = Math.floor(now.getTime() / 1_000);
      const comparisonStartEpoch = endEpoch - 86_400;
      const baselinePeriodEnd = comparisonStartEpoch - 3_600;
      const comparisonPeriodEnd = endEpoch - 3_600;

      const insertReport = sqlite.prepare(
        `INSERT INTO report (
           id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end,
           r2_key, schema_generation, received_at, record_count,
           authenticity_confidence_score, authenticity_flagged,
           authenticity_excluded_by_default, authenticity_effective_disposition
         ) VALUES (?, 'tenant-a', 'dmarc-aggregate', ?, ?, ?, 'example.invalid',
           ?, ?, ?, 'rfc9990', ?, 2, ?, ?, ?, ?)`,
      );
      insertReport.run(
        1,
        "Receiver A",
        "reports@receiver-a.example.invalid",
        "baseline-a",
        baselinePeriodEnd - 3_600,
        baselinePeriodEnd,
        "raw/baseline-a.xml",
        "2026-08-17T10:00:00.000Z",
        100,
        0,
        0,
        "include",
      );
      insertReport.run(
        2,
        "Receiver A",
        "reports@receiver-a.example.invalid",
        "comparison-a",
        comparisonPeriodEnd - 3_600,
        comparisonPeriodEnd,
        "raw/comparison-a.xml",
        "2026-08-19T09:00:00.000Z",
        100,
        0,
        0,
        "include",
      );
      insertReport.run(
        3,
        "Receiver B",
        "reports@receiver-b.example.invalid",
        "baseline-b",
        baselinePeriodEnd - 3_600,
        baselinePeriodEnd,
        "raw/baseline-b.xml",
        "2026-08-17T10:00:00.000Z",
        null,
        null,
        null,
        null,
      );
      insertReport.run(
        4,
        "Receiver B",
        "reports@receiver-b.example.invalid",
        "comparison-b",
        comparisonPeriodEnd - 3_600,
        comparisonPeriodEnd,
        "raw/comparison-b.xml",
        "2026-08-19T09:00:00.000Z",
        null,
        null,
        null,
        null,
      );

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', ?, ?, ?, 'none', ?, ?, 'example.invalid')`,
      );
      // Baseline Receiver A: 100% aligned with sum exceeding 2^63 - 1.
      insertRow.run(1, "192.0.2.10", 9_223_372_036_854_775_807n, "pass", "pass");
      insertRow.run(1, "192.0.2.11", 9_223_372_036_854_775_807n, "pass", "pass");
      // Comparison Receiver A: 50% aligned with both aligned and failed sums exceeding 2^63 - 1.
      insertRow.run(2, "192.0.2.10", 9_223_372_036_854_775_807n, "pass", "pass");
      insertRow.run(2, "192.0.2.11", 9_223_372_036_854_775_807n, "pass", "pass");
      insertRow.run(2, "192.0.2.44", 9_223_372_036_854_775_807n, "fail", "fail");
      insertRow.run(2, "192.0.2.44", 9_223_372_036_854_775_807n, "fail", "fail");
      // Receiver B: large unassessed counts so cross-reporter JS addition also saturates safely.
      insertRow.run(3, "198.51.100.1", 6_000_000_000_000_000, "pass", "pass");
      insertRow.run(4, "198.51.100.1", 6_000_000_000_000_000, "pass", "pass");

      const d1Provider = createD1ComplianceRegressionProvider(sqliteTenantDatabase(sqlite));
      const loaded = await d1Provider.load("tenant-a", "example.invalid", {
        baselineStartEpoch: comparisonStartEpoch - 14 * 86_400,
        comparisonStartEpoch,
        endEpoch,
      });

      for (const reporter of [
        ...(loaded.baseline?.reporters ?? []),
        ...(loaded.comparison?.reporters ?? []),
      ]) {
        expect(Number.isSafeInteger(reporter.alignedMessages)).toBe(true);
        expect(Number.isSafeInteger(reporter.evaluatedMessages)).toBe(true);
        expect(reporter.alignedMessages).toBeLessThanOrEqual(reporter.evaluatedMessages);
      }
      expect(loaded.responsibleSources).toEqual(["192.0.2.44"]);
      expect(loaded.reportInclusionMessageCounts).toEqual({
        authenticallyIncluded: Number.MAX_SAFE_INTEGER,
        operatorIncluded: 0,
        unassessed: Number.MAX_SAFE_INTEGER,
      });

      const evaluator = createComplianceRegressionEvaluator(d1Provider);
      const signal = await evaluator.evaluate(context());
      expect(signal).toMatchObject({
        eventType: "aligned-pass-rate-regression",
        severity: "critical",
        value: 49.99,
      });
      expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
        baselineAlignedPercent: 100,
        comparisonAlignedPercent: 50.01,
        responsibleSources: ["192.0.2.44"],
        reportInclusion: {
          authenticallyIncluded: Number.MAX_SAFE_INTEGER,
          operatorIncluded: 0,
          unassessed: Number.MAX_SAFE_INTEGER,
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("does not let oversized baseline-only reporters scale down shared-reporter samples", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");

      const endEpoch = Math.floor(now.getTime() / 1_000);
      const comparisonStartEpoch = endEpoch - 86_400;
      const baselinePeriodEnd = comparisonStartEpoch - 3_600;
      const comparisonPeriodEnd = endEpoch - 3_600;

      const insertReport = sqlite.prepare(
        `INSERT INTO report (
           id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end,
           r2_key, schema_generation, received_at, record_count,
           authenticity_confidence_score, authenticity_flagged,
           authenticity_excluded_by_default, authenticity_effective_disposition
         ) VALUES (?, 'tenant-a', 'dmarc-aggregate', ?, ?, ?, 'example.invalid',
           ?, ?, ?, 'rfc9990', ?, 1, 100, 0, 0, 'include')`,
      );
      insertReport.run(
        1,
        "Shared Receiver",
        "reports@shared.example.invalid",
        "baseline-shared",
        baselinePeriodEnd - 3_600,
        baselinePeriodEnd,
        "raw/baseline-shared.xml",
        "2026-08-17T10:00:00.000Z",
      );
      insertReport.run(
        2,
        "Shared Receiver",
        "reports@shared.example.invalid",
        "comparison-shared",
        comparisonPeriodEnd - 3_600,
        comparisonPeriodEnd,
        "raw/comparison-shared.xml",
        "2026-08-19T09:00:00.000Z",
      );
      insertReport.run(
        3,
        "Baseline Only A",
        "reports@baseline-a.example.invalid",
        "baseline-only-a",
        baselinePeriodEnd - 3_600,
        baselinePeriodEnd,
        "raw/baseline-only-a.xml",
        "2026-08-17T10:00:00.000Z",
      );
      insertReport.run(
        4,
        "Baseline Only B",
        "reports@baseline-b.example.invalid",
        "baseline-only-b",
        baselinePeriodEnd - 3_600,
        baselinePeriodEnd,
        "raw/baseline-only-b.xml",
        "2026-08-17T10:00:00.000Z",
      );

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', ?, ?, ?, 'none', ?, ?, 'example.invalid')`,
      );
      insertRow.run(1, "192.0.2.20", 100, "pass", "pass");
      insertRow.run(2, "192.0.2.20", 100, "fail", "fail");
      insertRow.run(3, "198.51.100.10", 6_000_000_000_000_000, "pass", "pass");
      insertRow.run(4, "198.51.100.11", 6_000_000_000_000_000, "pass", "pass");

      const d1Provider = createD1ComplianceRegressionProvider(sqliteTenantDatabase(sqlite));
      const loaded = await d1Provider.load("tenant-a", "example.invalid", {
        baselineStartEpoch: comparisonStartEpoch - 14 * 86_400,
        comparisonStartEpoch,
        endEpoch,
      });

      expect(loaded.baseline?.reporters).toContainEqual({
        reporterKey: "Shared Receiver",
        alignedMessages: 100,
        evaluatedMessages: 100,
      });
      expect(loaded.comparison?.reporters).toEqual([
        {
          reporterKey: "Shared Receiver",
          alignedMessages: 0,
          evaluatedMessages: 100,
        },
      ]);

      const evaluator = createComplianceRegressionEvaluator(d1Provider);
      const signal = await evaluator.evaluate(context());
      expect(signal).toMatchObject({
        eventType: "aligned-pass-rate-regression",
        severity: "critical",
        value: 100,
      });
      expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
        baselineAlignedPercent: 100,
        comparisonAlignedPercent: 0,
        reporterCoverageChanged: true,
        responsibleSources: ["192.0.2.20"],
      });
    } finally {
      sqlite.close();
    }
  });
});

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

function sqliteBindings(values: readonly unknown[]): SQLInputValue[] {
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

function context(overrides: Partial<AlertRuleRecord["config"]> = {}) {
  const config: AlertRuleRecord["config"] = {
    configVersion: 1,
    delivery: "immediate",
    scope: "all",
    channelIds: ["primary"],
    threshold: 10,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 300,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
    ...overrides,
  };
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    rule: {
      ruleId: 17,
      ruleType: "compliance-posture-regression",
      enabled: true,
      severity: "critical" as const,
      config,
    },
    config,
    now,
  };
}

function provider(overrides: Partial<ComplianceRegressionData>) {
  return {
    load: () => Promise.resolve(data(overrides)),
  } satisfies ComplianceRegressionProvider;
}

function data(overrides: Partial<ComplianceRegressionData> = {}): ComplianceRegressionData {
  return {
    baseline: null,
    comparison: null,
    previousAssessmentScore: null,
    currentAssessmentScore: null,
    responsibleSources: [],
    responsibleFindings: [],
    ...overrides,
  };
}

function period(reporters: readonly (readonly [string, number, number])[]) {
  return {
    reporters: reporters.map(([reporterKey, alignedMessages, evaluatedMessages]) => ({
      reporterKey,
      alignedMessages,
      evaluatedMessages,
    })),
  };
}

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

function database(
  captures: CapturedQuery[],
  rows: Readonly<Record<string, readonly unknown[]>>,
): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const marker = /compliance-regression:(\w+)/u.exec(sql)?.[1] ?? "";
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({}),
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [...(rows[marker] ?? [])] });
        },
      };
      return statement;
    },
  };
}
