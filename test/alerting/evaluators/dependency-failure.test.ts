import { describe, expect, it, vi } from "vitest";

import { createDependencyFailureEvaluator } from "../../../src/alerting/evaluators/dependency-failure";

describe("dependency failure evaluator", () => {
  it("does not emit an alert when the scheduled observation has no transition", async () => {
    const listTransitionFailures = vi.fn(async () => []);
    const evaluator = createDependencyFailureEvaluator({
      replace: async () => undefined,
      list: async () => [],
      listTransitionFailures,
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
    expect(listTransitionFailures).toHaveBeenCalledWith("tenant-test", "example.invalid");
  });

  it("emits one durable alert key for a hard-failure transition, not a transient outage", async () => {
    const evaluator = createDependencyFailureEvaluator({
      replace: async () => undefined,
      list: async () => [],
      listTransitionFailures: async () => [
        {
          policyDomain: "example.invalid",
          kind: "spf-include",
          dependency: "include.example.invalid",
          status: "hard-failure",
          previousStatus: "healthy",
          detail: "No SPF record was published at the referenced target.",
          checkedAt: "2026-08-24T12:00:00.000Z",
          stateChangedAt: "2026-08-24T12:00:00.000Z",
        },
      ],
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      eventType: "dependency-failure",
      value: 1,
      severity: "warn",
      detail: expect.stringContaining("confirmed failures"),
      eventKey:
        "dependency-failure:example.invalid:spf-include:include.example.invalid:2026-08-24T12:00:00.000Z",
    });
  });

  it("rejects a domain-scoped evaluation for a different rule subject", async () => {
    const listTransitionFailures = vi.fn(async () => []);
    const evaluator = createDependencyFailureEvaluator({
      replace: async () => undefined,
      list: async () => [],
      listTransitionFailures,
    });

    await expect(evaluator.evaluate(context({ subjectDomain: "other.invalid" }))).rejects.toThrow(
      "does not match its evaluation domain",
    );
    expect(listTransitionFailures).not.toHaveBeenCalled();
  });

  it("distinguishes a transient transition that remained unreachable after retry", async () => {
    const evaluator = createDependencyFailureEvaluator({
      replace: async () => undefined,
      list: async () => [],
      listTransitionFailures: async () => [
        {
          policyDomain: "example.invalid",
          kind: "mta-sts-policy",
          dependency: "mta-sts.example.invalid",
          status: "transient-unreachable",
          previousStatus: "healthy",
          detail: "The MTA-STS policy endpoint was temporarily unreachable.",
          checkedAt: "2026-08-24T12:00:00.000Z",
          stateChangedAt: "2026-08-24T12:00:00.000Z",
        },
      ],
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      severity: "info",
      detail: expect.stringContaining("temporarily unreachable after retry"),
    });
  });

  it("changes the event key when another dependency transitions", async () => {
    const first = failure("include-a.example.invalid", "2026-08-24T12:00:00.000Z");
    const second = failure("include-b.example.invalid", "2026-08-24T13:00:00.000Z");
    let failures = [first];
    const evaluator = createDependencyFailureEvaluator({
      replace: async () => undefined,
      list: async () => [],
      listTransitionFailures: async () => failures,
    });

    const original = await evaluator.evaluate(context());
    failures = [first, second];
    const expanded = await evaluator.evaluate(context());

    expect(expanded?.eventKey).not.toBe(original?.eventKey);
    expect(expanded?.eventKey).toContain("include-b.example.invalid");
  });
});

function failure(dependency: string, stateChangedAt: string) {
  return {
    policyDomain: "example.invalid",
    kind: "spf-include" as const,
    dependency,
    status: "hard-failure" as const,
    previousStatus: "healthy" as const,
    detail: "No SPF record was published at the referenced target.",
    checkedAt: stateChangedAt,
    stateChangedAt,
  };
}

function context(overrides: { readonly subjectDomain?: string } = {}) {
  const config = {
    configVersion: 1 as const,
    delivery: "digest" as const,
    scope: ["example.invalid"],
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 3600,
    dedupeWindowSeconds: 86400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  };
  return {
    tenantId: "tenant-test",
    policyDomain: "example.invalid",
    config,
    rule: {
      ruleId: 1,
      ruleType: "dependency-failure",
      subjectDomain: overrides.subjectDomain ?? "example.invalid",
      enabled: false,
      severity: "warn" as const,
      config,
    },
    now: new Date("2026-08-24T12:00:00.000Z"),
  };
}
