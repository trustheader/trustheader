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
