import {
  createSeededSendingPlatformCatalogueAccessor,
  platformSeedsFromCatalogue,
} from "../reference-data/sending-platform-catalogue";
import type { SendingPlatformCatalogueAccessor } from "../reference-data/sending-platform-catalogue-contract";
import {
  VersionedDatasetCache,
  type VersionedR2Bucket,
  VersionedR2Dataset,
} from "../reference-data/versioned-r2";
import { parseIpv4, parseIpv6 } from "../shared/ip";
import type { Resolver } from "../shared/resolver";

import {
  type ExpansionTruncation,
  expandPlatformSpf,
  matchPlatformPrefix,
  type PlatformCategory,
  type PlatformPrefix,
  type PlatformSeed,
  type PlatformSpfExpansion,
} from "./sending-platforms";

/**
 * One shared R2 dataset holds every verified platform tree. There is
 * deliberately no tenant component in this prefix: SPF ranges identify a
 * platform, not an account, and the snapshot is shared by every tenant.
 */
export const PLATFORM_SPF_DATASET_PREFIX = "sending-platform-spf";
export const PLATFORM_SPF_DATASET_FORMAT = "platform-spf-v1";

const moduleCache = new VersionedDatasetCache<PlatformSpfDataset>();
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface PlatformSpfDatasetEntry {
  readonly key: string;
  readonly name: string;
  readonly category: PlatformCategory;
  readonly spfInclude: string | null;
  readonly guidanceUrl: string | null;
  readonly verifiedAtRuntime: true;
  readonly expansion: PlatformSpfExpansion;
}

export interface PlatformSpfDataset {
  readonly format: typeof PLATFORM_SPF_DATASET_FORMAT;
  readonly refreshedAt: string;
  readonly entries: readonly PlatformSpfDatasetEntry[];
}

export interface PlatformSourceIntelligenceRefreshOptions {
  readonly bucket: VersionedR2Bucket;
  readonly resolver: Resolver;
  /** The sole production path for sending-platform catalogue reads. */
  readonly catalogue?: SendingPlatformCatalogueAccessor;
  /** Test-only direct input for DNS-expansion cases. */
  readonly seeds?: readonly PlatformSeed[];
  readonly cache?: VersionedDatasetCache<PlatformSpfDataset>;
  readonly now?: () => Date;
  readonly lookupBudget?: number;
  readonly maxDepth?: number;
}

export interface PlatformSourceIntelligenceRefreshResult {
  readonly status: "created" | "promoted" | "unchanged" | "retained";
  readonly platformCount: number;
  readonly candidateRejected: boolean;
  readonly snapshot: PlatformSpfDataset | null;
}

export interface PlatformSpfDatasetLoadOptions {
  readonly bucket: VersionedR2Bucket;
  readonly cache?: VersionedDatasetCache<PlatformSpfDataset>;
}

export interface KnownForwarderInfrastructureMatch {
  readonly platformKey: string;
  readonly platformName: string;
  readonly category: "security-gateway";
  readonly matchedCidr: string;
  readonly prefixLength: number;
  readonly provenance: readonly string[];
  readonly dynamic: boolean;
  readonly expansionRefreshedAt: string;
}

export type KnownForwarderInfrastructureRecognition =
  | {
      readonly status: "matched";
      readonly snapshotRefreshedAt: string;
      readonly matches: readonly KnownForwarderInfrastructureMatch[];
    }
  | {
      readonly status: "not-matched";
      readonly snapshotRefreshedAt: string;
      readonly matches: readonly KnownForwarderInfrastructureMatch[];
    }
  | {
      readonly status: "unavailable";
      readonly snapshotRefreshedAt: null;
      readonly matches: readonly KnownForwarderInfrastructureMatch[];
    };

/**
 * Loads the latest global source-intelligence snapshot. Enrichment is
 * fail-open: an unavailable or corrupt reference dataset is an unresolved
 * enrichment, not a reason to reject an observed source.
 */
export async function loadPlatformSourceIntelligence(
  options: PlatformSpfDatasetLoadOptions,
): Promise<PlatformSpfDataset | null> {
  try {
    return await dataset(options).load();
  } catch {
    return null;
  }
}

/**
 * Recognises a report source against the promoted forwarding-infrastructure
 * catalogue. An unavailable snapshot remains distinct from a completed
 * non-match so callers cannot present missing evidence as a negative result.
 *
 * Every match retains the runtime SPF chain and exact CIDR that produced it;
 * the caller can therefore show why the source was recognised instead of
 * turning catalogue membership into an opaque boolean.
 */
export async function recognizeKnownForwarderInfrastructure(
  address: string,
  options: PlatformSpfDatasetLoadOptions,
): Promise<KnownForwarderInfrastructureRecognition> {
  const snapshot = await loadPlatformSourceIntelligence(options);
  if (snapshot === null) {
    return Object.freeze({
      status: "unavailable",
      snapshotRefreshedAt: null,
      matches: Object.freeze([]),
    });
  }

  const matches = snapshot.entries
    .filter(
      (
        entry,
      ): entry is PlatformSpfDatasetEntry & {
        readonly category: "security-gateway";
      } => entry.category === "security-gateway",
    )
    .flatMap((entry): readonly KnownForwarderInfrastructureMatch[] => {
      const match = matchPlatformPrefix(address, entry.expansion.prefixes);
      if (match === null) return [];
      return [
        Object.freeze({
          platformKey: entry.key,
          platformName: entry.name,
          category: entry.category,
          matchedCidr: match.prefix.cidr,
          prefixLength: match.prefixLength,
          provenance: Object.freeze([...match.prefix.provenance]),
          dynamic: match.prefix.dynamic,
          expansionRefreshedAt: entry.expansion.refreshedAt,
        }),
      ];
    })
    .sort(
      (left, right) =>
        right.prefixLength - left.prefixLength || left.platformKey.localeCompare(right.platformKey),
    );

  if (matches.length === 0) {
    return Object.freeze({
      status: "not-matched",
      snapshotRefreshedAt: snapshot.refreshedAt,
      matches: Object.freeze([]),
    });
  }
  return Object.freeze({
    status: "matched",
    snapshotRefreshedAt: snapshot.refreshedAt,
    matches: Object.freeze(matches),
  });
}

/**
 * Rebuilds every seed from live DNS and promotes one candidate once it is
 * complete. The processor should call this from its existing daily cron with
 * a fresh, plain Resolver. A fresh resolver is intentional: A and MX
 * mechanisms are dynamic and must be re-resolved on every refresh.
 *
 * The resolver owns the six-connection pool. This consumer expands seeds
 * sequentially, so it never creates an additional unbounded fan-out above
 * that platform limit.
 */
export async function refreshPlatformSourceIntelligence(
  options: PlatformSourceIntelligenceRefreshOptions,
): Promise<PlatformSourceIntelligenceRefreshResult> {
  const candidate = await buildCandidate(options);
  if (candidate === null) {
    const retained = await loadPlatformSourceIntelligence(options);
    return Object.freeze({
      status: "retained",
      platformCount: retained?.entries.length ?? 0,
      candidateRejected: true,
      snapshot: retained,
    });
  }

  // encodePlatformSpfDataset performs the same structural validation used by
  // the decoder. VersionedR2Dataset then decodes the bytes before touching
  // either current or previous, making candidate validation pre-promotion.
  const candidateBytes = encodePlatformSpfDataset(candidate);
  const promotion = await dataset(options).promote(candidateBytes);
  return Object.freeze({
    status: promotion.status,
    platformCount: promotion.value.entries.length,
    candidateRejected: false,
    snapshot: promotion.value,
  });
}

/**
 * Encodes only a validated, complete dataset. Keeping this public makes the
 * on-disk format testable without exposing an R2 binding or introducing a
 * second storage contract.
 */
export function encodePlatformSpfDataset(value: PlatformSpfDataset): Uint8Array {
  validateDataset(value);
  return encoder.encode(JSON.stringify(value));
}

/** Decodes and validates a promoted global snapshot from R2. */
export function decodePlatformSpfDataset(bytes: Uint8Array): PlatformSpfDataset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    throw new Error("The platform SPF dataset is not valid JSON.");
  }
  const datasetValue = parseDataset(parsed);
  validateDataset(datasetValue);
  return datasetValue;
}

function buildCandidate(
  options: PlatformSourceIntelligenceRefreshOptions,
): Promise<PlatformSpfDataset | null> {
  return buildCandidateAsync(options);
}

async function buildCandidateAsync(
  options: PlatformSourceIntelligenceRefreshOptions,
): Promise<PlatformSpfDataset | null> {
  const seeds =
    options.seeds ??
    (await catalogueSeeds(options.catalogue ?? createSeededSendingPlatformCatalogueAccessor()));
  if (seeds.length === 0 || seeds.some((seed) => !isValidSeed(seed))) {
    return null;
  }

  const refreshedAt = (options.now ?? (() => new Date()))().toISOString();
  const entries: PlatformSpfDatasetEntry[] = [];
  let previous: PlatformSpfDataset | null | undefined;
  let refreshed = 0;
  // Do not Promise.all this loop. The Resolver's pool is the shared six
  // connection budget for DNS, and sequential trees keep this consumer's
  // contribution bounded as the catalogue grows.
  for (const seed of seeds) {
    const expansion = await expandPlatformSpf(seed, {
      resolver: options.resolver,
      now: () => new Date(refreshedAt),
      ...(options.lookupBudget === undefined ? {} : { lookupBudget: options.lookupBudget }),
      ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    });
    if (expansion.truncated.includes("dns-error")) {
      if (previous === undefined) previous = await loadPlatformSourceIntelligence(options);
      const retained = previous?.entries.find(
        (entry) => entry.key === seed.key && entry.spfInclude === seed.spfInclude,
      );
      if (retained) entries.push(retained);
      continue;
    }
    refreshed++;
    entries.push({
      key: seed.key,
      name: seed.name,
      category: seed.category,
      spfInclude: seed.spfInclude,
      guidanceUrl: seed.guidanceUrl,
      verifiedAtRuntime: true,
      expansion,
    });
  }

  if (!refreshed) return null;
  entries.sort((left, right) => left.key.localeCompare(right.key));
  const candidate: PlatformSpfDataset = {
    format: PLATFORM_SPF_DATASET_FORMAT,
    refreshedAt,
    entries: Object.freeze(entries),
  };
  if (!isPromotable(candidate)) return null;
  return Object.freeze(candidate);
}

async function catalogueSeeds(
  catalogue: SendingPlatformCatalogueAccessor,
): Promise<readonly PlatformSeed[]> {
  const snapshot = await catalogue.load();
  return snapshot === null ? [] : platformSeedsFromCatalogue(snapshot);
}

function dataset(
  options: PlatformSpfDatasetLoadOptions | PlatformSourceIntelligenceRefreshOptions,
): VersionedR2Dataset<PlatformSpfDataset> {
  return new VersionedR2Dataset({
    bucket: options.bucket,
    prefix: PLATFORM_SPF_DATASET_PREFIX,
    decode: decodePlatformSpfDataset,
    cache: options.cache ?? moduleCache,
  });
}

function parseDataset(value: unknown): PlatformSpfDataset {
  if (!isRecord(value)) {
    throw new Error("The platform SPF dataset must be an object.");
  }
  if (value.format !== PLATFORM_SPF_DATASET_FORMAT) {
    throw new Error("The platform SPF dataset format is unsupported.");
  }
  if (typeof value.refreshedAt !== "string" || !isTimestamp(value.refreshedAt)) {
    throw new Error("The platform SPF dataset timestamp is invalid.");
  }
  if (!Array.isArray(value.entries)) {
    throw new Error("The platform SPF dataset entries are invalid.");
  }

  const entries = value.entries.map(parseEntry);
  return Object.freeze({
    format: PLATFORM_SPF_DATASET_FORMAT,
    refreshedAt: value.refreshedAt,
    entries: Object.freeze(entries),
  });
}

function parseEntry(value: unknown): PlatformSpfDatasetEntry {
  if (!isRecord(value)) {
    throw new Error("A platform SPF dataset entry is not an object.");
  }
  if (
    typeof value.key !== "string" ||
    typeof value.name !== "string" ||
    !isCategory(value.category) ||
    (value.spfInclude !== null && typeof value.spfInclude !== "string") ||
    (value.guidanceUrl !== undefined &&
      value.guidanceUrl !== null &&
      typeof value.guidanceUrl !== "string") ||
    value.verifiedAtRuntime !== true
  ) {
    throw new Error("A platform SPF dataset entry has invalid metadata.");
  }
  const expansion = parseExpansion(value.expansion);
  const entry: PlatformSpfDatasetEntry = {
    key: value.key,
    name: value.name,
    category: value.category,
    spfInclude: value.spfInclude,
    // Additive compatibility for already-promoted v1 snapshots.
    guidanceUrl: value.guidanceUrl ?? null,
    verifiedAtRuntime: true,
    expansion,
  };
  validateEntry(entry);
  return Object.freeze(entry);
}

function parseExpansion(value: unknown): PlatformSpfExpansion {
  if (!isRecord(value)) {
    throw new Error("A platform SPF expansion is not an object.");
  }
  if (
    typeof value.platformKey !== "string" ||
    typeof value.refreshedAt !== "string" ||
    !isTimestamp(value.refreshedAt) ||
    !Array.isArray(value.prefixes) ||
    typeof value.dynamic !== "boolean" ||
    !Array.isArray(value.truncated) ||
    !value.truncated.every(isTruncation) ||
    typeof value.macroOracleRequired !== "boolean" ||
    typeof value.intentionalNoRanges !== "boolean"
  ) {
    throw new Error("A platform SPF expansion has invalid fields.");
  }
  const prefixes = value.prefixes.map(parsePrefix);
  return Object.freeze({
    platformKey: value.platformKey,
    refreshedAt: value.refreshedAt,
    prefixes: Object.freeze(prefixes),
    dynamic: value.dynamic,
    truncated: Object.freeze([...value.truncated]),
    macroOracleRequired: value.macroOracleRequired,
    intentionalNoRanges: value.intentionalNoRanges,
  });
}

function parsePrefix(value: unknown): PlatformPrefix {
  if (!isRecord(value)) {
    throw new Error("A platform SPF prefix is not an object.");
  }
  if (
    typeof value.cidr !== "string" ||
    !Array.isArray(value.provenance) ||
    !value.provenance.every((item): item is string => typeof item === "string") ||
    typeof value.dynamic !== "boolean" ||
    !isCidr(value.cidr)
  ) {
    throw new Error("A platform SPF prefix has invalid fields.");
  }
  return Object.freeze({
    cidr: value.cidr,
    provenance: Object.freeze([...value.provenance]),
    dynamic: value.dynamic,
  });
}

function validateDataset(value: PlatformSpfDataset): void {
  if (!isTimestamp(value.refreshedAt) || value.entries.length === 0) {
    throw new Error("The platform SPF dataset candidate is invalid.");
  }
  const keys = new Set<string>();
  for (const entry of value.entries) {
    if (keys.has(entry.key)) {
      throw new Error("The platform SPF dataset contains duplicate keys.");
    }
    keys.add(entry.key);
    validateEntry(entry);
  }
}

function validateEntry(entry: PlatformSpfDatasetEntry): void {
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(entry.key) ||
    entry.name.trim() === "" ||
    !isCategory(entry.category) ||
    (entry.spfInclude !== null && !isDomain(entry.spfInclude)) ||
    (entry.guidanceUrl !== null && !isCanonicalHttpsUrl(entry.guidanceUrl)) ||
    entry.expansion.platformKey !== entry.key ||
    !isTimestamp(entry.expansion.refreshedAt) ||
    entry.expansion.truncated.length > 0 ||
    (!entry.expansion.intentionalNoRanges && entry.expansion.prefixes.length === 0) ||
    (entry.spfInclude === null &&
      (!entry.expansion.intentionalNoRanges || entry.expansion.prefixes.length !== 0)) ||
    (entry.spfInclude !== null && entry.expansion.intentionalNoRanges)
  ) {
    throw new Error("The platform SPF dataset entry is not promotable.");
  }
  const prefixes = new Set<string>();
  for (const prefix of entry.expansion.prefixes) {
    if (!isCidr(prefix.cidr) || prefixes.has(prefix.cidr)) {
      throw new Error("The platform SPF dataset contains an invalid prefix.");
    }
    prefixes.add(prefix.cidr);
    if (prefix.provenance.length === 0 || prefix.provenance.some((domain) => !isDomain(domain))) {
      throw new Error("The platform SPF dataset prefix provenance is invalid.");
    }
  }
}

function isPromotable(value: PlatformSpfDataset): boolean {
  try {
    validateDataset(value);
    return true;
  } catch {
    return false;
  }
}

function isValidSeed(seed: PlatformSeed): boolean {
  // Widen the literal contract fields before checking them so this remains a
  // runtime guard for data supplied by a JavaScript caller as well as a
  // compile-time guard for the bundled catalogue.
  const infrastructureRanges: string = seed.generalInfrastructureRanges;
  const publishedRangeScope: string =
    seed.publishedRangeSource === null ? "none" : seed.publishedRangeSource.scope;
  return (
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(seed.key) &&
    seed.name.trim() !== "" &&
    isCategory(seed.category) &&
    (seed.spfInclude === null || isDomain(seed.spfInclude)) &&
    (seed.guidanceUrl === null || isCanonicalHttpsUrl(seed.guidanceUrl)) &&
    infrastructureRanges === "excluded" &&
    (publishedRangeScope === "none" || publishedRangeScope === "email-egress") &&
    seed.sourceMetadata.licence.trim() !== "" &&
    seed.sourceMetadata.licenceCompatible
  );
}

function isCanonicalHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === "" &&
      parsed.hostname !== "" &&
      parsed.toString() === value
    );
  } catch {
    return false;
  }
}

function isCategory(value: unknown): value is PlatformCategory {
  return value === "originating-platform" || value === "security-gateway";
}

function isTruncation(value: unknown): value is ExpansionTruncation {
  return (
    value === "lookup-budget" ||
    value === "depth-limit" ||
    value === "cycle" ||
    value === "dns-error" ||
    value === "no-record" ||
    value === "invalid-record"
  );
}

function isTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function isDomain(value: string): boolean {
  const normalized = value.trim().replace(/\.$/u, "").toLowerCase();
  return (
    normalized !== "" &&
    normalized.length <= 253 &&
    !normalized.includes("..") &&
    normalized
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/u.test(label),
      )
  );
}

function isCidr(value: string): boolean {
  const slash = value.lastIndexOf("/");
  if (slash <= 0 || slash === value.length - 1 || value.slice(slash + 1).includes("/")) {
    return false;
  }
  const address = value.slice(0, slash);
  const lengthText = value.slice(slash + 1);
  if (!/^(?:0|[1-9]\d*)$/u.test(lengthText)) return false;
  const length = Number(lengthText);
  if (address.includes(":")) return length <= 128 && parseIpv6(address) !== null;
  return length <= 32 && parseIpv4(address) !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
