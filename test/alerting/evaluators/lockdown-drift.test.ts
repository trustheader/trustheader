import { describe, expect, it } from "vitest";

import { createLockdownDriftEvaluator } from "../../../src/alerting/evaluators/lockdown-drift";
import type { LockdownVerification } from "../../../src/api/modules/lockdown";

describe("lockdown drift evaluator", () => {
  it.each([
    ["record-drift", "lockdown-record-drift"],
    ["sending-observed", "lockdown-sending-observed"],
  ] as const)("emits a durable %s signal", async (status, eventType) => {
    const evaluator = createLockdownDriftEvaluator({
      load: async () => verification(status),
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      value: 1,
      eventType,
      eventKey: `lockdown-drift:example.invalid:${status}:2026-08-24T12:00:00.000Z`,
    });
  });

  it.each(["locked", "unverified"] as const)("does not alert for %s", async (status) => {
    const evaluator = createLockdownDriftEvaluator({ load: async () => verification(status) });
    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("rejects a rule evaluated against a different domain", async () => {
    const evaluator = createLockdownDriftEvaluator({ load: async () => verification("locked") });
    await expect(
      evaluator.evaluate({ ...context(), policyDomain: "other.invalid" }),
    ).rejects.toThrow(/subject/u);
  });
});

function verification(status: LockdownVerification["status"]): LockdownVerification {
  return {
    policyDomain: "example.invalid",
    status,
    checkedAt: "2026-08-24T13:00:00.000Z",
    stateChangedAt: "2026-08-24T12:00:00.000Z",
    observedMessageCount: status === "sending-observed" ? 1 : 0,
    records: [],
  };
}

function context() {
  const config = {
    configVersion: 1 as const,
    delivery: "digest" as const,
    scope: ["example.invalid"],
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 86_400,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  };
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    config,
    rule: {
      ruleId: 1,
      ruleType: "lockdown-drift",
      subjectDomain: "example.invalid",
      enabled: false,
      severity: "warn" as const,
      config,
    },
    now: new Date("2026-08-24T14:00:00.000Z"),
  };
}
