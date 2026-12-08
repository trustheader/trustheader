import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { type AlertRuleConfigV1, parseAlertRuleConfig } from "../engine";
import type { AlertRuleEvaluationContext, AlertRuleEvaluatorV1 } from "../evaluation";

const REGISTRATION_SIGNAL_VALUE = 1;

export interface RegistrationChangeProvider {
  load(context: AlertRuleEvaluationContext): Promise<RegistrationChangeObservation | null>;
}
export interface RegistrationChangeObservation {
  readonly observedAt: string;
  readonly expiresAt: string | null;
  readonly expiryCurrent?: boolean;
  readonly changedFields: readonly string[];
}

export function createD1RegistrationChangeProvider(
  database: TenantDatabase,
): RegistrationChangeProvider {
  return {
    async load(context) {
      if (context.policyDomain === null)
        throw new Error("registration-change evaluation must be domain-scoped");
      // A failed refresh retains the last good snapshot. Do not apply today's expiry window to
      // its stale date, but preserve any confirmed change from that observation.
      const row = (await prepareTenantScoped(
        database,
        context.tenantId,
        `SELECT tenant_id, domain, observed_at, expires_at, changed_fields_json,
                outcome IS NULL AS expiry_current
         FROM registration_state
         INNER JOIN monitored_domain USING (tenant_id, domain)
         LEFT JOIN registration_refresh_outcome USING (tenant_id, domain)
         WHERE tenant_id = ? AND domain = ? AND is_active = 1`,
        [context.policyDomain],
      ).first()) as Record<string, unknown> | null;
      if (row === null) return null;
      if (row.tenant_id !== context.tenantId || row.domain !== context.policyDomain)
        throw new Error("registration observation crossed its tenant or domain boundary");
      if (typeof row.observed_at !== "string") return null;
      return {
        observedAt: row.observed_at,
        expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
        expiryCurrent: row.expiry_current === 1,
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
      const warningDays = expiryWarningDays(context.config);
      const changed = observation.changedFields.filter((field) => field !== "initial-observation");
      const common = {
        value: REGISTRATION_SIGNAL_VALUE,
        severity: context.rule.severity,
        detail: JSON.stringify({
          observedAt: observation.observedAt,
          expiresAt: observation.expiresAt,
          changedFields: changed,
          expiryWarningDays: warningDays,
        }),
      };
      const transition =
        changed.length === 0
          ? null
          : {
              ...common,
              eventType: "registration-change",
              eventKey: `registration-change:${context.policyDomain}:${observation.observedAt}`,
            };
      const expiresAt = observation.expiresAt;
      if (
        observation.expiryCurrent === false ||
        expiresAt === null ||
        !withinExpiryWindow(expiresAt, warningDays, context.now)
      ) {
        return transition;
      }
      return {
        ...common,
        eventType: "registration-expiry-approaching",
        eventKey: expiryEventKey(context.policyDomain, expiresAt),
        ...(transition === null ? {} : { additionalSignal: transition }),
      };
    },
  };
}

/** Check a successfully refreshed date for a first wake. The normal evaluator still owns dispatch. */
export async function shouldWakeRegistrationExpiry(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  expiresAt: string,
  now: Date,
): Promise<boolean> {
  const rule = (await prepareTenantScoped(
    database,
    tenantId,
    `SELECT tenant_id, subject_domain, config_json
     FROM alert_rule
     WHERE tenant_id = ?1 AND subject_domain = ?2
       AND rule_type = 'registration-change' AND is_enabled = 1
       AND NOT EXISTS (
         SELECT 1 FROM alert_event WHERE tenant_id = ?1 AND event_key = ?3
       )`,
    [domain, expiryEventKey(domain, expiresAt)],
  ).first()) as Record<string, unknown> | null;
  if (rule === null) return false;
  if (
    rule.tenant_id !== tenantId ||
    rule.subject_domain !== domain ||
    typeof rule.config_json !== "string"
  ) {
    throw new Error("registration expiry wake returned an invalid rule");
  }
  const config = parseAlertRuleConfig(rule.config_json, "warn");
  return (
    (config.scope === "all" || config.scope.includes(domain)) &&
    config.threshold <= REGISTRATION_SIGNAL_VALUE &&
    withinExpiryWindow(expiresAt, expiryWarningDays(config), now)
  );
}

function expiryWarningDays(config: AlertRuleConfigV1): number {
  const days = config.parameters.expiryWarningDays;
  return typeof days === "number" ? days : 30;
}

function withinExpiryWindow(expiresAt: string, warningDays: number, now: Date): boolean {
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(expiry) && expiry <= now.getTime() + warningDays * 86_400_000;
}

function expiryEventKey(domain: string, expiresAt: string): string {
  return `registration-expiry:${domain}:${expiresAt}`;
}

/** @public */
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
