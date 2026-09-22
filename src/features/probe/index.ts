import { isDnsName, normalizeDomain } from "../../ingest/addressing";

export const PROBE_TOKEN_BYTES = 24;
export const PROBE_ADDRESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProbeAddress {
  readonly tenantId: string;
  readonly domain: string;
  readonly tokenHash: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface ProbeResult {
  readonly tenantId: string;
  readonly resultId: string;
  readonly domain: string;
  readonly receivedAt: string;
  readonly verdicts: readonly ProbeVerdict[];
  readonly explanations: readonly string[];
}

export interface ProbeVerdict {
  readonly method: string;
  readonly result: string;
}

export interface ProbeAddressStore {
  issue(address: ProbeAddress): Promise<void>;
  findByTokenHash(tokenHash: string, at: string): Promise<ProbeAddress | null>;
  find(tenantId: string, domain: string): Promise<ProbeAddress | null>;
  revoke(tenantId: string, domain: string, at: string): Promise<boolean>;
  saveResult(result: ProbeResult): Promise<void>;
  listResults(tenantId: string, domain: string, limit: number): Promise<readonly ProbeResult[]>;
}

export async function issueProbeAddress(input: {
  readonly store: ProbeAddressStore;
  readonly tenantId: string;
  readonly domain: string;
  readonly reportingDomain: string;
  readonly now?: () => Date;
  readonly fillRandom?: (bytes: Uint8Array) => Uint8Array;
}): Promise<{ readonly address: string; readonly expiresAt: string }> {
  const domain = requiredDomain(input.domain);
  const reportingDomain = requiredDomain(input.reportingDomain);
  const token = hex(
    (input.fillRandom ?? ((bytes) => crypto.getRandomValues(bytes)))(
      new Uint8Array(PROBE_TOKEN_BYTES),
    ),
  );
  if (token.length !== PROBE_TOKEN_BYTES * 2) throw new Error("probe token randomness is invalid");
  const now = (input.now ?? (() => new Date()))();
  const address: ProbeAddress = {
    tenantId: requiredTenant(input.tenantId),
    domain,
    tokenHash: await probeTokenHash(token),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PROBE_ADDRESS_TTL_MS).toISOString(),
    revokedAt: null,
  };
  await input.store.issue(address);
  return {
    address: `probe-${token}@${reportingDomain}`,
    expiresAt: address.expiresAt,
  };
}

export async function parseProbeRecipient(
  value: string,
  reportingDomain: string,
): Promise<string | null> {
  const normalizedDomain = requiredDomain(reportingDomain);
  const match = /^probe-([a-f0-9]{48})@([a-z0-9.-]+)$/u.exec(value.trim().toLowerCase());
  if (match === null || match[2] !== normalizedDomain) return null;
  return probeTokenHash(match[1] ?? "");
}

export async function probeTokenHash(token: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  );
}

export function probeExplanations(verdicts: readonly ProbeVerdict[]): readonly string[] {
  if (verdicts.length === 0)
    return ["No authentication result was supplied by the receiving infrastructure."];
  return verdicts.map((verdict) => {
    const method = verdict.method.toUpperCase();
    if (verdict.result === "pass")
      return `${method} passed according to the receiving infrastructure.`;
    if (verdict.result === "fail" || verdict.result === "softfail")
      return `${method} did not pass; review its published authentication configuration and identifier alignment.`;
    if (verdict.result === "malformed")
      return "The authentication-result header was malformed or exceeded a safety limit, so no verdict can be trusted.";
    return `${method} reported ${verdict.result}; this is not a passing authentication verdict.`;
  });
}

function requiredDomain(value: string): string {
  const normalized = normalizeDomain(value);
  if (!isDnsName(normalized)) throw new Error("probe domain is invalid");
  return normalized;
}
function requiredTenant(value: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error("probe tenant is invalid");
  return normalized;
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
