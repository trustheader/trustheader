/**
 * Runtime feature capability contract shared between the self-hosted intake
 * endpoint, the authenticated instance endpoint, and the dashboard client.
 */
export type CapabilityState = "available" | "unavailable";

export interface InstanceCapabilities {
  readonly mailbox_polling: CapabilityState;
  readonly smtp_listener: CapabilityState;
  readonly generic_oidc: CapabilityState;
  readonly alert_email: CapabilityState;
  readonly smtp_probe: CapabilityState;
  readonly dns_publication: CapabilityState;
  readonly pending_changes: CapabilityState;
  readonly chat_callbacks: CapabilityState;
  readonly blocklist_checks: CapabilityState;
  readonly relay: CapabilityState;
}

export type InstanceCapabilityKey = keyof InstanceCapabilities;

/** Feature capability map for the experimental Docker Compose (workerd) flavour. */
export const SELFHOST_CAPABILITIES: Readonly<InstanceCapabilities> = Object.freeze({
  mailbox_polling: "unavailable",
  smtp_listener: "unavailable",
  generic_oidc: "available",
  alert_email: "unavailable",
  smtp_probe: "unavailable",
  dns_publication: "unavailable",
  pending_changes: "unavailable",
  chat_callbacks: "unavailable",
  blocklist_checks: "unavailable",
  relay: "unavailable",
});

/** Validates a capabilities map returned by /api/v1/instance. */
export function isInstanceCapabilities(
  value: unknown,
): value is Readonly<Partial<InstanceCapabilities>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, state]) =>
      Object.hasOwn(SELFHOST_CAPABILITIES, key) &&
      (state === "available" || state === "unavailable"),
  );
}

/** Returns true only when the deployment explicitly marks a capability unavailable. */
export function isCapabilityUnavailable(
  capabilities: Readonly<Partial<InstanceCapabilities>> | null | undefined,
  key: InstanceCapabilityKey,
): boolean {
  return capabilities?.[key] === "unavailable";
}
