import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import type { AlertRuleEvaluationContext } from "../../src/alerting/evaluation";
import { createDependencyFailureEvaluator } from "../../src/alerting/evaluators/dependency-failure";
import { createD1DependencyStateStore } from "../../src/dns/dependencies";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  await applyD1Migrations(required(env.DB), env.TEST_MIGRATIONS);
});

describe("dependency transition against the applied schema", () => {
  it("records healthy-to-failure state, evaluates it once per tenant, and keeps tenants isolated", async () => {
    const database = required(env.DB);
    const tenantA = "tenant-dependency-transition-a";
    const tenantB = "tenant-dependency-transition-b";
    const policyDomain = "dependency-transition.invalid";
    const dependency = "declared-dependency.invalid";
    const healthyAt = "2026-08-28T01:00:00.000Z";
    const failedAt = "2026-08-28T05:00:00.000Z";

    await database
      .prepare("DELETE FROM dependency_state WHERE tenant_id IN (?, ?)")
      .bind(tenantA, tenantB)
      .run();
    await database.batch([
      database
        .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantA, "Dependency transition tenant A", healthyAt),
      database
        .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantB, "Dependency transition tenant B", healthyAt),
      database
        .prepare(
          `INSERT OR IGNORE INTO monitored_domain
             (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
           VALUES (?, ?, ?, 'central', ?, 1)`,
        )
        .bind(tenantA, policyDomain, healthyAt, "a".repeat(48)),
      database
        .prepare(
          `INSERT OR IGNORE INTO monitored_domain
             (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
           VALUES (?, ?, ?, 'central', ?, 1)`,
        )
        .bind(tenantB, policyDomain, healthyAt, "b".repeat(48)),
    ]);

    const store = createD1DependencyStateStore(database);
    const healthy = {
      policyDomain,
      kind: "spf-include" as const,
      dependency,
      status: "healthy" as const,
      detail: "The referenced SPF record was resolved.",
      checkedAt: healthyAt,
    };
    await store.replace(tenantA, policyDomain, [healthy]);
    await store.replace(tenantB, policyDomain, [healthy]);

    const failed = {
      ...healthy,
      status: "hard-failure" as const,
      detail: "No SPF record was published at the referenced target.",
      checkedAt: failedAt,
    };
    await store.replace(tenantA, policyDomain, [failed]);

    const transition = await store.listTransitionFailures(tenantA, policyDomain);
    expect(transition).toEqual([
      {
        policyDomain,
        kind: "spf-include",
        dependency,
        status: "hard-failure",
        previousStatus: "healthy",
        detail: failed.detail,
        checkedAt: failedAt,
        stateChangedAt: failedAt,
      },
    ]);
    await expect(store.listTransitionFailures(tenantB, policyDomain)).resolves.toEqual([]);

    const evaluator = createDependencyFailureEvaluator(store);
    await expect(evaluator.evaluate(context(tenantA, policyDomain, failedAt))).resolves.toEqual({
      value: 1,
      eventType: "dependency-failure",
      severity: "warn",
      eventKey: `dependency-failure:${policyDomain}:spf-include:${dependency}:${failedAt}`,
      detail: `1 dependency transition(s) are confirmed failures; spf-include ${dependency}: ${failed.detail}`,
    });
    await expect(evaluator.evaluate(context(tenantB, policyDomain, failedAt))).resolves.toBeNull();
  });

  it("does not turn an initial hard failure into a transition", async () => {
    const database = required(env.DB);
    const tenantId = "tenant-dependency-initial";
    const policyDomain = "dependency-initial.invalid";
    const checkedAt = "2026-08-28T05:00:00.000Z";

    await database.prepare("DELETE FROM dependency_state WHERE tenant_id = ?").bind(tenantId).run();
    await database
      .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Initial dependency tenant", checkedAt)
      .run();
    await database
      .prepare(
        `INSERT OR IGNORE INTO monitored_domain
           (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES (?, ?, ?, 'central', ?, 1)`,
      )
      .bind(tenantId, policyDomain, checkedAt, "c".repeat(48))
      .run();

    const store = createD1DependencyStateStore(database);
    await store.replace(tenantId, policyDomain, [
      {
        policyDomain,
        kind: "spf-include",
        dependency: "initial-dependency.invalid",
        status: "hard-failure",
        detail: "No SPF record was published at the referenced target.",
        checkedAt,
      },
    ]);

    await expect(store.listTransitionFailures(tenantId, policyDomain)).resolves.toEqual([]);
  });
});

function context(
  tenantId: string,
  policyDomain: string,
  checkedAt: string,
): AlertRuleEvaluationContext {
  const config = {
    configVersion: 1 as const,
    delivery: "immediate" as const,
    scope: [policyDomain],
    channelIds: [],
    threshold: 1,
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
    config,
    rule: {
      ruleId: 1,
      ruleType: "dependency-failure",
      subjectDomain: policyDomain,
      enabled: true,
      severity: "warn",
      config,
    },
    now: new Date(checkedAt),
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
