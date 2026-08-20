import { decodeTxtPresentation } from '../assessment/checks/txt';
import {
  parseSpfRecord,
  type SpfMechanism,
} from '../assessment/checks/spf/parser';
import { formatIpv6, parseIpv4, parseIpv6 } from '../shared/ip';
import type { Resolver } from '../shared/resolver';

export type PlatformCategory = 'originating-platform' | 'security-gateway';
export type PlatformConfidence = 'verified-at-runtime' | 'candidate';

export interface PlatformSourceMetadata {
  readonly licence: string;
  readonly licenceCompatible: boolean;
  readonly note: string;
}

export interface PublishedRangeSource {
  readonly url: string;
  readonly scope: 'email-egress';
  readonly licence: string;
  readonly licenceCompatible: boolean;
}

/**
 * A project-contributed seed, deliberately limited to a starting hostname.
 * Published general-infrastructure lists are never ranges in this catalogue.
 */
export interface PlatformSeed {
  readonly key: string;
  readonly name: string;
  readonly category: PlatformCategory;
  readonly spfInclude: string | null;
  /** Verified official authentication guidance, or null when none is known. */
  readonly guidanceUrl: string | null;
  readonly confidence: PlatformConfidence;
  readonly publishedRangeSource: PublishedRangeSource | null;
  /** General infrastructure lists are never evidence of mail egress. */
  readonly generalInfrastructureRanges: 'excluded';
  readonly sourceMetadata: PlatformSourceMetadata;
}

export interface PlatformPrefix {
  readonly cidr: string;
  readonly provenance: readonly string[];
  readonly dynamic: boolean;
}

export type ExpansionTruncation =
  | 'lookup-budget'
  | 'depth-limit'
  | 'cycle'
  | 'dns-error'
  | 'no-record'
  | 'invalid-record';

export interface PlatformSpfExpansion {
  readonly platformKey: string;
  readonly refreshedAt: string;
  readonly prefixes: readonly PlatformPrefix[];
  readonly dynamic: boolean;
  readonly truncated: readonly ExpansionTruncation[];
  readonly macroOracleRequired: boolean;
  /** True only when the seed intentionally declares that it has no SPF ranges. */
  readonly intentionalNoRanges: boolean;
}

export interface PlatformSpfExpansionOptions {
  readonly resolver: Resolver;
  readonly now?: () => Date;
  readonly lookupBudget?: number;
  readonly maxDepth?: number;
  /** Known report source IP; enables macro records to be queried as an oracle. */
  readonly observedIp?: string;
}

export interface PlatformPrefixMatch {
  readonly prefix: PlatformPrefix;
  readonly prefixLength: number;
}

/** A global (not tenant-scoped) durable snapshot store supplied by Worker wiring. */
export interface PlatformSpfSnapshotStore {
  read(platformKey: string): Promise<PlatformSpfExpansion | null>;
  write(snapshot: PlatformSpfExpansion): Promise<void>;
}

export interface PlatformSpfRefreshResult {
  readonly snapshot: PlatformSpfExpansion | null;
  readonly refreshed: boolean;
}

const DEFAULT_LOOKUP_BUDGET = 40;
const DEFAULT_MAX_DEPTH = 12;

/**
 * Resolves a seed afresh. Callers should persist the returned global snapshot
 * only after a non-truncated refresh, keeping their previous snapshot as N-1.
 */
export async function expandPlatformSpf(
  seed: PlatformSeed,
  options: PlatformSpfExpansionOptions,
): Promise<PlatformSpfExpansion> {
  const state: ExpansionState = {
    resolver: options.resolver,
    observedIp: options.observedIp,
    lookups: 0,
    lookupBudget: options.lookupBudget ?? DEFAULT_LOOKUP_BUDGET,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    prefixes: [],
    truncated: new Set<ExpansionTruncation>(),
    dynamic: false,
    macroOracleRequired: false,
  };
  if (seed.spfInclude !== null) {
    await expandDomain(seed.spfInclude, [], 0, state);
  }
  return Object.freeze({
    platformKey: seed.key,
    refreshedAt: (options.now ?? (() => new Date()))().toISOString(),
    prefixes: Object.freeze(sortPrefixes(state.prefixes)),
    dynamic: state.dynamic,
    truncated: Object.freeze([...state.truncated].sort()),
    macroOracleRequired: state.macroOracleRequired,
    intentionalNoRanges: seed.spfInclude === null,
  });
}

/**
 * Builds one fresh, globally reusable snapshot. A failed or incomplete DNS
 * traversal never replaces the previous good version, making rollback the
 * default outcome. Scheduling this once per day belongs to coordination.
 */
export async function refreshPlatformSpf(
  seed: PlatformSeed,
  store: PlatformSpfSnapshotStore,
  options: PlatformSpfExpansionOptions,
): Promise<PlatformSpfRefreshResult> {
  const snapshot = await expandPlatformSpf(seed, options);
  if (
    snapshot.truncated.length > 0 ||
    (!snapshot.intentionalNoRanges && snapshot.prefixes.length === 0)
  ) {
    return Object.freeze({
      snapshot: await store.read(seed.key),
      refreshed: false,
    });
  }
  await store.write(snapshot);
  return Object.freeze({ snapshot, refreshed: true });
}

export function matchPlatformPrefix(
  address: string,
  prefixes: readonly PlatformPrefix[],
): PlatformPrefixMatch | null {
  const matches = prefixes
    .map((prefix) => ({ prefix, prefixLength: contains(address, prefix.cidr) }))
    .filter(
      (value): value is PlatformPrefixMatch => value.prefixLength !== null,
    )
    .sort((left, right) => right.prefixLength - left.prefixLength);
  return matches[0] ?? null;
}

interface ExpansionState {
  readonly resolver: Resolver;
  readonly observedIp: string | undefined;
  lookups: number;
  readonly lookupBudget: number;
  readonly maxDepth: number;
  readonly prefixes: PlatformPrefix[];
  readonly truncated: Set<ExpansionTruncation>;
  dynamic: boolean;
  macroOracleRequired: boolean;
}

async function expandDomain(
  domain: string,
  provenance: readonly string[],
  depth: number,
  state: ExpansionState,
): Promise<void> {
  const normalized = normalizeDomain(domain);
  if (normalized === null) {
    state.truncated.add('invalid-record');
    return;
  }
  if (depth > state.maxDepth) {
    state.truncated.add('depth-limit');
    return;
  }
  if (provenance.includes(normalized)) {
    state.truncated.add('cycle');
    return;
  }
  const record = await txtRecord(normalized, state);
  if (record === null) return;
  const parsed = parseSpfRecord(record);
  if (!parsed.ok) {
    state.truncated.add('invalid-record');
    return;
  }
  const nextProvenance = [...provenance, normalized];
  for (const mechanism of parsed.record.mechanisms) {
    if (mechanism.qualifier !== '+') continue;
    await expandMechanism(mechanism, nextProvenance, depth, state);
  }
  const redirect = parsed.record.modifiers.find(
    (modifier) => modifier.name === 'redirect',
  );
  const allTerminatesEvaluation = parsed.record.mechanisms.some(
    (mechanism) => mechanism.kind === 'all',
  );
  if (redirect !== undefined && !allTerminatesEvaluation) {
    const target = resolveMacroDomain(redirect.value, state);
    if (target === null) return;
    await expandDomain(target, nextProvenance, depth + 1, state);
  }
}

async function expandMechanism(
  mechanism: SpfMechanism,
  provenance: readonly string[],
  depth: number,
  state: ExpansionState,
): Promise<void> {
  if (mechanism.kind === 'ip4' || mechanism.kind === 'ip6') {
    const bits = mechanism.kind === 'ip4' ? 32 : 128;
    const cidr = mechanism.kind === 'ip4' ? mechanism.cidr4 : mechanism.cidr6;
    if (mechanism.network === undefined || cidr === undefined) {
      state.truncated.add('invalid-record');
      return;
    }
    addPrefix(
      state,
      canonicalCidr(mechanism.network, bits, cidr),
      provenance,
      false,
    );
    return;
  }
  if (mechanism.kind === 'include') {
    if (mechanism.domainSpec === undefined) {
      state.truncated.add('invalid-record');
      return;
    }
    const target = resolveMacroDomain(mechanism.domainSpec, state);
    if (target !== null)
      await expandDomain(target, provenance, depth + 1, state);
    return;
  }
  if (mechanism.kind === 'a' || mechanism.kind === 'mx') {
    state.dynamic = true;
    const target = mechanism.domainSpec ?? provenance.at(-1);
    if (target === undefined) {
      state.truncated.add('invalid-record');
      return;
    }
    const domain = resolveMacroDomain(target, state);
    if (domain === null) return;
    const names =
      mechanism.kind === 'a' ? [domain] : await mxHosts(domain, state);
    for (const name of names) await expandAddresses(name, provenance, state);
    return;
  }
  // ptr and exists cannot yield a safe static prefix. They are intentionally
  // represented as a per-observed-IP oracle only when their domain-spec has i.
  if (mechanism.hasMacro) resolveMacroDomain(mechanism.domainSpec ?? '', state);
}

async function expandAddresses(
  domain: string,
  provenance: readonly string[],
  state: ExpansionState,
): Promise<void> {
  for (const type of ['A', 'AAAA'] as const) {
    const answer = await queryRecords(domain, type, state);
    if (answer === null) continue;
    for (const value of answer) {
      const valid =
        type === 'A' ? parseIpv4(value) !== null : parseIpv6(value) !== null;
      if (valid)
        addPrefix(
          state,
          canonicalCidr(
            value,
            type === 'A' ? 32 : 128,
            type === 'A' ? 32 : 128,
          ),
          provenance,
          true,
        );
    }
  }
}

async function mxHosts(
  domain: string,
  state: ExpansionState,
): Promise<readonly string[]> {
  const answers = await queryRecords(domain, 'MX', state);
  if (answers === null) return [];
  return answers
    .map((value) => value.trim().split(/\s+/u).at(-1) ?? '')
    .map(normalizeDomain)
    .filter((value): value is string => value !== null);
}

async function txtRecord(
  domain: string,
  state: ExpansionState,
): Promise<string | null> {
  const records = await queryRecords(domain, 'TXT', state);
  if (records === null) return null;
  const candidates = records
    .map((record) => decodeTxtPresentation(record, { allowUnquoted: false }))
    .filter((record): record is string => record !== null)
    .filter((record) => /^v=spf1(?:\s|$)/iu.test(record));
  if (candidates.length === 0) {
    state.truncated.add('no-record');
    return null;
  }
  if (candidates.length > 1) {
    state.truncated.add('invalid-record');
    return null;
  }
  return candidates[0] ?? null;
}

async function queryRecords(
  name: string,
  type: 'A' | 'AAAA' | 'MX' | 'TXT',
  state: ExpansionState,
): Promise<readonly string[] | null> {
  if (state.lookups >= state.lookupBudget) {
    state.truncated.add('lookup-budget');
    return null;
  }
  state.lookups += 1;
  try {
    const response = await state.resolver.query(name, type);
    if (response.transport !== 'json' || response.message.Status !== 0) {
      state.truncated.add('dns-error');
      return null;
    }
    const typeCode =
      type === 'A' ? 1 : type === 'AAAA' ? 28 : type === 'MX' ? 15 : 16;
    return (response.message.Answer ?? [])
      .filter((answer) => answer.type === typeCode)
      .map((answer) => answer.data);
  } catch {
    state.truncated.add('dns-error');
    return null;
  }
}

function resolveMacroDomain(
  value: string,
  state: ExpansionState,
): string | null {
  if (!value.includes('%{')) return normalizeDomain(value);
  state.macroOracleRequired = true;
  const observedIp = state.observedIp;
  if (observedIp === undefined) return null;
  const invalidMacroMarker = '\u0000';
  const expanded = value.replace(
    /%\{([iI])(\d*)([rR]?)([.\-+,/_=]*)\}/gu,
    (
      _whole,
      letter: string,
      digits: string,
      reversed: string,
      delimiters: string,
    ) => {
      const replacement = expandIpMacro(
        observedIp,
        digits,
        reversed !== '',
        delimiters,
        letter === 'I',
      );
      if (replacement === null) {
        return invalidMacroMarker;
      }
      return replacement;
    },
  );
  if (expanded.includes(invalidMacroMarker)) {
    state.truncated.add('invalid-record');
    return null;
  }
  if (expanded.includes('%{')) return null;
  return normalizeDomain(expanded);
}

function expandIpMacro(
  address: string,
  digits: string,
  reversed: boolean,
  delimiters: string,
  urlEscape: boolean,
): string | null {
  const ipv4 = parseIpv4(address);
  let value: string;
  if (ipv4 !== null) {
    value = ipv4.join('.');
  } else {
    const ipv6 = parseIpv6(address);
    if (ipv6 === null) return null;
    value = ipv6
      .flatMap((group) => Array.from(group.toString(16).padStart(4, '0')))
      .join('.');
  }
  const delimiterSet = new Set(delimiters === '' ? ['.'] : delimiters);
  let parts = splitMacroValue(value, delimiterSet);
  if (reversed) parts = parts.reverse();
  if (digits !== '') {
    const limit = BigInt(digits);
    if (limit === 0n) return null;
    if (limit < BigInt(parts.length)) parts = parts.slice(-Number(limit));
  }
  const expanded = parts.join('.');
  return urlEscape ? escapeMacroValue(expanded) : expanded;
}

function splitMacroValue(
  value: string,
  delimiters: ReadonlySet<string>,
): string[] {
  const parts: string[] = [''];
  for (const character of value) {
    if (delimiters.has(character)) {
      parts.push('');
    } else {
      const lastIndex = parts.length - 1;
      parts[lastIndex] = (parts[lastIndex] ?? '') + character;
    }
  }
  return parts;
}

function escapeMacroValue(value: string): string {
  return Array.from(value)
    .map((character) =>
      /^[A-Za-z0-9._~-]$/u.test(character)
        ? character
        : `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    )
    .join('');
}

function addPrefix(
  state: ExpansionState,
  cidr: string | null,
  provenance: readonly string[],
  dynamic: boolean,
): void {
  if (cidr === null) {
    state.truncated.add('invalid-record');
    return;
  }
  const existing = state.prefixes.find((prefix) => prefix.cidr === cidr);
  if (existing !== undefined) {
    const merged = [...new Set([...existing.provenance, ...provenance])].sort();
    state.prefixes.splice(state.prefixes.indexOf(existing), 1, {
      cidr,
      provenance: Object.freeze(merged),
      dynamic: existing.dynamic || dynamic,
    });
    return;
  }
  state.prefixes.push({
    cidr,
    provenance: Object.freeze([...provenance]),
    dynamic,
  });
}

function sortPrefixes(
  prefixes: readonly PlatformPrefix[],
): readonly PlatformPrefix[] {
  return [...prefixes].sort((left, right) =>
    left.cidr.localeCompare(right.cidr),
  );
}

function normalizeDomain(value: string): string | null {
  const domain = value.trim().replace(/\.$/u, '').toLowerCase();
  return domain === '' || domain.length > 253 || domain.includes('..')
    ? null
    : domain;
}

function canonicalCidr(
  address: string,
  bits: number,
  prefixLength: number,
): string | null {
  if (
    (bits !== 32 && bits !== 128) ||
    !Number.isInteger(prefixLength) ||
    prefixLength < 0 ||
    prefixLength > bits
  ) {
    return null;
  }
  if (bits === 32) {
    const parsed = parseIpv4(address);
    if (parsed === null) return null;
    let value = 0;
    for (const octet of parsed) value = value * 256 + octet;
    const mask =
      prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
    const network = value & mask;
    return `${[24, 16, 8, 0].map((shift) => (network >>> shift) & 255).join('.')}/${String(prefixLength)}`;
  }
  const parsed = parseIpv6(address);
  if (parsed === null) return null;
  const value = parsed.reduce(
    (result, group) => (result << 16n) + BigInt(group),
    0n,
  );
  const mask =
    prefixLength === 0 ? 0n : ((1n << 128n) - 1n) << BigInt(128 - prefixLength);
  const network = value & mask;
  const groups = Array.from({ length: 8 }, (_, index) =>
    Number((network >> BigInt((7 - index) * 16)) & 0xffffn),
  );
  return `${formatIpv6(groups)}/${String(prefixLength)}`;
}

function contains(address: string, cidr: string): number | null {
  const parts = cidr.split('/');
  if (parts.length !== 2) return null;
  const [network, lengthText] = parts;
  if (
    network === undefined ||
    lengthText === undefined ||
    !/^(?:0|[1-9]\d*)$/u.test(lengthText)
  ) {
    return null;
  }
  const length = Number(lengthText);
  const familyBits = network.includes(':') ? 128 : 32;
  const addressCidr = canonicalCidr(address, familyBits, length);
  return addressCidr === cidr ? length : null;
}
