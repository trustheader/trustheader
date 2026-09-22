import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { AlertRuleEvaluationContext, AlertRuleEvaluatorV1 } from "../evaluation";

export interface RegistrationChangeProvider {
  load(context: AlertRuleEvaluationContext): Promise<RegistrationChangeObservation | null>;
}
export interface RegistrationChangeObservation {
  readonly observedAt: string;
  readonly expiresAt: string | null;
  readonly changedFields: readonly string[];
}

export function createD1RegistrationChangeProvider(
  database: TenantDatabase,
): RegistrationChangeProvider {
  return {
    async load(context) {
      if (context.policyDomain === null)
        throw new Error("registration-change evaluation must be domain-scoped");
      const row = (await prepareTenantScoped(
        database,
        context.tenantId,
        `SELECT observed_at, expires_at, changed_fields_json FROM registration_state WHERE tenant_id = ? AND domain = ?`,
        [context.policyDomain],
      ).first()) as Record<string, unknown> | null;
      if (row === null || typeof row.observed_at !== "string") return null;
      return {
        observedAt: row.observed_at,
        expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
        changedFields: parseFields(row.changed_fields_json),
      };
    },
  };
}

export function createRegistrationChangeEvaluator(
  provider: RegistrationChangeProvider,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: "registration-change",
    async evaluate(context) {
      if (context.policyDomain === null || context.rule.subjectDomain !== context.policyDomain)
        throw new Error("registration-change rule subject does not match its evaluation domain");
      const observation = await provider.load(context);
      if (observation === null) return null;
      const expiryWarningDays =
        typeof context.config.parameters.expiryWarningDays === "number"
          ? context.config.parameters.expiryWarningDays
          : 30;
      const expiresAt = observation.expiresAt === null ? null : Date.parse(observation.expiresAt);
      const expiring =
        expiresAt !== null &&
        Number.isFinite(expiresAt) &&
        expiresAt <= context.now.getTime() + expiryWarningDays * 86_400_000;
      const changed = observation.changedFields.filter((field) => field !== "initial-observation");
      if (!expiring && changed.length === 0) return null;
      return {
        value: 1,
        eventType: expiring ? "registration-expiry-approaching" : "registration-change",
        severity: context.rule.severity,
        eventKey: expiring
          ? `registration-expiry:${context.policyDomain}:${observation.expiresAt}`
          : `registration-change:${context.policyDomain}:${observation.observedAt}`,
        detail: JSON.stringify({
          observedAt: observation.observedAt,
          expiresAt: observation.expiresAt,
          changedFields: changed,
          expiryWarningDays,
        }),
      };
    },
  };
}

export const registrationChangeEvaluator = createRegistrationChangeEvaluator({
  load: async () => null,
});
function parseFields(value: unknown): readonly string[] {
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : [];
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}
