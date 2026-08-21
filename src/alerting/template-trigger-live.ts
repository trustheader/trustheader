import type { AlertMaintenanceStore } from "./maintenance";
import type { AlertRepository } from "./repository";
import type { AlertTemplateTrigger, NamedAlertTemplate } from "./template-trigger-harness";

export interface PersistedTemplateTriggerDependencies {
  readonly tenantId: string;
  readonly alerts: Pick<AlertRepository, "findLatestEventForTypes">;
  readonly digests: Pick<AlertMaintenanceStore, "listPendingDigests" | "loadDigest">;
}

const EVENT_TYPES = {
  "new-sender": ["new-sender"],
  "compliance-regression": ["aligned-pass-rate-regression"],
  "policy-downgrade": ["dns-policy-downgrade"],
  "failure-spike": ["authentication-failure-spike"],
  "tls-delivery": ["tls-delivery-failure", "tls-certificate-expired"],
} as const satisfies Record<Exclude<NamedAlertTemplate, "daily-digest">, readonly string[]>;

export function createPersistedTemplateTriggerResolver(
  dependencies: PersistedTemplateTriggerDependencies,
): (template: NamedAlertTemplate) => Promise<AlertTemplateTrigger | null> {
  const tenantId = dependencies.tenantId.trim();
  if (tenantId === "") throw new Error("template trigger tenant is required");

  return async (template) => {
    if (template === "daily-digest") {
      const pending = await dependencies.digests.listPendingDigests(tenantId);
      const selected = pending[0];
      return selected === undefined
        ? null
        : {
            kind: "digest",
            digest: await dependencies.digests.loadDigest(tenantId, selected.digestId),
          };
    }

    const eventTypes: readonly string[] = EVENT_TYPES[template];
    const selected = await dependencies.alerts.findLatestEventForTypes(tenantId, eventTypes);
    if (selected === null) return null;
    return {
      kind: "event",
      event: {
        tenantId,
        ruleId: selected.ruleId,
        ruleType: selected.ruleType,
        eventKey: selected.eventKey,
        policyDomain: selected.policyDomain,
        eventType: selected.eventType,
        severity: selected.severity,
        detail: selected.detail,
        delivery: "immediate",
        channelIds: [],
        dedupeWindowSeconds: 0,
      },
    };
  };
}
