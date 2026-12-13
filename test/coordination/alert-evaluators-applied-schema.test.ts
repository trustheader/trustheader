import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { AlertRuleEvaluationContext } from "../../src/alerting/evaluation";
import { createD1ComplianceRegressionProvider } from "../../src/alerting/evaluators/compliance-regression";
import { createD1DnsDriftProvider } from "../../src/alerting/evaluators/dns-drift";
import { createD1FailureSpikeProvider } from "../../src/alerting/evaluators/failure-spike";
import { createD1IngestHealthVolumeProvider } from "../../src/alerting/evaluators/ingest-health";
import { createD1NewSenderProvider } from "../../src/alerting/evaluators/new-sender";
import { createD1PipelineQuietProvider } from "../../src/alerting/evaluators/pipeline-quiet";
import { createD1TriageDatabase } from "../../src/storage/triage";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  await applyD1Migrations(required(env.DB), env.TEST_MIGRATIONS);
});

describe("alert evaluator providers against the applied schema", () => {
  it("executes every mounted provider query without relying on mock SQL", async () => {
    const tenantId = "tenant-evaluator-schema";
    const policyDomain = "example.invalid";
    const now = new Date("2026-08-19T12:00:00.000Z");

    await expect(
      createD1IngestHealthVolumeProvider(createD1TriageDatabase(required(env.DB))).measure({
        tenantId,
        baselineStartsAt: "2026-08-11T12:00:00.000Z",
        comparisonStartsAt: "2026-08-18T12:00:00.000Z",
        endsAt: now.toISOString(),
      }),
    ).resolves.toEqual({ baselineCount: 0, comparisonCount: 0 });

    await expect(
      createD1PipelineQuietProvider(required(env.DB)).load(tenantId),
    ).resolves.toBeNull();

    await expect(
      createD1NewSenderProvider(required(env.DB)).load(
        evaluationContext(tenantId, policyDomain, now),
      ),
    ).resolves.toBeNull();

    await expect(
      createD1ComplianceRegressionProvider(required(env.DB)).load(tenantId, policyDomain, {
        baselineStartEpoch: 1_785_801_600,
        comparisonStartEpoch: 1_787_011_200,
        endEpoch: 1_787_097_600,
      }),
    ).resolves.toEqual({
      baseline: null,
      comparison: null,
      previousAssessmentScore: null,
      currentAssessmentScore: null,
      responsibleSources: [],
      responsibleFindings: [],
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });

    await expect(
      createD1DnsDriftProvider(required(env.DB)).loadConsecutiveSnapshots(tenantId, policyDomain),
    ).resolves.toBeNull();

    await expect(
      createD1FailureSpikeProvider(required(env.DB)).load(tenantId, policyDomain, {
        baselineStart: new Date("2026-08-04T12:00:00.000Z"),
        comparisonStart: new Date("2026-08-18T12:00:00.000Z"),
        comparisonEnd: now,
      }),
    ).resolves.toEqual({
      baseline: [],
      comparison: null,
      responsibleSources: [],
      tlsFailures: [],
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });
  });
});

function evaluationContext(
  tenantId: string,
  policyDomain: string,
  now: Date,
): AlertRuleEvaluationContext {
  const config = {
    configVersion: 1 as const,
    delivery: "immediate" as const,
    scope: "all" as const,
    channelIds: ["primary"],
    threshold: 5,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  };
  return {
    tenantId,
    policyDomain,
    now,
    config,
    rule: {
      ruleId: 17,
      ruleType: "new-sender",
      enabled: true,
      severity: "warn",
      config,
    },
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}

it("reads only the latest assessment in scope for MX and SPF alerts", async () => {
  const { createAssessmentAlertEvaluators } = await import(
    "../../src/alerting/evaluators/assessment"
  );
  const db = required(env.DB);
  const domain = "budget.invalid";
  const at = "2026-08-19T00:00:00.000Z";
  const context = evaluationContext("default", domain, new Date(at));
  const evaluators = createAssessmentAlertEvaluators(db);
  const evaluate = async () =>
    Promise.all(
      evaluators.map((e) =>
        e.evaluate({
          ...context,
          rule: { ...context.rule, ruleType: e.ruleType, subjectDomain: domain },
        }),
      ),
    );
  expect(await evaluate()).toEqual([null, null, null]);
  for (const count of [9, 10, 11, 2]) {
    const run = await db
      .prepare(
        "INSERT INTO assessment_run(tenant_id,domain,started_at,finished_at,kind,outcome,mx_expiries) VALUES ('default',?,?,?,'assessment','complete',?)",
      )
      .bind(domain, at, at, count === 10 ? '{"mx.invalid":"2026-08-26T00:00:00.000Z"}' : null)
      .run();
    await db
      .prepare(
        "INSERT INTO assessment_finding(tenant_id,assessment_run_id,check_id,status,severity,observed) VALUES ('default',?,'spf-lookup-count',?,'warn',?)",
      )
      .bind(run.meta.last_row_id, count > 10 ? "fail" : "pass", count + " lookup terms")
      .run();
    const [, mx, spf] = await evaluate();
    if (count === 10)
      expect(mx).toMatchObject({ eventType: "mx-tls-expiry", severity: "critical" });
    else expect(mx).toBeNull();
    if (count >= 10)
      expect(spf).toMatchObject({
        eventType: "spf-budget-exhausted",
        value: count,
        severity: count > 10 ? "critical" : "warn",
      });
    else expect(spf).toBeNull();
  }
});
