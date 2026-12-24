import type { CachedResolver } from "../assessment/cache";
import type { SourceEntityIdentity } from "../features/sources/entities";
import type { AsnLookup } from "./asn-index";
import { resolveReverseDns, type ReverseDnsResult, type ReverseDnsState } from "./reverse-dns";

export const ASN_ENRICHMENT_TTL_SECONDS = 7 * 24 * 60 * 60;

const ASN_CACHE_VERSION = 1;
const ASN_CACHE_PREFIX = "source-enrichment/asn/v1";

export interface ObservedSource {
  readonly tenantId: string;
  readonly ip: string;
  readonly observedAt: string;
}

export interface SourceEnrichmentWrite extends ObservedSource {
  readonly ptr: string | null;
  readonly fcrdns_ok: 0 | 1 | null;
  readonly reverse_dns_state: ReverseDnsState;
  readonly asn: number | null;
  readonly operator: string | null;
  readonly asn_source: AsnLookup["source"] | null;
  readonly entity?: SourceEntityIdentity;
}

export interface ObservedSourceEnrichmentCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

export interface ObservedSourceEnrichmentSink {
  upsert(enrichment: SourceEnrichmentWrite): Promise<void>;
}

export interface ObservedSourceEnrichmentDependencies {
  readonly resolver: CachedResolver;
  readonly lookupAsn: (address: string) => Promise<AsnLookup | null>;
  readonly cache: ObservedSourceEnrichmentCache;
  readonly sink: ObservedSourceEnrichmentSink;
  readonly now?: () => number;
  readonly resolveEntity?: (input: {
    readonly ip: string;
    readonly ptr: string | null;
    readonly ptrConfirmed: boolean;
    readonly asn: number | null;
    readonly networkOperator: string | null;
  }) => SourceEntityIdentity;
}

export interface ObservedSourceEnrichmentResult {
  readonly ip: string;
  readonly ptr: string | null;
  readonly fcrdns_ok: 0 | 1 | null;
  readonly asn: number | null;
  readonly operator: string | null;
  readonly reverse_dns_state: ReverseDnsState;
  readonly asn_source: AsnLookup["source"] | null;
  readonly asn_cache: "hit" | "miss" | "unavailable";
}

interface CachedAsnLookup extends AsnLookup {
  readonly version: typeof ASN_CACHE_VERSION;
  readonly expiresAt: number;
}

interface AsnEnrichment {
  readonly lookup: AsnLookup | null;
  readonly cacheStatus: ObservedSourceEnrichmentResult["asn_cache"];
}

/**
 * Enriches one observed source without making enrichment availability a
 * prerequisite for retaining the source itself. DNS answer freshness remains
 * owned by CachedResolver; the seven-day per-IP cache covers the daily ASN
 * reference data and its bounded DNS fallback.
 */
export async function enrichObservedSource(
  source: ObservedSource,
  dependencies: ObservedSourceEnrichmentDependencies,
): Promise<ObservedSourceEnrichmentResult> {
  const reverse = await resolveReverseDnsFailOpen(source.ip, dependencies);
  const ip = reverse.address;
  const asn = await resolveAsnFailOpen(ip, dependencies);
  const ptrConfirmed = reverse.state === "confirmed";
  const entity = dependencies.resolveEntity?.({
    ip,
    ptr: ptrConfirmed ? reverse.ptr : null,
    ptrConfirmed,
    asn: asn.lookup?.asn ?? null,
    networkOperator: asn.lookup?.operator ?? null,
  });
  const write: SourceEnrichmentWrite = {
    ...source,
    ip,
    ptr: reverse.ptr,
    fcrdns_ok: fcrdnsValue(reverse.state),
    reverse_dns_state: reverse.state,
    asn: asn.lookup?.asn ?? null,
    operator: asn.lookup?.operator ?? null,
    asn_source: asn.lookup?.source ?? null,
    ...(entity === undefined ? {} : { entity }),
  };

  await dependencies.sink.upsert(write);

  return {
    ip,
    ptr: write.ptr,
    fcrdns_ok: write.fcrdns_ok,
    asn: write.asn,
    operator: write.operator,
    reverse_dns_state: write.reverse_dns_state,
    asn_source: write.asn_source,
    asn_cache: asn.cacheStatus,
  };
}

async function resolveReverseDnsFailOpen(
  address: string,
  dependencies: ObservedSourceEnrichmentDependencies,
): Promise<ReverseDnsResult> {
  try {
    return await resolveReverseDns(address, dependencies.resolver);
  } catch {
    return {
      address,
      state: "lookup-failed",
      ptr: null,
      forwardAddresses: [],
      platform: null,
      failure: "Reverse-DNS enrichment failed.",
    };
  }
}

async function resolveAsnFailOpen(
  address: string,
  dependencies: ObservedSourceEnrichmentDependencies,
): Promise<AsnEnrichment> {
  const now = dependencies.now?.() ?? Date.now();
  const key = asnCacheKey(address);
  let cacheStatus: AsnEnrichment["cacheStatus"] = "miss";

  try {
    const cached = parseCachedAsn(await dependencies.cache.get(key), now);
    if (cached !== null) {
      return {
        lookup: {
          asn: cached.asn,
          operator: cached.operator,
          source: cached.source,
        },
        cacheStatus: "hit",
      };
    }
  } catch {
    cacheStatus = "unavailable";
  }

  let lookup: AsnLookup | null;
  try {
    lookup = await dependencies.lookupAsn(address);
  } catch {
    return { lookup: null, cacheStatus };
  }
  if (lookup === null) return { lookup, cacheStatus };

  const cached: CachedAsnLookup = {
    version: ASN_CACHE_VERSION,
    expiresAt: now + ASN_ENRICHMENT_TTL_SECONDS * 1_000,
    ...lookup,
  };
  try {
    await dependencies.cache.put(key, JSON.stringify(cached), {
      expirationTtl: ASN_ENRICHMENT_TTL_SECONDS,
    });
  } catch {
    cacheStatus = "unavailable";
  }
  return { lookup, cacheStatus };
}

function fcrdnsValue(state: ReverseDnsState): 0 | 1 | null {
  if (state === "confirmed") return 1;
  if (state === "forward-mismatch") return 0;
  return null;
}

function asnCacheKey(address: string): string {
  return `${ASN_CACHE_PREFIX}/${encodeURIComponent(address)}`;
}

function parseCachedAsn(value: string | null, now: number): CachedAsnLookup | null {
  if (value === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (
    parsed.version !== ASN_CACHE_VERSION ||
    !isTimestamp(parsed.expiresAt) ||
    parsed.expiresAt <= now ||
    !isAsn(parsed.asn) ||
    (parsed.operator !== null && typeof parsed.operator !== "string") ||
    parsed.source !== "iptoasn"
  ) {
    return null;
  }
  return {
    version: ASN_CACHE_VERSION,
    expiresAt: parsed.expiresAt,
    asn: parsed.asn,
    operator: parsed.operator,
    source: parsed.source,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAsn(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff
  );
}
