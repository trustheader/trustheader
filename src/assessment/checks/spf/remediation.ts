import type { SpfAnalysis, SpfTreeNode } from "./analyzer";

export interface SpfLookupCostAttribution {
  readonly term: string;
  readonly kind: "include" | "redirect";
  readonly directLookupTerms: 0 | 1;
  readonly descendantLookupTerms: number;
  readonly totalLookupTerms: number;
}

export interface SpfLookupProposal {
  readonly record: string | null;
  readonly lookupTerms: number | null;
  /** Always false: this check creates a review draft and has no DNS publish authority. */
  readonly safeToPublish: false;
  readonly changes: readonly string[];
  readonly stoppedAuthorization: readonly string[];
  readonly stalenessRisk: string | null;
  readonly frozenInfrastructureOwners: readonly string[];
  readonly droppedObservedSourceIps: readonly string[];
  readonly safetyReasons: readonly string[];
}

export interface SpfLookupRemediation {
  readonly lookupCostAttribution: readonly SpfLookupCostAttribution[];
  readonly proposal: SpfLookupProposal;
}

/**
 * Builds a review-only draft from one completed SPF analysis. It deliberately
 * does not resolve DNS, re-evaluate SPF, or write DNS; the analysis is the
 * single source of truth for the evaluation tree and current address space.
 */
export function buildSpfLookupRemediation(analysis: SpfAnalysis): SpfLookupRemediation {
  const lookupCostAttribution = Object.freeze(
    analysis.root === null ? [] : collectLookupCostAttribution(analysis.root),
  );
  const frozenInfrastructureOwners = Object.freeze(
    analysis.root === null ? [] : directInfrastructureOwners(analysis.root),
  );
  const limitedTerms = analysis.root === null ? [] : limitedLookupTerms(analysis.root);
  const droppedObservedSourceIps = Object.freeze(observedSourcesNotRetained(analysis));
  const canFlatten = canCreateStaticProposal(analysis);
  const proposalInfrastructureOwners = Object.freeze(
    canFlatten ? [...frozenInfrastructureOwners] : [],
  );
  const terms = [...analysis.enumeratedIpv4Terms, ...analysis.enumeratedIpv6Terms];
  const record = canFlatten ? `v=spf1 ${[...terms, allQualifier(analysis)].join(" ")}` : null;
  const safetyReasons = [
    "This assessment does not publish DNS records; use the authorised confirm step before any change.",
    ...(analysis.nonEnumerableTerms.length > 0
      ? [
          `Cannot prove a complete literal replacement while these terms remain non-enumerable: ${analysis.nonEnumerableTerms.join(", ")}.`,
        ]
      : []),
    ...(hasNonPassMechanism(analysis.root)
      ? [
          "Cannot preserve a non-pass mechanism with a literal-address rewrite; no draft record was produced.",
        ]
      : []),
    ...droppedObservedSourceIps.map(
      (sourceIp) => `Observed active source ${sourceIp} is not retained by the proposed record.`,
    ),
    ...(limitedTerms.length > 0
      ? [
          `The original policy exceeded the DNS lookup budget before these terms could be enumerated: ${limitedTerms.join(", ")}.`,
        ]
      : []),
  ];
  const stoppedAuthorization = canFlatten
    ? [
        ...proposalInfrastructureOwners.map(
          (owner) =>
            `Future address-space changes under ${owner} stop being authorised until this record is refreshed.`,
        ),
        ...limitedTerms.map(
          (term) =>
            `Authorization supplied by ${term} was not enumerated after the lookup budget was exceeded and is absent from this draft.`,
        ),
      ]
    : [];

  return Object.freeze({
    lookupCostAttribution,
    proposal: Object.freeze({
      record,
      lookupTerms: record === null ? null : 0,
      safeToPublish: false,
      changes:
        record === null
          ? Object.freeze([
              "No literal-address proposal was produced because the current evaluation cannot be preserved conservatively.",
            ])
          : Object.freeze([
              "Replace the reachable include and redirect policy tree with its currently resolved literal address space.",
              ...lookupCostAttribution.map(
                ({ term, totalLookupTerms }) =>
                  `Remove ${term}, which currently consumes ${String(totalLookupTerms)} lookup term${totalLookupTerms === 1 ? "" : "s"} including descendants.`,
              ),
              `Preserve the current terminal ${allQualifier(analysis)} policy while reducing DNS lookup terms from ${String(analysis.lookupCount)} to 0.`,
            ]),
      stoppedAuthorization: Object.freeze(stoppedAuthorization),
      stalenessRisk:
        proposalInfrastructureOwners.length === 0
          ? null
          : `The current address space of infrastructure controlled through ${proposalInfrastructureOwners.join(", ")} is frozen in this draft; it becomes stale when any of those owners changes sending infrastructure.`,
      frozenInfrastructureOwners: proposalInfrastructureOwners,
      droppedObservedSourceIps,
      safetyReasons: Object.freeze(safetyReasons),
    }),
  });
}

function collectLookupCostAttribution(node: SpfTreeNode): SpfLookupCostAttribution[] {
  const direct: SpfLookupCostAttribution[] = [];
  const children: SpfTreeNode[] = [];
  for (const term of node.terms) {
    if (term.kind === "include" || term.kind === "redirect") {
      const directLookupTerms: 0 | 1 = term.lookup ? 1 : 0;
      const descendantLookupTerms = term.child === undefined ? 0 : countLookupTerms(term.child);
      direct.push(
        Object.freeze({
          term: term.term,
          kind: term.kind,
          directLookupTerms,
          descendantLookupTerms,
          totalLookupTerms: directLookupTerms + descendantLookupTerms,
        }),
      );
    }
    if (term.child !== undefined) children.push(term.child);
  }
  return [...direct, ...children.flatMap(collectLookupCostAttribution)];
}

function countLookupTerms(node: SpfTreeNode): number {
  return node.terms.reduce(
    (total, term) =>
      total + (term.lookup ? 1 : 0) + (term.child === undefined ? 0 : countLookupTerms(term.child)),
    0,
  );
}

function limitedLookupTerms(node: SpfTreeNode): string[] {
  return node.terms.flatMap((term) => [
    ...(term.outcome === "limited" ? [term.term] : []),
    ...(term.child === undefined ? [] : limitedLookupTerms(term.child)),
  ]);
}

function directInfrastructureOwners(root: SpfTreeNode): string[] {
  const owners = root.terms
    .filter((term) => term.kind === "include" || term.kind === "redirect")
    .map((term) => term.child?.domain)
    .filter((owner): owner is string => owner !== undefined);
  return [...new Set(owners)];
}

function observedSourcesNotRetained(analysis: SpfAnalysis): string[] {
  const retained = new Set(analysis.enumeratedObservedSourceIps);
  return analysis.observedSourceIps.filter((sourceIp) => !retained.has(sourceIp));
}

function canCreateStaticProposal(analysis: SpfAnalysis): boolean {
  return (
    analysis.lookupLimitExceeded &&
    analysis.nonEnumerableTerms.length === 0 &&
    !hasNonPassMechanism(analysis.root) &&
    (analysis.enumeratedIpv4Terms.length > 0 || analysis.enumeratedIpv6Terms.length > 0)
  );
}

function hasNonPassMechanism(node: SpfTreeNode | null): boolean {
  if (node === null || node.record === undefined) return false;
  if (
    node.record.mechanisms.some(
      (mechanism) => mechanism.kind !== "all" && mechanism.qualifier !== "+",
    )
  ) {
    return true;
  }
  return node.terms.some((term) => hasNonPassMechanism(term.child ?? null));
}

function allQualifier(analysis: SpfAnalysis): "-all" | "~all" | "?all" {
  return analysis.policyStrength === "softfail"
    ? "~all"
    : analysis.policyStrength === "gap"
      ? "?all"
      : "-all";
}
