import type { DmarcTreeWalkResult } from "../../assessment/checks/dmarc/discovery";

export type SubdomainProvenance = "report" | "certificate-transparency";
export interface ObservedSubdomain {
  readonly subdomain: string;
  readonly provenance: SubdomainProvenance;
  readonly firstObservedAt: string;
  readonly lastObservedAt: string;
}
export type PolicyCoverage =
  | { readonly status: "own-record"; readonly policyDomain: string }
  | { readonly status: "ancestor-policy"; readonly policyDomain: string }
  | {
      readonly status: "uncovered" | "unverified";
      readonly policyDomain: null;
    };
export interface SubdomainInventoryEntry {
  readonly subdomain: string;
  readonly provenance: readonly SubdomainProvenance[];
  readonly firstObservedAt: string;
  readonly lastObservedAt: string;
  readonly coverage: PolicyCoverage;
}

export function mergeSubdomainObservations(
  policyDomain: string,
  observations: readonly ObservedSubdomain[],
  coverageBySubdomain: ReadonlyMap<string, PolicyCoverage>,
): readonly SubdomainInventoryEntry[] {
  const normalizedPolicyDomain = normalizeDomain(policyDomain);
  if (normalizedPolicyDomain === null) throw new Error("Policy domain is invalid.");
  const entries = new Map<
    string,
    {
      provenance: Set<SubdomainProvenance>;
      firstObservedAt: string;
      lastObservedAt: string;
    }
  >();
  for (const observation of observations) {
    const subdomain = normalizeObservedSubdomain(observation.subdomain, normalizedPolicyDomain);
    if (
      subdomain === null ||
      !validTimestamp(observation.firstObservedAt) ||
      !validTimestamp(observation.lastObservedAt) ||
      observation.firstObservedAt > observation.lastObservedAt
    )
      continue;
    const current = entries.get(subdomain);
    if (current === undefined) {
      entries.set(subdomain, {
        provenance: new Set([observation.provenance]),
        firstObservedAt: observation.firstObservedAt,
        lastObservedAt: observation.lastObservedAt,
      });
      continue;
    }
    current.provenance.add(observation.provenance);
    if (observation.firstObservedAt < current.firstObservedAt)
      current.firstObservedAt = observation.firstObservedAt;
    if (observation.lastObservedAt > current.lastObservedAt)
      current.lastObservedAt = observation.lastObservedAt;
  }
  return Object.freeze(
    [...entries.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([subdomain, entry]) =>
        Object.freeze({
          subdomain,
          provenance: Object.freeze(
            (["report", "certificate-transparency"] as const).filter((source) =>
              entry.provenance.has(source),
            ),
          ),
          firstObservedAt: entry.firstObservedAt,
          lastObservedAt: entry.lastObservedAt,
          coverage: coverageBySubdomain.get(subdomain) ?? {
            status: "unverified" as const,
            policyDomain: null,
          },
        }),
      ),
  );
}

export function coverageFromTreeWalk(result: DmarcTreeWalkResult): PolicyCoverage {
  if (!result.conclusive || result.ambiguousDomains.length > 0)
    return { status: "unverified", policyDomain: null };
  if (result.policyDomain === null || result.policyRecord === null)
    return { status: "uncovered", policyDomain: null };
  return result.policyDomain === result.subjectDomain
    ? { status: "own-record", policyDomain: result.policyDomain }
    : { status: "ancestor-policy", policyDomain: result.policyDomain };
}

function normalizeObservedSubdomain(value: string, policyDomain: string): string | null {
  const normalized = normalizeDomain(value);
  return normalized !== null && normalized.endsWith("." + policyDomain) ? normalized : null;
}
function normalizeDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return normalized === "" ||
    normalized.length > 253 ||
    normalized.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? null
    : normalized;
}
function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
