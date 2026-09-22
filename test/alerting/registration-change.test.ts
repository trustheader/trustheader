import { describe, expect, it } from "vitest";
import { createRegistrationChangeEvaluator } from "../../src/alerting/evaluators/registration-change";

describe("registration change evaluator", () => {
  const evaluate = createRegistrationChangeEvaluator({
    load: async () => ({
      observedAt: "2026-08-24T00:00:00Z",
      expiresAt: "2026-08-25T00:00:00Z",
      changedFields: ["lock-codes", "nameservers"],
    }),
  });
  it("returns an expiry signal with a stable expiry key", async () => {
    await expect(evaluate.evaluate(context())).resolves.toMatchObject({
      eventType: "registration-expiry-approaching",
      eventKey: "registration-expiry:example.invalid:2026-08-25T00:00:00Z",
    });
  });

  it("does not alert for an initial observation without a registration transition", async () => {
    const evaluator = createRegistrationChangeEvaluator({
      load: async () => ({
        observedAt: "2026-08-26T12:00:00Z",
        expiresAt: "2035-01-01T00:00:00Z",
        changedFields: ["initial-observation"],
      }),
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("emits a registration-change event for a non-expiry field transition", async () => {
    const evaluator = createRegistrationChangeEvaluator({
      load: async () => ({
        observedAt: "2026-08-26T12:00:00Z",
        expiresAt: "2035-01-01T00:00:00Z",
        changedFields: ["lock-codes", "nameservers", "registrant-handle"],
      }),
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      eventType: "registration-change",
      eventKey: "registration-change:example.invalid:2026-08-26T12:00:00Z",
      detail: JSON.stringify({
        observedAt: "2026-08-26T12:00:00Z",
        expiresAt: "2035-01-01T00:00:00Z",
        changedFields: ["lock-codes", "nameservers", "registrant-handle"],
        expiryWarningDays: 30,
      }),
    });
  });
});
function context() {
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
    parameters: { expiryWarningDays: 30 },
  };
  return {
    tenantId: "tenant-test",
    policyDomain: "example.invalid",
    rule: {
      ruleId: 1,
      ruleType: "registration-change",
      subjectDomain: "example.invalid",
      enabled: false,
      severity: "warn" as const,
      config,
    },
    config,
    now: new Date("2026-08-24T00:00:00Z"),
  };
}
