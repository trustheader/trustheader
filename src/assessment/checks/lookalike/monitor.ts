import type { PublicSuffixIndex } from "../dmarc/public-suffix";
import {
  type CtIssuance,
  type PrimaryCtClient,
  type QueryCtCandidatesOptions,
  queryCtCandidates,
  type SkippedCtCandidate,
} from "./ct";
import type { LookalikeDismissalIdentity, LookalikeDismissalStore } from "./dismissals";
import {
  generateLookalikePermutations,
  type LookalikePermutation,
  type LookalikeTechnique,
} from "./permutations";
import {
  type CommunitySupplementCache,
  type CommunitySupplementResult,
  refreshCommunitySupplement,
} from "./supplement";

export interface LookalikeFindingInput {
  readonly candidate: string;
  readonly techniques: readonly LookalikeTechnique[];
  readonly issuance: CtIssuance;
  readonly source: "primary" | "community";
}

export interface LookalikeFinding {
  readonly key: string;
  readonly candidates: readonly string[];
  readonly techniques: readonly LookalikeTechnique[];
  readonly issuance: CtIssuance;
  readonly source: "primary" | "community" | "mixed";
}

export interface LookalikeCronOptions {
  readonly trigger: "cron" | "request";
  readonly domain: string;
  readonly primary: PrimaryCtClient;
  readonly candidates?: readonly string[];
  readonly dismissalStore?: LookalikeDismissalStore;
  readonly tenantId?: string;
  readonly publicSuffixIndex?: PublicSuffixIndex;
  readonly maxQueries?: number;
  readonly startAt?: number;
  readonly concurrency?: number;
  readonly community?: {
    readonly endpoint: string;
    readonly cache: CommunitySupplementCache;
    readonly fetcher?: typeof fetch;
    readonly maxAgeMs?: number;
    readonly timeoutMs?: number;
  };
  readonly now?: () => number;
}

export interface LookalikeCronResult {
  readonly candidates: readonly LookalikePermutation[];
  readonly findings: readonly LookalikeFinding[];
  readonly queriedCount: number;
  readonly nextStartAt: number;
  readonly exhausted: boolean;
  readonly community: CommunitySupplementResult | null;
  readonly unavailableQueries: number;
  readonly skippedCandidates: readonly SkippedCtCandidate[];
  readonly stalledCandidate: SkippedCtCandidate | null;
}

export function deduplicateLookalikeFindings(
  inputs: readonly LookalikeFindingInput[],
): readonly LookalikeFinding[] {
  const byKey = new Map<
    string,
    {
      candidates: Set<string>;
      techniques: Set<LookalikeTechnique>;
      issuance: CtIssuance;
      sources: Set<"primary" | "community">;
    }
  >();
  for (const input of inputs) {
    const key = findingKey(input);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        candidates: new Set([input.candidate]),
        techniques: new Set(input.techniques),
        issuance: input.issuance,
        sources: new Set([input.source]),
      });
      continue;
    }
    existing.candidates.add(input.candidate);
    for (const technique of input.techniques) existing.techniques.add(technique);
    existing.sources.add(input.source);
  }
  const result = [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) =>
      Object.freeze({
        key,
        candidates: Object.freeze([...value.candidates].sort()),
        techniques: Object.freeze(
          [...value.techniques].sort((left, right) => left.localeCompare(right)),
        ),
        issuance: value.issuance,
        source: value.sources.size > 1 ? ("mixed" as const) : ([...value.sources][0] ?? "primary"),
      }),
    );
  return Object.freeze(result);
}

export async function runLookalikeCron(
  options: LookalikeCronOptions,
): Promise<LookalikeCronResult> {
  if (options.trigger !== "cron") {
    throw new Error("Lookalike monitoring is cron-only.");
  }
  const generated = generateLookalikePermutations(options.domain, {
    ...(options.publicSuffixIndex === undefined
      ? {}
      : { publicSuffixIndex: options.publicSuffixIndex }),
  });
  const candidates =
    options.candidates?.map((candidate) => ({
      candidate,
      techniques:
        generated.find(({ candidate: value }) => value === candidate)?.techniques ??
        Object.freeze([]),
    })) ?? generated;
  const queryOptions: QueryCtCandidatesOptions = {
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    ...(options.maxQueries === undefined ? {} : { maxQueries: options.maxQueries }),
    ...(options.startAt === undefined ? {} : { startAt: options.startAt }),
  };
  const [queried, community] = await Promise.all([
    queryCtCandidates(options.primary, candidates, queryOptions),
    options.community === undefined
      ? Promise.resolve(null)
      : refreshCommunitySupplement({
          trigger: "cron",
          search: communitySearchPattern(options.domain, options.publicSuffixIndex),
          ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
          endpoint: options.community.endpoint,
          cache: options.community.cache,
          ...(options.community.fetcher === undefined
            ? {}
            : { fetcher: options.community.fetcher }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.community.maxAgeMs === undefined
            ? {}
            : { maxAgeMs: options.community.maxAgeMs }),
          ...(options.community.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.community.timeoutMs }),
        }),
  ]);
  const inputs: LookalikeFindingInput[] = [];
  let unavailableQueries = 0;
  for (const result of queried.results) {
    if (result.status === "unavailable") {
      unavailableQueries += 1;
      continue;
    }
    const techniques = techniquesFor(candidates, result.candidate);
    for (const issuance of result.issuances) {
      if (!matchesCandidate(issuance, result.candidate)) continue;
      inputs.push({
        candidate: result.candidate,
        techniques,
        issuance,
        source: "primary",
      });
    }
  }

  if (community !== null) {
    const candidateSet = new Set(candidates.map(({ candidate }) => candidate));
    for (const issuance of community.issuances) {
      for (const name of issuance.dnsNames) {
        if (!candidateSet.has(name)) continue;
        inputs.push({
          candidate: name,
          techniques: techniquesFor(candidates, name),
          issuance,
          source: "community",
        });
      }
    }
  }

  const deduplicated = deduplicateLookalikeFindings(inputs);
  const filtered =
    options.dismissalStore === undefined
      ? deduplicated
      : await filterDismissed(deduplicated, options.dismissalStore, options.tenantId ?? "default");
  return {
    candidates: Object.freeze(candidates),
    findings: filtered,
    queriedCount: queried.results.length,
    nextStartAt: queried.nextStartAt,
    exhausted: queried.exhausted,
    community,
    unavailableQueries,
    skippedCandidates: queried.skippedCandidates,
    stalledCandidate: queried.stalledCandidate,
  };
}

function communitySearchPattern(domain: string, publicSuffixIndex?: PublicSuffixIndex): string {
  const normalised = domain.trim().toLowerCase().replace(/\.$/u, "");
  const root =
    publicSuffixIndex?.organisationalDomain(normalised) ??
    normalised.split(".").slice(-2).join(".");
  const brand = root.split(".")[0] ?? normalised;
  return brand === "" ? normalised : `%${brand}%`;
}

function findingKey(input: LookalikeFindingInput): string {
  return (
    input.issuance.tbsSha256 ?? input.issuance.certSha256 ?? `${input.source}:${input.issuance.id}`
  );
}

function techniquesFor(
  candidates: readonly LookalikePermutation[],
  candidate: string,
): readonly LookalikeTechnique[] {
  return (
    candidates.find(({ candidate: value }) => value === candidate)?.techniques ?? Object.freeze([])
  );
}

function matchesCandidate(issuance: CtIssuance, candidate: string): boolean {
  const normalised = candidate.toLowerCase();
  return (
    issuance.dnsNames.length === 0 ||
    issuance.dnsNames.some((name) => {
      const value = name.toLowerCase().replace(/^\*\./u, "");
      return value === normalised;
    })
  );
}

async function filterDismissed(
  findings: readonly LookalikeFinding[],
  store: LookalikeDismissalStore,
  tenantId: string,
): Promise<readonly LookalikeFinding[]> {
  const output: LookalikeFinding[] = [];
  for (const finding of findings) {
    const candidates: string[] = [];
    for (const candidate of finding.candidates) {
      const identity: LookalikeDismissalIdentity = {
        tenantId,
        candidate,
        issuanceId: finding.issuance.id,
      };
      if (!(await store.isDismissed(identity))) candidates.push(candidate);
    }
    if (candidates.length === 0) continue;
    output.push({
      ...finding,
      candidates: Object.freeze(candidates),
    });
  }
  return Object.freeze(output);
}
