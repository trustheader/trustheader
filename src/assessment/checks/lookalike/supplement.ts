import { readBoundedResponseText } from "../../../shared/bounded-response";
import { defaultFetch } from "../../../shared/fetcher";
import type { CtIssuance } from "./ct";

export interface CommunitySupplementCache {
  get(key: string): Promise<CachedCommunitySupplement | null>;
  put(key: string, value: CachedCommunitySupplement): Promise<void>;
}

export interface CachedCommunitySupplement {
  readonly observedAt: string;
  readonly issuances: readonly CtIssuance[];
  /** Only responses with provider observation timestamps may outlive their fetch. */
  readonly sourceTimestamped?: true;
}

export interface CommunitySupplementOptions {
  readonly trigger: "cron" | "request";
  /** Tenant scope prevents one deployment tenant reading another's cache. */
  readonly tenantId?: string;
  readonly search: string;
  readonly endpoint: string;
  readonly cache: CommunitySupplementCache;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly maxAgeMs?: number;
  readonly timeoutMs?: number;
}

export interface CommunitySupplementResult {
  readonly status: "fresh" | "stale" | "unavailable";
  readonly issuances: readonly CtIssuance[];
  readonly observedAt: string | null;
  readonly reason: "provider-error" | "invalid-response" | "stale-cache" | null;
}

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_RESPONSE_ROWS = 1_000;

/**
 * The community search source is intentionally exposed only as this cron
 * refresh operation. Its cache is the product surface; it is never a request
 * path dependency.
 */
export async function refreshCommunitySupplement(
  options: CommunitySupplementOptions,
): Promise<CommunitySupplementResult> {
  if (options.trigger !== "cron") {
    throw new Error("Community Certificate Transparency search is cron-only.");
  }
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) {
    throw new Error("Community Certificate Transparency freshness window is invalid.");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Community Certificate Transparency timeout is invalid.");
  }
  const key = supplementCacheKey(options.search, options.tenantId);
  const cached = await options.cache.get(key);
  if (cached !== null && isFreshCached(cached, now(), maxAgeMs)) {
    return {
      status: "fresh",
      issuances: cached.issuances,
      observedAt: cached.observedAt,
      reason: null,
    };
  }

  const fetcher = options.fetcher ?? defaultFetch;
  try {
    const endpoint = parseEndpoint(options.endpoint);
    endpoint.searchParams.set("q", options.search);
    endpoint.searchParams.set("output", "json");
    endpoint.searchParams.set("exclude", "expired");
    endpoint.searchParams.set("deduplicate", "Y");
    const response = await fetcher(endpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("Community CT search failed.");
    const body = await readBoundedResponseText(
      response,
      MAX_RESPONSE_BYTES,
      "Community CT response exceeded its safety ceiling.",
    );
    const fetchedAt = now();
    const parsed = parseCommunityIssuances(body, fetchedAt, maxAgeMs);
    if (parsed === null) {
      throw new InvalidSupplementError();
    }
    const observedAt = new Date(fetchedAt).toISOString();
    if (parsed.sourceTimestamped) {
      await options.cache.put(
        key,
        Object.freeze({
          observedAt,
          issuances: parsed.issuances,
          sourceTimestamped: true,
        }),
      );
    }
    return {
      status: "fresh",
      issuances: parsed.issuances,
      observedAt,
      reason: null,
    };
  } catch (error: unknown) {
    if (cached !== null && cached.sourceTimestamped === true && cached.issuances.length > 0) {
      return {
        status: "stale",
        issuances: Object.freeze([]),
        observedAt: cached.observedAt,
        reason: "stale-cache",
      };
    }
    return {
      status: "unavailable",
      issuances: Object.freeze([]),
      observedAt: null,
      reason: error instanceof InvalidSupplementError ? "invalid-response" : "provider-error",
    };
  }
}

export function supplementCacheKey(search: string, tenantId = "default"): string {
  return `lookalike:ct-supplement:v1:${encodeURIComponent(tenantId)}:${encodeURIComponent(search.toLowerCase())}`;
}

function parseCommunityIssuances(
  body: string,
  nowMs: number,
  maxAgeMs: number,
): { readonly issuances: readonly CtIssuance[]; readonly sourceTimestamped: boolean } | null {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length > MAX_RESPONSE_ROWS) return null;
  const result: CtIssuance[] = [];
  let sourceTimestamped = true;
  for (const item of value) {
    if (!isRecord(item)) return null;
    const idValue = item.id;
    const entryTimestamp = item.entry_timestamp;
    const notBefore = item.not_before;
    const notAfter = item.not_after;
    const names = item.name_value;
    if (
      !(
        (typeof idValue === "string" && idValue.length > 0) ||
        (typeof idValue === "number" && Number.isSafeInteger(idValue))
      ) ||
      (entryTimestamp !== undefined &&
        entryTimestamp !== null &&
        typeof entryTimestamp !== "string") ||
      typeof notBefore !== "string" ||
      typeof notAfter !== "string" ||
      typeof names !== "string"
    ) {
      return null;
    }
    const entryMs = typeof entryTimestamp === "string" ? parseUtcTimestamp(entryTimestamp) : nowMs;
    const beforeMs = parseUtcTimestamp(notBefore);
    const afterMs = parseUtcTimestamp(notAfter);
    if (
      !Number.isFinite(entryMs) ||
      !Number.isFinite(beforeMs) ||
      !Number.isFinite(afterMs) ||
      entryMs > nowMs + 5 * 60 * 1000 ||
      nowMs - entryMs > maxAgeMs ||
      afterMs <= nowMs ||
      afterMs <= beforeMs
    ) {
      continue;
    }
    const dnsNames = names
      .split("\n")
      .map((name) => name.trim().toLowerCase().replace(/^\*\./u, ""))
      .filter((name) => name !== "");
    if (dnsNames.length === 0) continue;
    if (entryTimestamp === undefined || entryTimestamp === null) sourceTimestamped = false;
    result.push({
      id: `community-${String(idValue)}`,
      tbsSha256: null,
      // The community source exposes a serial number, not a certificate
      // digest. Keeping it out of certSha256 avoids a false cross-source
      // identity match during finding deduplication.
      certSha256: null,
      dnsNames: Object.freeze(dnsNames),
      notBefore: new Date(beforeMs).toISOString(),
      notAfter: new Date(afterMs).toISOString(),
      observedAt: new Date(entryMs).toISOString(),
    });
  }
  return { issuances: Object.freeze(result), sourceTimestamped };
}

function isFreshCached(
  cached: CachedCommunitySupplement,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  const observed = Date.parse(cached.observedAt);
  return (
    cached.sourceTimestamped === true &&
    Number.isFinite(observed) &&
    observed <= nowMs &&
    nowMs - observed <= maxAgeMs &&
    cached.issuances.every((issuance) => {
      const entry = Date.parse(issuance.observedAt);
      return (
        Number.isFinite(entry) &&
        entry <= nowMs &&
        nowMs - entry <= maxAgeMs &&
        Date.parse(issuance.notAfter) > nowMs
      );
    })
  );
}

function parseEndpoint(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Community CT endpoint is invalid.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Community CT endpoint is invalid.");
  }
  return parsed;
}

function parseUtcTimestamp(value: string): number {
  const trimmed = value.trim();
  if (trimmed === "") return Number.NaN;
  const normalized = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  return Date.parse(normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

class InvalidSupplementError extends Error {}
