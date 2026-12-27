import {
  analyzeSpf,
  type SpfAnalysis,
  type SpfTreeNode,
  type SpfTreeTerm,
} from "../../assessment/checks/spf/analyzer";
import type { SpfMechanism } from "../../assessment/checks/spf/parser";
import { readTxtAnswer } from "../../assessment/checks/txt";
import { addMessages } from "../../data/message-counts";
import type { DnsResponse, RecordType, ResolveOpts, Resolver } from "../../shared/resolver";
import type { SpfSourceObservation } from "./repository";

export type SpfActivityEvidence = "observed" | "none-observed" | "unavailable" | "not-authorizing";

export interface SpfActivityEntity {
  readonly key: string;
  readonly name: string;
  readonly messageCount: number;
}

export interface SpfActivityTerm {
  readonly id: string;
  readonly depth: number;
  readonly domain: string;
  readonly term: string;
  readonly kind: SpfTreeTerm["kind"];
  readonly evidence: SpfActivityEvidence;
  readonly messageCount: number;
  readonly entities: readonly SpfActivityEntity[];
  readonly removableFromRoot: boolean;
}

export interface SpfActivity {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
  readonly recordState: SpfAnalysis["recordState"];
  readonly sourceRecord: string | null;
  readonly terms: readonly SpfActivityTerm[];
  readonly caveats: readonly string[];
  readonly prunePreview: {
    readonly record: string | null;
    readonly removedTerms: readonly string[];
    readonly publishes: false;
  };
}

const caveats = Object.freeze([
  "No observed mail is absence of evidence, not proof that a sender is safe to remove.",
  "Low-volume and standby senders may not appear in the selected reporting window.",
  "Current DNS is compared with retained aggregate-report observations; reporting gaps and later DNS changes can make attribution incomplete.",
]);

export async function buildSpfActivity(input: {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
  readonly observations: readonly SpfSourceObservation[];
  readonly resolver: Resolver;
}): Promise<SpfActivity> {
  const observedIps = [...new Set(input.observations.map(({ ip }) => ip))];
  const memoizedResolver = new MemoizedResolver(input.resolver);
  const analysis = await analyzeSpf({
    domain: input.policyDomain,
    resolver: memoizedResolver,
    observedSourceIps: observedIps,
  });
  const terms: SpfActivityTerm[] = [];
  if (analysis.root !== null) {
    await appendNodeTerms({
      node: analysis.root,
      depth: 0,
      withinInclude: false,
      path: "root",
      observations: input.observations,
      resolver: memoizedResolver,
      terms,
    });
  }
  const removedIds = new Set(
    terms
      .filter(
        ({ depth, evidence, removableFromRoot }) =>
          depth === 0 && evidence === "none-observed" && removableFromRoot,
      )
      .map(({ id }) => id),
  );
  const sourceRecord = analysis.root?.record?.source ?? null;
  const removedTerms = terms.filter(({ id }) => removedIds.has(id)).map(({ term }) => term);
  return Object.freeze({
    policyDomain: input.policyDomain,
    rangeDays: input.rangeDays,
    recordState: analysis.recordState,
    sourceRecord,
    terms: Object.freeze(terms),
    caveats,
    prunePreview: Object.freeze({
      record: previewRecord(analysis.root, removedIds),
      removedTerms: Object.freeze(removedTerms),
      publishes: false as const,
    }),
  });
}

async function appendNodeTerms(input: {
  readonly node: SpfTreeNode;
  readonly depth: number;
  readonly withinInclude: boolean;
  readonly path: string;
  readonly observations: readonly SpfSourceObservation[];
  readonly resolver: Resolver;
  readonly terms: SpfActivityTerm[];
}): Promise<void> {
  const mechanisms = input.node.record?.mechanisms ?? [];
  for (let index = 0; index < mechanisms.length; index += 1) {
    const mechanism = mechanisms[index];
    if (mechanism === undefined) continue;
    // A non-pass fallback in an include subtree does not set the caller's policy.
    if (input.withinInclude && mechanism.kind === "all" && mechanism.qualifier !== "+") continue;
    const treeTerm = input.node.terms[index];
    const id = `${input.path}:${String(index)}`;
    input.terms.push(
      await activityForMechanism({
        id,
        depth: input.depth,
        domain: input.node.domain,
        mechanism,
        treeTerm,
        observations: input.observations,
        resolver: input.resolver,
      }),
    );
    if (treeTerm?.child !== undefined) {
      await appendNodeTerms({
        ...input,
        node: treeTerm.child,
        depth: input.depth + 1,
        withinInclude: input.withinInclude || mechanism.kind === "include",
        path: `${id}:child`,
      });
    }
  }
  const redirect = input.node.record?.modifiers.find(({ name }) => name === "redirect");
  const redirectTerm = input.node.terms.find(({ kind }) => kind === "redirect");
  if (redirect !== undefined) {
    const id = `${input.path}:redirect`;
    input.terms.push(
      await evaluatedActivity({
        id,
        depth: input.depth,
        domain: input.node.domain,
        term: redirect.raw,
        kind: "redirect",
        source: `v=spf1 ${redirect.raw}`,
        originalOutcome: redirectTerm?.outcome,
        observations: input.observations,
        resolver: input.resolver,
        removableFromRoot: false,
      }),
    );
    if (redirectTerm?.child !== undefined) {
      await appendNodeTerms({
        ...input,
        node: redirectTerm.child,
        depth: input.depth + 1,
        path: `${id}:child`,
      });
    }
  }
}

async function activityForMechanism(input: {
  readonly id: string;
  readonly depth: number;
  readonly domain: string;
  readonly mechanism: SpfMechanism;
  readonly treeTerm: SpfTreeTerm | undefined;
  readonly observations: readonly SpfSourceObservation[];
  readonly resolver: Resolver;
}): Promise<SpfActivityTerm> {
  if (input.mechanism.qualifier !== "+" || input.mechanism.kind === "all") {
    return frozenTerm({
      ...input,
      term: input.mechanism.raw,
      kind: input.mechanism.kind,
      evidence: input.mechanism.qualifier === "+" ? "unavailable" : "not-authorizing",
      matches: [],
      removableFromRoot: false,
    });
  }
  return evaluatedActivity({
    ...input,
    term: input.mechanism.raw,
    kind: input.mechanism.kind,
    source: `v=spf1 ${input.mechanism.raw} -all`,
    originalOutcome: input.treeTerm?.outcome,
    removableFromRoot: input.depth === 0,
  });
}

async function evaluatedActivity(input: {
  readonly id: string;
  readonly depth: number;
  readonly domain: string;
  readonly term: string;
  readonly kind: SpfTreeTerm["kind"];
  readonly source: string;
  readonly originalOutcome: SpfTreeTerm["outcome"] | undefined;
  readonly observations: readonly SpfSourceObservation[];
  readonly resolver: Resolver;
  readonly removableFromRoot: boolean;
}): Promise<SpfActivityTerm> {
  if (
    input.originalOutcome === undefined ||
    ["limited", "non-enumerable", "not-assessable", "ignored"].includes(input.originalOutcome) ||
    (input.originalOutcome === "void" && ["include", "redirect"].includes(input.kind))
  ) {
    return frozenTerm({ ...input, evidence: "unavailable", matches: [] });
  }
  const tracked = new TrackingResolver(
    new RootRecordResolver(input.resolver, input.domain, input.source),
  );
  const analysis = await analyzeSpf({
    domain: input.domain,
    resolver: tracked,
    observedSourceIps: input.observations.map(({ ip }) => ip),
  });
  const selected = new Set(analysis.enumeratedObservedSourceIps);
  const matches = input.observations.filter(({ ip }) => selected.has(ip));
  const evaluated =
    !tracked.failed &&
    analysis.recordState === "valid" &&
    !analysis.hasMacro &&
    analysis.nonEnumerableTerms.length === 0 &&
    analysis.root?.terms[0]?.outcome !== "limited";
  return frozenTerm({
    ...input,
    evidence: evaluated ? (matches.length > 0 ? "observed" : "none-observed") : "unavailable",
    matches,
  });
}

function frozenTerm(input: {
  readonly id: string;
  readonly depth: number;
  readonly domain: string;
  readonly term: string;
  readonly kind: SpfTreeTerm["kind"];
  readonly evidence: SpfActivityEvidence;
  readonly matches: readonly SpfSourceObservation[];
  readonly removableFromRoot: boolean;
}): SpfActivityTerm {
  const entities = new Map<string, SpfActivityEntity>();
  for (const observation of input.matches) {
    const current = entities.get(observation.entityKey);
    entities.set(
      observation.entityKey,
      Object.freeze({
        key: observation.entityKey,
        name: observation.entityName,
        messageCount: addMessages(current?.messageCount ?? 0, observation.messageCount),
      }),
    );
  }
  const ordered = [...entities.values()].sort(
    (left, right) => right.messageCount - left.messageCount || left.name.localeCompare(right.name),
  );
  return Object.freeze({
    id: input.id,
    depth: input.depth,
    domain: input.domain,
    term: input.term,
    kind: input.kind,
    evidence: input.evidence,
    messageCount: ordered.reduce((sum, entity) => addMessages(sum, entity.messageCount), 0),
    entities: Object.freeze(ordered),
    removableFromRoot: input.removableFromRoot && input.evidence === "none-observed",
  });
}

function previewRecord(root: SpfTreeNode | null, removedIds: ReadonlySet<string>): string | null {
  if (root?.record === undefined) return null;
  const mechanisms = root.record.mechanisms
    .filter((_mechanism, index) => !removedIds.has(`root:${String(index)}`))
    .map(({ raw }) => raw);
  return ["v=spf1", ...mechanisms, ...root.record.modifiers.map(({ raw }) => raw)].join(" ");
}

class MemoizedResolver implements Resolver {
  private readonly cache = new Map<string, Promise<DnsResponse>>();

  constructor(private readonly resolver: Resolver) {}

  query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse> {
    const normalized = name.toLowerCase().replace(/\.$/u, "");
    const key = `${normalized}\u0000${type}\u0000${opts?.transport ?? ""}\u0000${opts?.dnssec ? "1" : "0"}\u0000${opts?.checkingDisabled ? "1" : "0"}\u0000${opts?.resolver ?? ""}`;
    const existing = this.cache.get(key);
    if (existing !== undefined) return existing;
    const pending = this.resolver.query(name, type, opts);
    this.cache.set(key, pending);
    return pending;
  }
}

class RootRecordResolver implements Resolver {
  constructor(
    private readonly resolver: Resolver,
    private readonly domain: string,
    private readonly source: string,
  ) {}

  query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse> {
    const normalized = name.toLowerCase().replace(/\.$/u, "");
    if (normalized === this.domain && type === "TXT") {
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: {
          Status: 0,
          Answer: [{ name: `${normalized}.`, type: 16, TTL: 0, data: this.source }],
        },
      });
    }
    if (normalized === this.domain && type === "SPF") {
      return Promise.resolve({ transport: "json", resolver: "primary", message: { Status: 0 } });
    }
    return this.resolver.query(name, type, opts);
  }
}

class TrackingResolver implements Resolver {
  failed = false;

  constructor(private readonly resolver: Resolver) {}

  async query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse> {
    try {
      const response = await this.resolver.query(name, type, opts);
      if (type === "TXT") {
        readTxtAnswer(response);
      } else if (response.transport !== "json" || ![0, 3].includes(response.message.Status)) {
        this.failed = true;
      }
      return response;
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }
}
