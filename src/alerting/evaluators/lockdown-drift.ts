import type { LockdownStateStore, LockdownVerification } from "../../api/modules/lockdown";
import type { AlertRuleEvaluatorV1 } from "../evaluation";

export interface LockdownDriftProvider {
  load(tenantId: string, policyDomain: string): Promise<LockdownVerification | null>;
}

export function createLockdownDriftEvaluator(
  provider: LockdownDriftProvider,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: "lockdown-drift",
    async evaluate(context) {
      if (context.policyDomain === null || context.rule.subjectDomain !== context.policyDomain) {
        throw new Error("lockdown-drift rule subject does not match its evaluation domain");
      }
      const verification = await provider.load(context.tenantId, context.policyDomain);
      if (
        verification === null ||
        verification.status === "locked" ||
        verification.status === "unverified"
      ) {
        return null;
      }
      const eventType =
        verification.status === "sending-observed"
          ? "lockdown-sending-observed"
          : "lockdown-record-drift";
      return {
        value: 1,
        eventType,
        severity: context.rule.severity,
        eventKey: `lockdown-drift:${context.policyDomain}:${verification.status}:${verification.stateChangedAt}`,
        detail: JSON.stringify({
          checkedAt: verification.checkedAt,
          observedMessageCount: verification.observedMessageCount,
          records: verification.records,
        }),
      };
    },
  };
}

/** @public */
export function lockdownDriftProvider(store: LockdownStateStore): LockdownDriftProvider {
  return { load: (tenantId, policyDomain) => store.load(tenantId, policyDomain) };
}

export const lockdownDriftEvaluator = createLockdownDriftEvaluator({
  load: async () => null,
});
