import { describe, expect, it, vi } from "vitest";
import type { AlertRuleEvaluationContext } from "../../../src/alerting/evaluation";
import {
  createD1NoReportProvider,
  createNoReportEvaluator,
  type NoReportObservation,
  type NoReportProvider,
} from "../../../src/alerting/evaluators/no-report";

describe("no-report evaluator", () => {
  it("uses parsed aggregate arrivals regardless of analytics authenticity disposition", async () => {
    const first = vi.fn((sql: string) =>
      Promise.resolve(
        /authenticity/i.test(sql)
          ? null
          : {
              is_active: 1,
              intentionally_non_sending: 0,
              report_expectation_started_at: "2026-08-20T00:00:00.000Z",
              matching_active_addresses: 1,
              all_active_addresses: 1,
              last_qualifying_received_at: "2026-08-23T00:00:00.000Z",
            },
      ),
    );
    const bind = vi.fn(() => ({ first: () => first(sql) }));
    let sql = "";
    const database = {
      prepare(query: string) {
        sql = query;
        return { bind };
      },
    } as unknown as D1Database;

    await expect(
      createD1NoReportProvider(database).load(evaluationContext(new Date())),
    ).resolves.toEqual({
      expectationStartedAt: "2026-08-20T00:00:00.000Z",
      lastQualifyingReceivedAt: "2026-08-23T00:00:00.000Z",
    });
    expect(sql).toContain("dmarc_aggregate_arrival");
    expect(sql).toContain("arrival.received_at >= domain.report_expectation_started_at");
    expect(sql).not.toMatch(/authenticity/i);
  });

  it("fires at the inclusive expected-interval boundary and leaves event-key construction to the engine", async () => {
    const provider = fixedObservation({
      expectationStartedAt: "2026-08-22T12:00:00.000Z",
      lastQualifyingReceivedAt: null,
    });
    const context = evaluationContext(new Date("2026-08-23T12:00:00.000Z"));

    await expect(createNoReportEvaluator(provider).evaluate(context)).resolves.toEqual({
      value: 1,
      eventType: "no-report",
      severity: "warn",
      detail: JSON.stringify({
        expectedReportIntervalSeconds: 86_400,
        expectationStartedAt: "2026-08-22T12:00:00.000Z",
        lastQualifyingReceivedAt: null,
      }),
    });
  });

  it("uses the later admitted receipt as the anchor", async () => {
    const provider = fixedObservation({
      expectationStartedAt: "2026-08-20T12:00:00.000Z",
      lastQualifyingReceivedAt: "2026-08-23T00:00:00.000Z",
    });

    await expect(
      createNoReportEvaluator(provider).evaluate(
        evaluationContext(new Date("2026-08-23T23:59:59.999Z")),
      ),
    ).resolves.toBeNull();
  });

  it("keeps inapplicable domains silent without converting them to a firing", async () => {
    await expect(
      createNoReportEvaluator({ load: () => Promise.resolve(null) }).evaluate(
        evaluationContext(new Date("2026-08-23T12:00:00.000Z")),
      ),
    ).resolves.toBeNull();
  });

  it("rejects invalid freshness timestamps instead of treating them as an absence", async () => {
    const provider = fixedObservation({
      expectationStartedAt: "not-a-timestamp",
      lastQualifyingReceivedAt: null,
    });

    await expect(
      createNoReportEvaluator(provider).evaluate(
        evaluationContext(new Date("2026-08-23T12:00:00.000Z")),
      ),
    ).rejects.toThrow("no-report observation timestamp is invalid");
  });

  it.each([0, 31_536_001, 1.5, "86400"])(
    "rejects invalid stored expected interval %s",
    async (expectedReportIntervalSeconds) => {
      const provider = fixedObservation({
        expectationStartedAt: "2026-08-20T12:00:00.000Z",
        lastQualifyingReceivedAt: null,
      });
      const context = evaluationContext(new Date("2026-08-23T12:00:00.000Z"), {
        expectedReportIntervalSeconds,
      });

      await expect(createNoReportEvaluator(provider).evaluate(context)).rejects.toThrow(
        "expectedReportIntervalSeconds must be a whole number from 1 through 31536000",
      );
      expect(provider.load).not.toHaveBeenCalled();
    },
  );

  it("falls back to DEFAULT_EXPECTED_REPORT_INTERVAL_SECONDS when expectedReportIntervalSeconds is omitted", async () => {
    const provider = fixedObservation({
      expectationStartedAt: "2026-08-22T12:00:00.000Z",
      lastQualifyingReceivedAt: null,
    });
    const base = evaluationContext(new Date("2026-08-23T12:00:00.000Z"));
    const contextWithoutInterval: AlertRuleEvaluationContext = {
      ...base,
      config: {
        ...base.config,
        parameters: { severity: "warn" },
      },
      rule: {
        ...base.rule,
        config: {
          ...base.rule.config,
          parameters: { severity: "warn" },
        },
      },
    };

    await expect(
      createNoReportEvaluator(provider).evaluate(contextWithoutInterval),
    ).resolves.toEqual({
      value: 1,
      eventType: "no-report",
      severity: "warn",
      detail: JSON.stringify({
        expectedReportIntervalSeconds: 86_400,
        expectationStartedAt: "2026-08-22T12:00:00.000Z",
        lastQualifyingReceivedAt: null,
      }),
    });
  });

  it("rejects a rule whose durable subject disagrees with the evaluated domain", async () => {
    const base = evaluationContext(new Date("2026-08-23T12:00:00.000Z"));
    const context = { ...base, rule: { ...base.rule, subjectDomain: "other.invalid" } };

    await expect(createNoReportEvaluator(fixedObservation(null)).evaluate(context)).rejects.toThrow(
      "no-report rule subject does not match its evaluation domain",
    );
  });
});

function fixedObservation(observation: NoReportObservation | null): NoReportProvider & {
  load: ReturnType<typeof vi.fn<NoReportProvider["load"]>>;
} {
  return { load: vi.fn(() => Promise.resolve(observation)) };
}

function evaluationContext(
  now: Date,
  parameters: Record<string, unknown> = {},
): AlertRuleEvaluationContext {
  const config = {
    configVersion: 1 as const,
    delivery: "digest" as const,
    scope: ["example.invalid"],
    channelIds: ["primary"],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {
      severity: "warn",
      expectedReportIntervalSeconds: 86_400,
      ...parameters,
    },
  };
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    now,
    config,
    rule: {
      ruleId: 17,
      ruleType: "no-report",
      subjectDomain: "example.invalid",
      enabled: true,
      severity: "warn",
      config,
    },
  };
}
