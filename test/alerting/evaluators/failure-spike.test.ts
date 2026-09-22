import { describe, expect, it } from "vitest";

import {
  createD1FailureSpikeProvider,
  createFailureSpikeEvaluator,
} from "../../../src/alerting/evaluators/failure-spike";
import type { TenantDatabase } from "../../../src/data/tenant";
import type { AlertRuleRecord } from "../../../src/alerting/repository";

const now = new Date("2026-08-19T12:00:00.000Z");

describe("failure-spike evaluator", () => {
  it("registers under the persisted alert rule type", () => {
    const evaluator = createFailureSpikeEvaluator({
      load: () =>
        Promise.resolve({
          baseline: [],
          comparison: null,
          tlsFailures: [],
          responsibleSources: [],
        }),
    });

    expect(evaluator.ruleType).toBe("failure-spike-delivery-health");
  });
  it("alerts on an authentication failure spike and names its sources", async () => {
    const evaluator = createFailureSpikeEvaluator({
      load: () =>
        Promise.resolve({
          baseline: Array.from({ length: 14 }, () => ({
            failedMessages: 10,
            evaluatedMessages: 1_000,
          })),
          comparison: { failedMessages: 200, evaluatedMessages: 1_000 },
          tlsFailures: [],
          responsibleSources: ["192.0.2.10"],
        }),
    });

    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      value: 19,
      eventType: "authentication-failure-spike",
      severity: "warn",
    });
    expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
      responsibleSources: ["192.0.2.10"],
    });
  });

  it("does not alert during baseline warm-up", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 6 }, () => ({
        failedMessages: 10,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 300, evaluatedMessages: 1_000 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("does not alert on low-volume statistical noise", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 0,
        evaluatedMessages: 5,
      })),
      comparison: { failedMessages: 3, evaluatedMessages: 5 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("adapts to a sustained higher normal failure rate", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 100,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 120, evaluatedMessages: 1_000 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("treats a reported certificate expiry as critical", async () => {
    const evaluator = evaluatorFor({
      baseline: [],
      comparison: null,
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 2,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: [],
    });

    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      eventType: "tls-certificate-expired",
      severity: "critical",
    });
    expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
      resultTypes: ["certificate-expired"],
      mxHosts: ["mx.example.invalid"],
    });
  });

  it("alerts with warning severity for other registered TLS failures", async () => {
    const evaluator = evaluatorFor({
      baseline: [],
      comparison: null,
      tlsFailures: [
        {
          resultType: "starttls-not-supported",
          failedSessions: 3,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: [],
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      value: 3,
      eventType: "tls-delivery-failure",
      severity: "warn",
    });
  });

  it("keeps tenant and domain predicates on every D1 read", async () => {
    const queries: { sql: string; values: readonly unknown[] }[] = [];
    const resultSets: unknown[][] = [
      [
        {
          tenant_id: "tenant-a",
          bucket_day: "2026-08-01",
          failed_messages: 1,
          evaluated_messages: 100,
        },
      ],
      [
        {
          tenant_id: "tenant-a",
          bucket_day: "2026-08-19",
          failed_messages: 20,
          evaluated_messages: 100,
        },
      ],
      [{ tenant_id: "tenant-a", source_ip: "192.0.2.10" }],
      [
        {
          tenant_id: "tenant-a",
          result_type: "certificate-expired",
          failed_sessions: 2,
          receiving_mx_hostname: "mx.example.invalid",
        },
      ],
      [{ tenant_id: "tenant-a", reporting_senders: 2 }],
    ];
    const database = fakeDatabase(queries, resultSets);

    const input = await createD1FailureSpikeProvider(database).load("tenant-a", "example.invalid", {
      baselineStart: new Date("2026-08-01T00:00:00.000Z"),
      comparisonStart: new Date("2026-08-19T00:00:00.000Z"),
      comparisonEnd: new Date("2026-08-20T00:00:00.000Z"),
    });

    expect(queries).toHaveLength(5);
    for (const query of queries) {
      expect(query.sql).toMatch(/tenant_id\s*=\s*\?/i);
      expect(query.sql).toMatch(/policy_domain\s*=\s*\?/i);
      expect(query.values.slice(0, 2)).toEqual(["tenant-a", "example.invalid"]);
    }
    expect(queries[4]?.sql).toMatch(/INNER JOIN tlsrpt_failure/iu);
    expect(queries[4]?.sql).toMatch(/failed_session_count\s*>\s*0/iu);
    expect(input).toEqual({
      baseline: [
        {
          failedMessages: 1,
          evaluatedMessages: 100,
          authenticallyIncludedMessages: 0,
          operatorIncludedMessages: 0,
          unassessedMessages: 0,
        },
      ],
      comparison: { failedMessages: 20, evaluatedMessages: 100 },
      responsibleSources: ["192.0.2.10"],
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 2,
          mxHost: "mx.example.invalid",
        },
      ],
      tlsReportingSenders: 2,
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });
  });

  it("rejects a D1 row from another tenant", async () => {
    const database = fakeDatabase(
      [],
      [
        [
          {
            tenant_id: "tenant-b",
            bucket_day: "2026-08-01",
            failed_messages: 1,
            evaluated_messages: 100,
          },
        ],
        [],
        [],
        [],
      ],
    );

    await expect(
      createD1FailureSpikeProvider(database).load("tenant-a", "example.invalid", {
        baselineStart: new Date("2026-08-01T00:00:00.000Z"),
        comparisonStart: new Date("2026-08-19T00:00:00.000Z"),
        comparisonEnd: new Date("2026-08-20T00:00:00.000Z"),
      }),
    ).rejects.toThrow("crossed its tenant boundary");
  });
});

function evaluatorFor(
  input: Awaited<ReturnType<Parameters<typeof createFailureSpikeEvaluator>[0]["load"]>>,
) {
  return createFailureSpikeEvaluator({ load: () => Promise.resolve(input) });
}

function fakeDatabase(
  queries: { sql: string; values: readonly unknown[] }[],
  resultSets: unknown[][],
): TenantDatabase {
  return {
    prepare(sql) {
      let values: readonly unknown[] = [];
      return {
        bind(...bound: unknown[]) {
          values = bound;
          return this;
        },
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({}),
        all() {
          queries.push({ sql, values });
          return Promise.resolve({ results: resultSets.shift() ?? [] });
        },
      };
    },
  };
}

function context(
  config: Partial<AlertRuleRecord["config"]> = {},
  tenantId = "tenant-a",
  policyDomain: string | null = "example.invalid",
) {
  const rule: AlertRuleRecord = {
    ruleId: 1,
    ruleType: "failure-spike-delivery-health",
    enabled: true,
    severity: "warn",
    config: {
      configVersion: 1,
      delivery: "immediate",
      scope: "all",
      channelIds: ["primary"],
      threshold: 1,
      evaluationIntervalSeconds: 3_600,
      dedupeWindowSeconds: 300,
      baselineWindowDays: 14,
      comparisonWindowDays: 1,
      suppressions: [],
      parameters: {},
      ...config,
    },
  };
  return { tenantId, policyDomain, rule, config: rule.config, now };
}
