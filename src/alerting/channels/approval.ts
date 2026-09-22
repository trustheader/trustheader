import type { AlertChannelKind } from "../../api/alerts";
import { resolveStoreFirstSecret, type SecretStoreBinding } from "../../security/access";
import { isValidAlertChannelTarget } from "./target";

export interface AlertChannelApprovalEnvironment {
  readonly ALERT_CHANNEL_APPROVED_HOSTS?: string;
  readonly ALERT_CHANNEL_APPROVED_HOSTS_STORE?: SecretStoreBinding;
}

/**
 * Resolves the private, operator-controlled allowlist for outbound alert
 * channels. A present Secrets Store binding must be valid; it must never fall
 * through to a direct value after a bad Store response.
 */
export async function resolveApprovedAlertChannelHosts(
  env: AlertChannelApprovalEnvironment,
): Promise<ReadonlySet<string>> {
  const source = await resolveStoreFirstSecret(
    env.ALERT_CHANNEL_APPROVED_HOSTS_STORE,
    env.ALERT_CHANNEL_APPROVED_HOSTS,
    {
      secretName: "ALERT_CHANNEL_APPROVED_HOSTS",
      required: true,
      validate: (value) => parseApprovedAlertChannelHosts(value) !== null,
    },
  );
  if (source === undefined) {
    // `required: true` above means this is unreachable, but keeps the
    // resolver's optional return type from escaping this security boundary.
    throw new Error("Alert channel approval configuration is unavailable");
  }
  const hosts = parseApprovedAlertChannelHosts(source);
  if (hosts === null) throw new Error("Alert channel approval configuration is invalid");
  return hosts;
}

/**
 * Parses a JSON array of exact HTTPS hostnames. An empty array deliberately
 * disables every external channel while preserving disabled historical rows.
 */
export function parseApprovedAlertChannelHosts(value: string): ReadonlySet<string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const hosts = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string") return null;
    const normalized = normalizedApprovedHost(entry);
    if (normalized === null || hosts.has(normalized)) return null;
    hosts.add(normalized);
  }
  return hosts;
}

/**
 * Email is constrained by the configured Email binding's destination allowlist.
 * External channel kinds require the private exact-host approval set.
 */
export function isApprovedAlertChannelTarget(
  kind: AlertChannelKind,
  target: string,
  approvedHosts: ReadonlySet<string>,
): boolean {
  if (!isValidAlertChannelTarget(kind, target)) return false;
  if (kind === "email") return true;
  return approvedHosts.has(new URL(target).hostname.toLowerCase());
}

function normalizedApprovedHost(value: string): string | null {
  if (value.trim() !== value || value === "") return null;
  const target = `https://${value}`;
  if (!isValidAlertChannelTarget("webhook", target)) return null;
  const hostname = new URL(target).hostname.toLowerCase();
  return hostname === value.toLowerCase() ? hostname : null;
}
