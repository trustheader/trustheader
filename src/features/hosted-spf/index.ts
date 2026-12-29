import { parseIpv4, parseIpv6, parseSpfRecord } from "../../assessment/checks/spf/parser";

const LOOKUP_LIMIT_BEFORE_TAIL = 9;
const VOID_LOOKUP_LIMIT = 2;
const ADDRESS_LIMIT = 10;
const MAX_GRAPH_VISITS = 100;
const MAX_TXT_VALUE_BYTES = 1_500;
const HOSTED_TTL = 300 as const;

export class HostedSpfValidationError extends Error {}

export interface HostedSpfTailProposal {
  readonly before: string;
  readonly after: string;
}

export function proposeHostedSpfTail(
  records: readonly string[],
  hostedTarget: string,
): HostedSpfTailProposal {
  if (records.length !== 1) throw validation("Hosted SPF requires exactly one parent SPF record");
  const before = records[0];
  if (before === undefined) throw validation("Hosted SPF parent record is missing");
  if (!validTarget(hostedTarget)) throw validation("Hosted SPF target is invalid");
  const parsed = parseSpfRecord(before);
  if (!parsed.ok) throw validation(parsed.error);
  if (parsed.record.hasMacro) throw validation("SPF macro behaviour cannot be bounded");
  if (parsed.record.modifiers.some(({ name }) => name === "redirect")) {
    throw validation("SPF redirect is not eligible for a tail insertion");
  }
  const modifierNames = parsed.record.modifiers.map(({ name }) => name);
  if (new Set(modifierNames).size !== modifierNames.length) {
    throw validation("Duplicate SPF modifiers are ambiguous");
  }
  const all = parsed.record.mechanisms.filter(({ kind }) => kind === "all");
  if (all.length !== 1) throw validation("SPF record needs one terminal all mechanism");
  const terminal = all[0];
  const terms = before.slice(6).trim().split(/ +/u);
  if (terminal === undefined || terms.at(-1) !== terminal.raw) {
    throw validation("The all mechanism must be the final SPF term");
  }
  const insertion = `include:${hostedTarget}`;
  const insertionKey = insertion.toLowerCase();
  if (terms.some((term) => term.toLowerCase() === insertionKey)) {
    throw validation("Hosted SPF tail is already present");
  }
  const terminalIndex = before.lastIndexOf(terminal.raw);
  if (terminalIndex < 0) throw validation("The terminal SPF mechanism is ambiguous");
  return Object.freeze({
    before,
    after: `${before.slice(0, terminalIndex)}${insertion} ${before.slice(terminalIndex)}`,
  });
}

function validTarget(value: string): boolean {
  if (value.length > 253 || value.includes("%")) return false;
  const labels = value.replace(/\.$/u, "").split(".");
  return (
    labels.length >= 4 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^(?:_spf|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/iu.test(label),
    )
  );
}

export interface HostedSpfGraphNode {
  readonly domain: string;
  readonly records: readonly string[];
  readonly voidLookups?: number;
  readonly addressCounts?: Readonly<Partial<Record<"a" | "mx" | "ptr", number>>>;
}

export interface HostedSpfGraphProof {
  readonly lookupCountBefore: number;
  readonly lookupCountAfter: number;
  readonly voidLookupCount: number;
  readonly graphProofSha256: string;
}

export async function proveHostedSpfGraph(input: {
  readonly root: string;
  readonly nodes: readonly HostedSpfGraphNode[];
}): Promise<HostedSpfGraphProof> {
  const nodes = new Map(input.nodes.map((node) => [normalizeDomain(node.domain), node]));
  if (nodes.size !== input.nodes.length) throw validation("Duplicate SPF graph node");
  let visits = 0;

  function visit(
    domain: string,
    ancestors: ReadonlySet<string>,
  ): { lookups: number; voids: number } {
    const normalized = normalizeDomain(domain);
    if (ancestors.has(normalized)) throw validation("SPF dependency cycle is unsafe");
    visits += 1;
    if (visits > MAX_GRAPH_VISITS) throw validation("SPF dependency graph exceeds its ceiling");
    const node = nodes.get(normalized);
    if (node === undefined) throw validation(`SPF dependency is unavailable: ${normalized}`);
    if (node.records.length !== 1) throw validation("Each SPF dependency needs exactly one record");
    const source = node.records[0];
    if (source === undefined) throw validation("SPF dependency record is missing");
    const parsed = parseSpfRecord(source);
    if (!parsed.ok) throw validation(`Malformed SPF dependency: ${parsed.error}`);
    if (parsed.record.hasMacro) throw validation("SPF dependency macro cannot be bounded");
    const nextAncestors = new Set(ancestors).add(normalized);
    let lookups = 0;
    let voids = requireCount(node.voidLookups ?? 0, "void lookup");
    for (const mechanism of parsed.record.mechanisms) {
      if (!causesLookup(mechanism.kind)) continue;
      lookups += 1;
      if (["a", "mx", "ptr"].includes(mechanism.kind)) {
        const count = node.addressCounts?.[mechanism.kind as "a" | "mx" | "ptr"];
        if (count === undefined) throw validation(`${mechanism.kind} address bound is unavailable`);
        const bounded = requireCount(count, `${mechanism.kind} address`);
        if (bounded > ADDRESS_LIMIT) throw validation(`${mechanism.kind} address bound is unsafe`);
      }
      if (mechanism.kind === "include" && mechanism.domainSpec !== undefined) {
        const child = visit(mechanism.domainSpec, nextAncestors);
        lookups += child.lookups;
        voids += child.voids;
      }
    }
    const redirect = parsed.record.modifiers.find(({ name }) => name === "redirect");
    if (redirect !== undefined) {
      lookups += 1;
      const child = visit(redirect.value, nextAncestors);
      lookups += child.lookups;
      voids += child.voids;
    }
    return { lookups, voids };
  }

  const totals = visit(input.root, new Set());
  if (totals.lookups > LOOKUP_LIMIT_BEFORE_TAIL) {
    throw validation("SPF lookup budget has no room for the hosted tail");
  }
  if (totals.voids > VOID_LOOKUP_LIMIT) throw validation("SPF void lookup budget is unsafe");
  const graphInput = input.nodes
    .map((node) => ({
      domain: normalizeDomain(node.domain),
      records: [...node.records],
      voidLookups: node.voidLookups ?? 0,
      addressCounts: Object.fromEntries(
        Object.entries(node.addressCounts ?? {}).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    }))
    .sort((left, right) => left.domain.localeCompare(right.domain));
  const graphProofSha256 = await sha256Hex(
    JSON.stringify({ root: normalizeDomain(input.root), graphInput }),
  );
  return Object.freeze({
    lookupCountBefore: totals.lookups,
    lookupCountAfter: totals.lookups + 1,
    voidLookupCount: totals.voids,
    graphProofSha256,
  });
}

function causesLookup(kind: string): boolean {
  return ["include", "a", "mx", "ptr", "exists"].includes(kind);
}

function requireCount(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw validation(`${label} count is invalid`);
  return value;
}

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface ParsedNetwork {
  readonly bits: 32 | 128;
  readonly value: bigint;
  readonly prefix: number;
}

export interface PackedHostedSpfRecord {
  readonly sourceCidrs: readonly string[];
  readonly txtValue: string;
  readonly characterStrings: readonly string[];
  readonly ttl: 300;
}

export function packHostedSpfCidrs(sourceCidrs: readonly string[]): PackedHostedSpfRecord {
  if (sourceCidrs.length === 0) throw validation("Hosted SPF needs at least one source CIDR");
  const parsed = sourceCidrs.map(parseNetwork);
  const canonical = parsed.map(formatNetwork);
  if (new Set(canonical).size !== canonical.length)
    throw validation("Hosted SPF CIDRs contain a duplicate");
  const ordered = parsed
    .map((network) => ({ network, text: formatNetwork(network) }))
    .sort(
      (left, right) =>
        left.network.bits - right.network.bits ||
        (left.network.value < right.network.value
          ? -1
          : left.network.value > right.network.value
            ? 1
            : 0) ||
        left.network.prefix - right.network.prefix,
    );
  const txtValue = `v=spf1 ${ordered
    .map(({ network, text }) => `${network.bits === 32 ? "ip4" : "ip6"}:${text}`)
    .join(" ")} -all`;
  if (new TextEncoder().encode(txtValue).byteLength > MAX_TXT_VALUE_BYTES) {
    throw validation("Hosted SPF answer exceeds the conservative response size");
  }
  return Object.freeze({
    sourceCidrs: Object.freeze(ordered.map(({ text }) => text)),
    txtValue,
    characterStrings: Object.freeze(splitCharacterStrings(txtValue)),
    ttl: HOSTED_TTL,
  });
}

function parseNetwork(source: string): ParsedNetwork {
  const parts = source.split("/");
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
    throw validation(`Invalid CIDR: ${source}`);
  }
  const prefix = Number(parts[1]);
  let bits: 32 | 128;
  let value: bigint;
  if (parseIpv4(parts[0]) !== undefined) {
    bits = 32;
    value = BigInt(parseIpv4(parts[0]) ?? 0);
  } else if (parseIpv6(parts[0])) {
    bits = 128;
    value = parseIpv6BigInt(parts[0]);
  } else {
    throw validation(`Invalid CIDR: ${source}`);
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits)
    throw validation(`Invalid CIDR: ${source}`);
  const hostBits = BigInt(bits - prefix);
  const networkValue = hostBits === 0n ? value : (value >> hostBits) << hostBits;
  const network = { bits, value: networkValue, prefix } as const;
  if (isSpecialUse(network)) throw validation(`Unsafe special-use CIDR: ${source}`);
  return network;
}

function parseIpv6BigInt(value: string): bigint {
  const halves = value.toLowerCase().split("::");
  const expandSide = (side: string | undefined): number[] => {
    if (side === undefined || side === "") return [];
    const groups: number[] = [];
    for (const part of side.split(":")) {
      if (part.includes(".")) {
        const ipv4 = parseIpv4(part);
        if (ipv4 === undefined) throw validation(`Invalid IPv6 address: ${value}`);
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };
  const left = expandSide(halves[0]);
  const right = halves.length === 1 ? [] : expandSide(halves[1]);
  const missing = halves.length === 1 ? 0 : 8 - left.length - right.length;
  if (missing < 0 || left.length + missing + right.length !== 8) {
    throw validation(`Invalid IPv6 address: ${value}`);
  }
  const groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  return groups.reduce((result, group) => (result << 16n) | BigInt(group), 0n);
}

const RESERVED_V4: readonly [bigint, number][] = [
  [0x00000000n, 8],
  [0x0a000000n, 8],
  [0x64400000n, 10],
  [0x7f000000n, 8],
  [0xa9fe0000n, 16],
  [0xac100000n, 12],
  [0xc0000000n, 24],
  [0xc0000200n, 24],
  [0xc0586300n, 24],
  [0xc0a80000n, 16],
  [0xc6120000n, 15],
  [0xc6336400n, 24],
  [0xcb007100n, 24],
  [0xe0000000n, 4],
  [0xf0000000n, 4],
];

function isSpecialUse(network: ParsedNetwork): boolean {
  if (network.bits === 32)
    return RESERVED_V4.some(([value, prefix]) =>
      rangesOverlap(network, { bits: 32, value, prefix }),
    );
  const reserved: readonly ParsedNetwork[] = [
    { bits: 128, value: 0n, prefix: 127 },
    { bits: 128, value: 0xfc00n << 112n, prefix: 7 },
    { bits: 128, value: 0xfe80n << 112n, prefix: 10 },
    { bits: 128, value: 0xff00n << 112n, prefix: 8 },
    { bits: 128, value: 0x20010db8n << 96n, prefix: 32 },
    { bits: 128, value: 0xffffn << 32n, prefix: 96 },
  ];
  return reserved.some((candidate) => rangesOverlap(network, candidate));
}

function rangesOverlap(left: ParsedNetwork, right: ParsedNetwork): boolean {
  if (left.bits !== right.bits) return false;
  const leftHost = BigInt(left.bits - left.prefix);
  const rightHost = BigInt(right.bits - right.prefix);
  const leftLast = left.value + ((1n << leftHost) - 1n);
  const rightLast = right.value + ((1n << rightHost) - 1n);
  return left.value <= rightLast && right.value <= leftLast;
}

function formatNetwork(network: ParsedNetwork): string {
  return `${network.bits === 32 ? formatIpv4(network.value) : formatIpv6(network.value)}/${String(network.prefix)}`;
}

function formatIpv4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 255n)).join(".");
}

function formatIpv6(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, index) =>
    Number((value >> BigInt((7 - index) * 16)) & 0xffffn).toString(16),
  );
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length; ) {
    if (groups[index] !== "0") {
      index += 1;
      continue;
    }
    let end = index;
    while (groups[end] === "0") end += 1;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  if (bestLength < 2) return groups.join(":");
  const left = groups.slice(0, bestStart).join(":");
  const right = groups.slice(bestStart + bestLength).join(":");
  return `${left}::${right}`;
}

function splitCharacterStrings(value: string): string[] {
  const output: string[] = [];
  for (let offset = 0; offset < value.length; offset += 255)
    output.push(value.slice(offset, offset + 255));
  return output;
}

function validation(message: string): HostedSpfValidationError {
  return new HostedSpfValidationError(message);
}
