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
});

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
