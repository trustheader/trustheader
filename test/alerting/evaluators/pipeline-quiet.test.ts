import { describe, expect, it, vi } from "vitest";

import type { AlertRuleEvaluationContext } from "../../../src/alerting/evaluation";
import {
  createD1PipelineQuietProvider,
  createPipelineQuietEvaluator,
} from "../../../src/alerting/evaluators/pipeline-quiet";

const now = new Date("2026-08-23T12:00:00.000Z");

describe("pipeline quiet evaluator", () => {
  it("fires at the earliest applicable domain deadline", async () => {
    const provider = {
      load: vi.fn(() =>
        Promise.resolve({
          applicableDomainCount: 4,
          quietSinceAt: "2026-08-16T12:00:00.000Z",
          lastSmtpReceivedAt: "2026-08-16T12:00:00.000Z",
          deadlineAt: now.toISOString(),
        }),
      ),
    };
    const evaluator = createPipelineQuietEvaluator(provider);

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      value: 1,
      eventType: "ingest-pipeline-quiet",
      severity: "critical",
    });
    expect(provider.load).toHaveBeenCalledWith("tenant-a");
  });

  it("stays silent before the deadline and when no domain is applicable", async () => {
    const provider = {
      load: vi
        .fn()
        .mockResolvedValueOnce({
          applicableDomainCount: 1,
          quietSinceAt: now.toISOString(),
          lastSmtpReceivedAt: null,
          deadlineAt: "2026-08-30T12:00:00.000Z",
        })
        .mockResolvedValueOnce(null),
    };
    const evaluator = createPipelineQuietEvaluator(provider);

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("falls back to expectation epochs and takes the minimum domain deadline", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const database = {
      prepare(sql: string) {
        const captured = { sql, params: [] as unknown[] };
        queries.push(captured);
        return {
          bind(...params: unknown[]) {
            captured.params = params;
            return this;
          },
          all() {
            return Promise.resolve({
              results: [
                {
                  report_expectation_started_at: "2026-08-18T00:00:00.000Z",
                  last_smtp_received_at: null,
                  expected_report_interval_seconds: 604_800,
                },
                {
                  report_expectation_started_at: "2026-08-17T00:00:00.000Z",
                  last_smtp_received_at: "2026-08-19T00:00:00.000Z",
                  expected_report_interval_seconds: 604_800,
                },
              ],
            });
          },
        };
      },
    } as unknown as D1Database;

    await expect(createD1PipelineQuietProvider(database).load("tenant-a")).resolves.toEqual({
      applicableDomainCount: 2,
      quietSinceAt: "2026-08-18T00:00:00.000Z",
      lastSmtpReceivedAt: "2026-08-19T00:00:00.000Z",
      deadlineAt: "2026-08-25T00:00:00.000Z",
    });
    expect(queries[0]?.params).toEqual(["tenant-a"]);
    expect(queries[0]?.sql).toContain("receipt.ingest_origin = 'smtp'");
    expect(queries[0]?.sql).toContain(
      "receipt.received_at >= domain.report_expectation_started_at",
    );
    expect(queries[0]?.sql).toContain("candidate.rule_type = 'no-report'");
  });

  it("rejects domain-scoped evaluation", async () => {
    const evaluator = createPipelineQuietEvaluator({ load: () => Promise.resolve(null) });
    await expect(
      evaluator.evaluate({ ...context(), policyDomain: "example.invalid" }),
    ).rejects.toThrow("must be tenant-wide");
  });
});

function context(): AlertRuleEvaluationContext {
  return {
    tenantId: "tenant-a",
    policyDomain: null,
    now,
    rule: {
      ruleId: 6,
      ruleType: "ingest-pipeline-quiet",
      enabled: true,
      severity: "critical",
      config: config(),
    },
    config: config(),
  };
}

function config(): AlertRuleEvaluationContext["config"] {
  return {
    configVersion: 1,
    delivery: "immediate",
    scope: "all",
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 3600,
    dedupeWindowSeconds: 86400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  };
}
