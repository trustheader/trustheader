import type { DnsResponse, RecordType, Resolver } from "../../../shared/resolver";
import type { AssessmentExecutionContext } from "../../context";
import { getAssessmentRunStore } from "../../registry";
import { decodeTxtPresentation, readTxtAnswer } from "../txt";
import {
  type ParsedSpfRecord,
  parseIpv4,
  parseIpv6,
  parseSpfRecord,
  type SpfMechanism,
} from "./parser";

export type SpfAssessmentContext = Pick<
  AssessmentExecutionContext,
  "domain" | "resolver" | "observedSourceIps"
>;

export type SpfRecordState = "valid" | "absent" | "malformed" | "multiple" | "dns-error";

export type PtrAddressLimitStatus = "within-limit" | "exceeded" | "not-assessable";

export interface SpfTreeTerm {
  readonly term: string;
  readonly kind: SpfMechanism["kind"] | "redirect";
  readonly lookup: boolean;
  readonly outcome:
    | "evaluated"
    | "void"
    | "limited"
    | "non-enumerable"
    | "not-assessable"
    | "ignored";
  readonly child?: SpfTreeNode;
}

export interface SpfTreeNode {
  readonly domain: string;
  readonly via: "root" | "include" | "redirect";
  readonly state: SpfRecordState | "recursion-loop";
  readonly record?: ParsedSpfRecord;
  readonly terms: readonly SpfTreeTerm[];
}

export interface OverBroadPrefix {
  readonly source: string;
  readonly addresses: string;
  readonly reason: string;
}

export type SpfPolicyStrength = "critical" | "gap" | "softfail" | "fail";

export interface BrokenSpfIndirection {
  readonly via: "include" | "redirect";
  readonly domain: string;
  readonly state: "absent" | "malformed" | "multiple";
}

export interface SpfAnalysis {
  readonly domain: string;
  readonly observedSourceIps: readonly string[];
  readonly recordState: SpfRecordState;
  readonly recordError: string | null;
  readonly legacySpfRr: boolean;
  readonly root: SpfTreeNode | null;
  readonly brokenIndirections: readonly BrokenSpfIndirection[];
  readonly lookupCount: number;
  readonly lookupLimitExceeded: boolean;
  readonly voidLookupCount: number;
  readonly voidLookupLimitExceeded: boolean;
  readonly mxAddressLimitExceeded: boolean;
  readonly ptrAddressLimitStatus: PtrAddressLimitStatus;
  readonly ptrDeprecated: boolean;
  readonly recursionLoop: boolean;
  readonly policyStrength: SpfPolicyStrength | null;
  readonly authorizedIpv4Addresses: string;
  readonly authorizedIpv6Addresses: string;
  /** Current DNS-derived literal terms suitable for a review-only flattening draft. */
  readonly enumeratedIpv4Terms: readonly string[];
  readonly enumeratedIpv6Terms: readonly string[];
  /** Report-observed source IPs retained by those literal terms at analysis time. */
  readonly enumeratedObservedSourceIps: readonly string[];
  readonly overBroadPrefixes: readonly OverBroadPrefix[];
  readonly dynamicAuthorization: boolean;
  readonly hasMacro: boolean;
  readonly nonEnumerableTerms: readonly string[];
  readonly likelyFlattened: boolean;
  readonly flatteningDetail: string | null;
}

interface MutableAnalysis {
  lookupCount: number;
  lookupLimitExceeded: boolean;
  voidLookupCount: number;
  mxAddressLimitExceeded: boolean;
  ptrAddressLimitStatus: PtrAddressLimitStatus;
  ptrAddressLimitPromise?: Promise<boolean>;
  ptrDeprecated: boolean;
  recursionLoop: boolean;
  brokenIndirections: BrokenSpfIndirection[];
  legacySpfRr: boolean;
  dynamicAuthorization: boolean;
  hasMacro: boolean;
  nonEnumerableTerms: Set<string>;
  overBroadPrefixes: OverBroadPrefix[];
  ipv4Ranges: AddressRange[];
  ipv6Ranges: AddressRange[];
  enumeratedIpv4Ranges: AddressRange[];
  enumeratedIpv6Ranges: AddressRange[];
}

interface AddressRange {
  readonly first: bigint;
  readonly last: bigint;
}

interface LoadedRecord {
  readonly state: SpfRecordState;
  readonly error: string | null;
  readonly record?: ParsedSpfRecord;
  readonly legacy: boolean;
}

const LOOKUP_LIMIT = 10;
const VOID_LOOKUP_LIMIT = 2;
const ADDRESS_LOOKUP_LIMIT = 10;
const MAX_PTR_SOURCE_IPS = 20;
const FLATTENED_IP_MECHANISM_THRESHOLD = 5;

const spfRunCacheKey = {};

export async function analyzeSpf(context: SpfAssessmentContext): Promise<SpfAnalysis> {
  const runCache = getAssessmentRunStore(
    spfRunCacheKey,
    () => new Map<Resolver, Map<string, Promise<SpfAnalysis>>>(),
  );
  if (runCache === undefined) {
    return performAnalyzeSpf(context);
  }

  const domain = normalizeDomain(context.domain);
  const observedSourceIps = [...new Set(context.observedSourceIps ?? [])];
  const cacheKey = JSON.stringify([domain, observedSourceIps]);
  let byKey = runCache.get(context.resolver);
  if (byKey === undefined) {
    byKey = new Map<string, Promise<SpfAnalysis>>();
    runCache.set(context.resolver, byKey);
  }
  const cached = byKey.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const analysis = performAnalyzeSpf(context).then(
    (result) => result,
    (error: unknown) => {
      byKey.delete(cacheKey);
      throw error;
    },
  );
  byKey.set(cacheKey, analysis);
  return analysis;
}

async function performAnalyzeSpf(context: SpfAssessmentContext): Promise<SpfAnalysis> {
  const state: MutableAnalysis = {
    lookupCount: 0,
    lookupLimitExceeded: false,
    voidLookupCount: 0,
    mxAddressLimitExceeded: false,
    ptrAddressLimitStatus: "within-limit",
    ptrDeprecated: false,
    recursionLoop: false,
    brokenIndirections: [],
    legacySpfRr: false,
    dynamicAuthorization: false,
    hasMacro: false,
    nonEnumerableTerms: new Set<string>(),
    overBroadPrefixes: [],
    ipv4Ranges: [],
    ipv6Ranges: [],
    enumeratedIpv4Ranges: [],
    enumeratedIpv6Ranges: [],
  };
  const domain = normalizeDomain(context.domain);
  const loaded = await loadRecord(context.resolver, domain);
  state.legacySpfRr = loaded.legacy;

  let root: SpfTreeNode | null = null;
  if (loaded.state === "valid" && loaded.record !== undefined) {
    root = await walkRecord(
      context.resolver,
      domain,
      "root",
      loaded,
      state,
      new Set<string>(),
      true,
      context.observedSourceIps ?? [],
    );
  }

  const policyStrength = root === null ? null : classifyTreePolicy(root);
  const likelyFlattened = loaded.record === undefined ? false : isLikelyFlattened(loaded.record);

  return Object.freeze({
    domain,
    observedSourceIps: Object.freeze([...new Set(context.observedSourceIps ?? [])]),
    recordState: loaded.state,
    recordError: loaded.error,
    legacySpfRr: state.legacySpfRr,
    root,
    brokenIndirections: Object.freeze(state.brokenIndirections),
    lookupCount: state.lookupCount,
    lookupLimitExceeded: state.lookupLimitExceeded,
    voidLookupCount: state.voidLookupCount,
    voidLookupLimitExceeded: state.voidLookupCount > VOID_LOOKUP_LIMIT,
    mxAddressLimitExceeded: state.mxAddressLimitExceeded,
    ptrAddressLimitStatus: state.ptrAddressLimitStatus,
    ptrDeprecated: state.ptrDeprecated,
    recursionLoop: state.recursionLoop,
    policyStrength,
    authorizedIpv4Addresses: unionSize(state.ipv4Ranges).toString(),
    authorizedIpv6Addresses: unionSize(state.ipv6Ranges).toString(),
    enumeratedIpv4Terms: Object.freeze(formatRanges(state.enumeratedIpv4Ranges, "ip4")),
    enumeratedIpv6Terms: Object.freeze(formatRanges(state.enumeratedIpv6Ranges, "ip6")),
    enumeratedObservedSourceIps: Object.freeze(
      [...new Set(context.observedSourceIps ?? [])].filter((sourceIp) =>
        isCoveredByRanges(sourceIp, state.enumeratedIpv4Ranges, state.enumeratedIpv6Ranges),
      ),
    ),
    overBroadPrefixes: Object.freeze(state.overBroadPrefixes),
    dynamicAuthorization: state.dynamicAuthorization,
    hasMacro: state.hasMacro,
    nonEnumerableTerms: Object.freeze([...state.nonEnumerableTerms]),
    likelyFlattened,
    flatteningDetail: likelyFlattened
      ? `At least ${String(FLATTENED_IP_MECHANISM_THRESHOLD)} literal IP mechanisms and no dynamic indirection suggest a flattened record; copied provider ranges can become stale when upstream infrastructure changes.`
      : null,
  });
}

async function walkRecord(
  resolver: Resolver,
  domain: string,
  via: SpfTreeNode["via"],
  loaded: LoadedRecord,
  state: MutableAnalysis,
  ancestors: Set<string>,
  authorize: boolean,
  observedSourceIps: readonly string[],
): Promise<SpfTreeNode> {
  if (ancestors.has(domain)) {
    state.recursionLoop = true;
    return freezeNode({ domain, via, state: "recursion-loop", terms: [] });
  }
  if (loaded.state !== "valid" || loaded.record === undefined) {
    return freezeNode({ domain, via, state: loaded.state, terms: [] });
  }

  const path = new Set(ancestors);
  path.add(domain);
  const terms: SpfTreeTerm[] = [];
  const record = loaded.record;
  state.hasMacro ||= record.hasMacro;
  for (const ptr of record.mechanisms.filter(({ kind }) => kind === "ptr")) {
    state.ptrDeprecated = true;
    if (observedSourceIps.length === 0) {
      state.ptrAddressLimitStatus = "not-assessable";
    }
    state.nonEnumerableTerms.add(ptr.raw);
  }
  const hasAll = record.mechanisms.some(({ kind }) => kind === "all");

  for (const mechanism of record.mechanisms) {
    if (mechanism.kind === "all") {
      if (authorize && mechanism.qualifier === "+") {
        addRange(state.ipv4Ranges, 0n, 32, 0);
        addRange(state.ipv6Ranges, 0n, 128, 0);
      }
      terms.push(
        freezeTerm({
          term: mechanism.raw,
          kind: mechanism.kind,
          lookup: false,
          outcome: "evaluated",
        }),
      );
      break;
    }

    if (!causesLookup(mechanism.kind)) {
      addLiteralNetwork(mechanism, authorize, state);
      terms.push(
        freezeTerm({
          term: mechanism.raw,
          kind: mechanism.kind,
          lookup: false,
          outcome: "evaluated",
        }),
      );
      continue;
    }

    const lookupAllowed = consumeLookup(state);
    if (!lookupAllowed) {
      terms.push(
        freezeTerm({
          term: mechanism.raw,
          kind: mechanism.kind,
          lookup: true,
          outcome: "limited",
        }),
      );
      break;
    }

    terms.push(
      await evaluateLookupMechanism(
        resolver,
        domain,
        mechanism,
        state,
        path,
        authorize,
        observedSourceIps,
      ),
    );
  }

  const redirect = record.modifiers.find(({ name }) => name === "redirect");
  if (redirect !== undefined) {
    if (hasAll) {
      terms.push(
        freezeTerm({
          term: redirect.raw,
          kind: "redirect",
          lookup: false,
          outcome: "ignored",
        }),
      );
    } else if (!consumeLookup(state)) {
      terms.push(
        freezeTerm({
          term: redirect.raw,
          kind: "redirect",
          lookup: true,
          outcome: "limited",
        }),
      );
    } else if (redirect.hasMacro) {
      state.hasMacro = true;
      state.nonEnumerableTerms.add(redirect.raw);
      terms.push(
        freezeTerm({
          term: redirect.raw,
          kind: "redirect",
          lookup: true,
          outcome: "non-enumerable",
        }),
      );
    } else {
      const target = normalizeDomain(redirect.value);
      const childRecord = await loadRecord(resolver, target);
      state.legacySpfRr ||= childRecord.legacy;
      if (childRecord.state === "absent") state.voidLookupCount += 1;
      if (
        childRecord.state === "absent" ||
        childRecord.state === "malformed" ||
        childRecord.state === "multiple"
      ) {
        state.brokenIndirections.push(
          Object.freeze({ via: "redirect", domain: target, state: childRecord.state }),
        );
      }
      const child = await walkRecord(
        resolver,
        target,
        "redirect",
        childRecord,
        state,
        path,
        authorize,
        observedSourceIps,
      );
      terms.push(
        freezeTerm({
          term: redirect.raw,
          kind: "redirect",
          lookup: true,
          outcome: childRecord.state === "absent" ? "void" : "evaluated",
          child,
        }),
      );
    }
  }

  return freezeNode({
    domain,
    via,
    state: "valid",
    record,
    terms,
  });
}

async function evaluateLookupMechanism(
  resolver: Resolver,
  domain: string,
  mechanism: SpfMechanism,
  state: MutableAnalysis,
  path: Set<string>,
  authorize: boolean,
  observedSourceIps: readonly string[],
): Promise<SpfTreeTerm> {
  if (mechanism.kind === "ptr") {
    state.ptrDeprecated = true;
    state.nonEnumerableTerms.add(mechanism.raw);
    const assessable = await checkPtrAddressLimit(resolver, observedSourceIps, state);
    return freezeTerm({
      term: mechanism.raw,
      kind: mechanism.kind,
      lookup: true,
      outcome: assessable ? "non-enumerable" : "not-assessable",
    });
  }

  if (mechanism.hasMacro) {
    state.hasMacro = true;
    state.nonEnumerableTerms.add(mechanism.raw);
    if (
      mechanism.kind === "exists" &&
      /%\{i(?:\d*r)?(?:[.\-+,/_=]*)\}/i.test(mechanism.domainSpec ?? "")
    ) {
      state.dynamicAuthorization = true;
    }
    return freezeTerm({
      term: mechanism.raw,
      kind: mechanism.kind,
      lookup: true,
      outcome: "non-enumerable",
    });
  }

  if (mechanism.kind === "include") {
    const target = normalizeDomain(mechanism.domainSpec ?? domain);
    const childRecord = await loadRecord(resolver, target);
    state.legacySpfRr ||= childRecord.legacy;
    if (childRecord.state === "absent") state.voidLookupCount += 1;
    if (
      childRecord.state === "absent" ||
      childRecord.state === "malformed" ||
      childRecord.state === "multiple"
    ) {
      state.brokenIndirections.push(
        Object.freeze({ via: "include", domain: target, state: childRecord.state }),
      );
    }
    const child = await walkRecord(
      resolver,
      target,
      "include",
      childRecord,
      state,
      path,
      authorize && mechanism.qualifier === "+",
      observedSourceIps,
    );
    return freezeTerm({
      term: mechanism.raw,
      kind: mechanism.kind,
      lookup: true,
      outcome: childRecord.state === "absent" ? "void" : "evaluated",
      child,
    });
  }

  if (mechanism.kind === "a") {
    const target = normalizeDomain(mechanism.domainSpec ?? domain);
    const addresses = await resolveAddresses(resolver, target);
    if (addresses.void) state.voidLookupCount += 1;
    if (authorize && mechanism.qualifier === "+") {
      addResolvedAddresses(mechanism, addresses, state);
    }
    return evaluatedTerm(mechanism, addresses.void);
  }

  if (mechanism.kind === "mx") {
    const target = normalizeDomain(mechanism.domainSpec ?? domain);
    const mx = await queryData(resolver, target, "MX");
    if (mx.state === "void") state.voidLookupCount += 1;
    const hosts = mx.data.map(mxHostname).filter(isString);
    if (hosts.length > ADDRESS_LOOKUP_LIMIT) {
      state.mxAddressLimitExceeded = true;
      return evaluatedTerm(mechanism, mx.state === "void");
    }
    for (const host of hosts) {
      const addresses = await resolveAddresses(resolver, host);
      if (authorize && mechanism.qualifier === "+") {
        addResolvedAddresses(mechanism, addresses, state);
      }
    }
    return evaluatedTerm(mechanism, mx.state === "void");
  }

  const target = normalizeDomain(mechanism.domainSpec ?? domain);
  const exists = await queryData(resolver, target, "A");
  if (exists.state === "void") state.voidLookupCount += 1;
  state.nonEnumerableTerms.add(mechanism.raw);
  if (exists.data.length > 0 && authorize && mechanism.qualifier === "+") {
    addRange(state.ipv4Ranges, 0n, 32, 0);
    addRange(state.ipv6Ranges, 0n, 128, 0);
  }
  return freezeTerm({
    term: mechanism.raw,
    kind: mechanism.kind,
    lookup: true,
    outcome: exists.state === "void" ? "void" : "non-enumerable",
  });
}

async function checkPtrAddressLimit(
  resolver: Resolver,
  observedSourceIps: readonly string[],
  state: MutableAnalysis,
): Promise<boolean> {
  state.ptrAddressLimitPromise ??= evaluatePtrAddressLimit(resolver, observedSourceIps, state);
  return state.ptrAddressLimitPromise;
}

async function evaluatePtrAddressLimit(
  resolver: Resolver,
  observedSourceIps: readonly string[],
  state: MutableAnalysis,
): Promise<boolean> {
  if (observedSourceIps.length === 0) {
    state.ptrAddressLimitStatus = "not-assessable";
    return false;
  }

  let inconclusive = observedSourceIps.length > MAX_PTR_SOURCE_IPS;
  let exceeded = false;
  for (const sourceIp of observedSourceIps.slice(0, MAX_PTR_SOURCE_IPS)) {
    const reverse = reverseLookupForAddress(sourceIp);
    if (reverse === undefined) {
      inconclusive = true;
      continue;
    }
    const ptr = await queryData(resolver, reverse.name, "PTR");
    if (ptr.state === "error") {
      inconclusive = true;
      continue;
    }
    const hostnames = ptr.data.map(ptrHostname).filter(isString);
    if (hostnames.length > ADDRESS_LOOKUP_LIMIT) {
      exceeded = true;
    }
  }
  state.ptrAddressLimitStatus = exceeded
    ? "exceeded"
    : inconclusive
      ? "not-assessable"
      : "within-limit";
  return exceeded || !inconclusive;
}

function addLiteralNetwork(
  mechanism: SpfMechanism,
  authorize: boolean,
  state: MutableAnalysis,
): void {
  if (!authorize || mechanism.qualifier !== "+" || mechanism.network === undefined) {
    return;
  }
  if (mechanism.kind === "ip4") {
    const address = parseIpv4(mechanism.network);
    if (address !== undefined) {
      addRange(state.ipv4Ranges, BigInt(address), 32, mechanism.cidr4 ?? 32);
      addRange(state.enumeratedIpv4Ranges, BigInt(address), 32, mechanism.cidr4 ?? 32);
      flagBroad(mechanism, 32, mechanism.cidr4 ?? 32, state);
    }
  } else if (mechanism.kind === "ip6") {
    const address = ipv6ToBigInt(mechanism.network);
    if (address !== undefined) {
      addRange(state.ipv6Ranges, address, 128, mechanism.cidr6 ?? 128);
      addRange(state.enumeratedIpv6Ranges, address, 128, mechanism.cidr6 ?? 128);
      flagBroad(mechanism, 128, mechanism.cidr6 ?? 128, state);
    }
  }
}

function addResolvedAddresses(
  mechanism: SpfMechanism,
  addresses: ResolvedAddresses,
  state: MutableAnalysis,
): void {
  const cidr4 = mechanism.cidr4 ?? 32;
  const cidr6 = mechanism.cidr6 ?? 128;
  for (const address of addresses.ipv4) {
    const parsed = parseIpv4(address);
    if (parsed !== undefined) {
      addRange(state.ipv4Ranges, BigInt(parsed), 32, cidr4);
      addRange(state.enumeratedIpv4Ranges, BigInt(parsed), 32, cidr4);
    }
  }
  for (const address of addresses.ipv6) {
    const parsed = ipv6ToBigInt(address);
    if (parsed !== undefined) {
      addRange(state.ipv6Ranges, parsed, 128, cidr6);
      addRange(state.enumeratedIpv6Ranges, parsed, 128, cidr6);
    }
  }
  if (addresses.ipv4.length > 0) flagBroad(mechanism, 32, cidr4, state);
  if (addresses.ipv6.length > 0) flagBroad(mechanism, 128, cidr6, state);
}

function flagBroad(
  mechanism: SpfMechanism,
  bits: 32 | 128,
  prefix: number,
  state: MutableAnalysis,
): void {
  const threshold = bits === 32 ? 8 : 32;
  if (prefix > threshold) return;
  const addresses = 1n << BigInt(bits - prefix);
  const source = mechanism.raw;
  if (state.overBroadPrefixes.some((item) => item.source === source)) return;
  state.overBroadPrefixes.push(
    Object.freeze({
      source,
      addresses: addresses.toString(),
      reason:
        bits === 32
          ? "IPv4 prefixes at /8 or shorter authorize at least 16,777,216 addresses."
          : "IPv6 prefixes at /32 or shorter authorize at least 2^96 addresses.",
    }),
  );
}

interface ResolvedAddresses {
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
  readonly void: boolean;
}

async function resolveAddresses(resolver: Resolver, domain: string): Promise<ResolvedAddresses> {
  const [a, aaaa] = await Promise.all([
    queryData(resolver, domain, "A"),
    queryData(resolver, domain, "AAAA"),
  ]);
  return {
    ipv4: a.data.filter((value) => parseIpv4(value) !== undefined),
    ipv6: aaaa.data.filter(parseIpv6),
    void: a.state === "void" && aaaa.state === "void",
  };
}

async function loadRecord(resolver: Resolver, domain: string): Promise<LoadedRecord> {
  const [txt, legacy] = await Promise.all([
    queryData(resolver, domain, "TXT"),
    queryData(resolver, domain, "SPF"),
  ]);
  if (txt.state === "error") {
    return {
      state: "dns-error",
      error: "DNS TXT lookup failed.",
      legacy: false,
    };
  }

  const legacySpfRr = legacy.data.some((data) => {
    const decoded = decodeTxtRdata(data);
    return decoded.ok && isSpfVersionRecord(decoded.value);
  });
  const candidates = txt.data.filter(isSpfVersionRecord);

  if (candidates.length === 0) {
    return { state: "absent", error: null, legacy: legacySpfRr };
  }
  if (candidates.length > 1) {
    return {
      state: "multiple",
      error: "More than one SPF TXT record was selected.",
      legacy: legacySpfRr,
    };
  }
  const selected = candidates.at(0);
  if (selected === undefined) {
    return { state: "absent", error: null, legacy: legacySpfRr };
  }
  const parsed = parseSpfRecord(selected);
  if (!parsed.ok) {
    return { state: "malformed", error: parsed.error, legacy: legacySpfRr };
  }
  return {
    state: "valid",
    error: null,
    record: parsed.record,
    legacy: legacySpfRr,
  };
}

async function queryData(
  resolver: Resolver,
  name: string,
  type: RecordType,
): Promise<{
  readonly state: "answer" | "void" | "error";
  readonly data: string[];
}> {
  let response: DnsResponse;
  try {
    response = await resolver.query(name, type);
    if (type === "TXT") {
      const { records } = readTxtAnswer(response);
      return { state: records.length === 0 ? "void" : "answer", data: [...records] };
    }
  } catch {
    return { state: "error", data: [] };
  }
  if (response.transport !== "json") return { state: "error", data: [] };
  if (response.message.Status === 3) return { state: "void", data: [] };
  if (response.message.Status !== 0) return { state: "error", data: [] };
  const data = (response.message.Answer ?? [])
    .filter((record) => record.type === recordTypeCode(type))
    .map((record) => record.data);
  return { state: data.length === 0 ? "void" : "answer", data };
}

function recordTypeCode(type: RecordType): number {
  const codes: Partial<Record<RecordType, number>> = {
    A: 1,
    PTR: 12,
    MX: 15,
    TXT: 16,
    AAAA: 28,
    SPF: 99,
  };
  return codes[type] ?? -1;
}

function decodeTxtRdata(
  data: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  const value = decodeTxtPresentation(data, { allowUnquoted: true });
  return value === null ? { ok: false } : { ok: true, value };
}

function isSpfVersionRecord(value: string): boolean {
  return /^v=spf1(?: |$)/i.test(value);
}

function classifyPolicy(record: ParsedSpfRecord): SpfPolicyStrength {
  const all = record.mechanisms.find(({ kind }) => kind === "all");
  if (all === undefined || all.qualifier === "?") return "gap";
  if (all.qualifier === "+") return "critical";
  return all.qualifier === "~" ? "softfail" : "fail";
}

function classifyTreePolicy(node: SpfTreeNode): SpfPolicyStrength {
  const record = node.record;
  const all = record?.mechanisms.find(({ kind }) => kind === "all");
  if (all !== undefined && record !== undefined) return classifyPolicy(record);
  const redirected = node.terms.find(({ kind }) => kind === "redirect")?.child;
  return redirected === undefined ? "gap" : classifyTreePolicy(redirected);
}

function isLikelyFlattened(record: ParsedSpfRecord): boolean {
  const literalCount = record.mechanisms.filter(
    ({ kind }) => kind === "ip4" || kind === "ip6",
  ).length;
  const hasIndirection = record.mechanisms.some(({ kind }) =>
    ["include", "a", "mx", "ptr", "exists"].includes(kind),
  );
  const hasRedirect = record.modifiers.some(({ name }) => name === "redirect");
  return literalCount >= FLATTENED_IP_MECHANISM_THRESHOLD && !hasIndirection && !hasRedirect;
}

function causesLookup(kind: SpfMechanism["kind"]): boolean {
  return ["include", "a", "mx", "ptr", "exists"].includes(kind);
}

function consumeLookup(state: MutableAnalysis): boolean {
  state.lookupCount += 1;
  if (state.lookupCount <= LOOKUP_LIMIT) return true;
  state.lookupLimitExceeded = true;
  return false;
}

function evaluatedTerm(mechanism: SpfMechanism, isVoid: boolean): SpfTreeTerm {
  return freezeTerm({
    term: mechanism.raw,
    kind: mechanism.kind,
    lookup: true,
    outcome: isVoid ? "void" : "evaluated",
  });
}

function mxHostname(value: string): string | undefined {
  const match = /^\d+\s+([^\s]+)\.?$/.exec(value.trim());
  const host = match?.[1]?.replace(/\.$/, "").toLowerCase();
  return host === undefined || host === "" ? undefined : host;
}

interface ReverseLookup {
  readonly name: string;
}

function reverseLookupForAddress(value: string): ReverseLookup | undefined {
  const ipv4 = parseIpv4(value);
  if (ipv4 !== undefined) {
    const octets = [24, 16, 8, 0].map((shift) => (ipv4 >>> shift) & 255);
    return {
      name: `${octets.reverse().join(".")}.in-addr.arpa`,
    };
  }
  const ipv6 = ipv6ToBigInt(value);
  if (ipv6 === undefined) return undefined;
  return {
    name: `${ipv6.toString(16).padStart(32, "0").split("").reverse().join(".")}.ip6.arpa`,
  };
}

function ptrHostname(value: string): string | undefined {
  const hostname = value.trim().replace(/\.$/, "").toLowerCase();
  if (hostname === "" || hostname.length > 253 || hostname.includes("..")) {
    return undefined;
  }
  const labels = hostname.split(".");
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? hostname
    : undefined;
}

function normalizeDomain(value: string): string {
  return value.toLowerCase().replace(/\.$/, "");
}

function addRange(ranges: AddressRange[], address: bigint, bits: 32 | 128, prefix: number): void {
  const hostBits = BigInt(bits - prefix);
  const size = 1n << hostBits;
  const first = (address / size) * size;
  ranges.push({ first, last: first + size - 1n });
}

function formatRanges(ranges: readonly AddressRange[], kind: "ip4" | "ip6"): string[] {
  const bits = kind === "ip4" ? 32 : 128;
  const unique = new Map<string, AddressRange>();
  for (const range of ranges) {
    const size = range.last - range.first + 1n;
    const prefix = bits - (size.toString(2).length - 1);
    const value = `${range.first.toString()}/${String(prefix)}`;
    unique.set(value, range);
  }

  const ordered = [...unique.values()].sort((left, right) =>
    left.first < right.first
      ? -1
      : left.first > right.first
        ? 1
        : left.last > right.last
          ? -1
          : left.last < right.last
            ? 1
            : 0,
  );
  const retained = ordered.filter(
    (range, index) => !ordered.slice(0, index).some((prior) => prior.last >= range.last),
  );
  return retained.map((range) => {
    const size = range.last - range.first + 1n;
    const prefix = bits - (size.toString(2).length - 1);
    const address = kind === "ip4" ? ipv4FromBigInt(range.first) : ipv6FromBigInt(range.first);
    const suffix = prefix === bits ? "" : `/${String(prefix)}`;
    return `${kind}:${address}${suffix}`;
  });
}

function isCoveredByRanges(
  sourceIp: string,
  ipv4Ranges: readonly AddressRange[],
  ipv6Ranges: readonly AddressRange[],
): boolean {
  const ipv4 = parseIpv4(sourceIp);
  if (ipv4 !== undefined) {
    return ipv4Ranges.some((range) => range.first <= BigInt(ipv4) && BigInt(ipv4) <= range.last);
  }
  const ipv6 = ipv6ToBigInt(sourceIp);
  return (
    ipv6 !== undefined && ipv6Ranges.some((range) => range.first <= ipv6 && ipv6 <= range.last)
  );
}

function ipv4FromBigInt(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => ((value >> shift) & 255n).toString()).join(".");
}

function ipv6FromBigInt(value: bigint): string {
  const hex = value.toString(16).padStart(32, "0");
  return Array.from({ length: 8 }, (_, index) => hex.slice(index * 4, index * 4 + 4)).join(":");
}

function unionSize(ranges: readonly AddressRange[]): bigint {
  if (ranges.length === 0) return 0n;
  const ordered = [...ranges].sort((left, right) =>
    left.first < right.first ? -1 : left.first > right.first ? 1 : 0,
  );
  const initial = ordered.at(0);
  if (initial === undefined) return 0n;
  let first = initial.first;
  let last = initial.last;
  let total = 0n;
  for (const range of ordered.slice(1)) {
    if (range.first <= last + 1n) {
      if (range.last > last) last = range.last;
      continue;
    }
    total += last - first + 1n;
    first = range.first;
    last = range.last;
  }
  return total + last - first + 1n;
}

function ipv6ToBigInt(value: string): bigint | undefined {
  if (!parseIpv6(value)) return undefined;
  const [leftText = "", rightText = ""] = value.split("::");
  const left = ipv6NumericGroups(leftText);
  const right = ipv6NumericGroups(rightText);
  if (left === undefined || right === undefined) return undefined;
  const groups = value.includes("::")
    ? [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
    : left;
  return groups.reduce((result, group) => (result << 16n) + BigInt(group), 0n);
}

function ipv6NumericGroups(value: string): number[] | undefined {
  if (value === "") return [];
  const groups: number[] = [];
  for (const part of value.split(":")) {
    if (part.includes(".")) {
      const ipv4 = parseIpv4(part);
      if (ipv4 === undefined) return undefined;
      groups.push(Math.floor(ipv4 / 65_536), ipv4 % 65_536);
    } else {
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

function freezeNode(node: SpfTreeNode): SpfTreeNode {
  return Object.freeze({ ...node, terms: Object.freeze([...node.terms]) });
}

function freezeTerm(term: SpfTreeTerm): SpfTreeTerm {
  return Object.freeze(term);
}

function isString(value: string | undefined): value is string {
  return value !== undefined;
}
