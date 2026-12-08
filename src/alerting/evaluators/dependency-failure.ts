import type { DependencyStateStore } from "../../dns/dependencies";
import type { AlertRuleEvaluatorV1 } from "../evaluation";

export function createDependencyFailureEvaluator(
  states: DependencyStateStore,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: "dependency-failure",
    async evaluate(context) {
      if (context.policyDomain === null)
        throw new Error("dependency failure evaluation must be domain-scoped");
      if (context.rule.subjectDomain !== context.policyDomain)
        throw new Error("dependency-failure rule subject does not match its evaluation domain");
      const failures = await states.listTransitionFailures(context.tenantId, context.policyDomain);
      if (failures.length === 0) return null;
      const first = failures[0];
      if (first === undefined) return null;
      const hardFailures = failures.filter((failure) => failure.status === "hard-failure");
      const severity = hardFailures.length === 0 ? "info" : "warn";
      const transitionKey = failures
        .map((failure) => `${failure.kind}:${failure.dependency}:${failure.stateChangedAt}`)
        .toSorted()
        .join("|");
      return {
        value: failures.length,
        eventType: "dependency-failure",
        severity,
        eventKey: `dependency-failure:${context.policyDomain}:${transitionKey}`,
        detail:
          hardFailures.length === 0
            ? `${String(failures.length)} dependency transition(s) remained temporarily unreachable after retry; ${first.kind} ${first.dependency}: ${first.detail}`
            : `${String(hardFailures.length)} dependency transition(s) are confirmed failures; ${first.kind} ${first.dependency}: ${first.detail}`,
      };
    },
  };
}

/**
 * Root replaces this pre-registered stub with the D1-backed evaluator at composition.
 * @public
 */
export const dependencyFailureEvaluator: AlertRuleEvaluatorV1 = {
  ruleType: "dependency-failure",
  evaluate: async () => null,
};
