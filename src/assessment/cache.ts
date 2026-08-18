import type {
  DohJsonMessage,
  DnsResponse,
  RecordType,
  Resolver,
  ResolveOpts,
} from '../shared/resolver';

export interface DnsResponseCacheStore {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<void>;
}

export interface DnsResponseCachePolicy {
  ttlFloorSeconds: number;
  ttlCeilingSeconds: number;
  negativeTtlSeconds: number;
}

export interface CachedResolverConfig {
  resolver: Resolver;
  cache: DnsResponseCacheStore;
  policy: DnsResponseCachePolicy;
  now?: () => number;
}

export interface CachedResolver extends Resolver {
  /** Bypasses a stored response while refreshing the cache for a recheck. */
  queryFresh(
    name: string,
    type: RecordType,
    opts?: ResolveOpts,
  ): Promise<DnsResponse>;
}

type CacheKind = 'positive' | 'negative';

const MINIMUM_PERSISTED_EXPIRATION_TTL_SECONDS = 60;

interface CachedResponse {
  expiresAt: number;
  response: Extract<DnsResponse, { transport: 'json' }>;
}

interface CachePointer {
  expiresAt: number;
  kind: CacheKind;
}

/**
 * Adds persistent DNS-answer freshness to the canonical resolver. This cache
 * is deliberately response-only: query coalescing and connection limits stay
 * owned by the resolver.
 */
export function createCachedResolver(
  config: CachedResolverConfig,
): CachedResolver {
  validatePolicy(config.policy);
  return new DnsResponseCache(config);
}

class DnsResponseCache implements CachedResolver {
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<DnsResponse>>();

  constructor(private readonly config: CachedResolverConfig) {
    this.now = config.now ?? Date.now;
  }

  query(
    name: string,
    type: RecordType,
    opts: ResolveOpts = {},
  ): Promise<DnsResponse> {
    return this.queryInternal(name, type, opts, false);
  }

  queryFresh(
    name: string,
    type: RecordType,
    opts: ResolveOpts = {},
  ): Promise<DnsResponse> {
    return this.queryInternal(name, type, opts, true);
  }

  private queryInternal(
    name: string,
    type: RecordType,
    opts: ResolveOpts,
    bypassCache: boolean,
  ): Promise<DnsResponse> {
    const queryKey = cacheQueryKey(name, type, opts);
    const inFlightKey = `${bypassCache ? 'fresh' : 'cached'}:${queryKey}`;
    const current = this.inFlight.get(inFlightKey);
    if (current !== undefined) {
      return current;
    }

    const request = this.resolve(queryKey, name, type, opts, bypassCache);
    this.inFlight.set(inFlightKey, request);
    void request.then(
      () => this.inFlight.delete(inFlightKey),
      () => this.inFlight.delete(inFlightKey),
    );
    return request;
  }

  private async resolve(
    queryKey: string,
    name: string,
    type: RecordType,
    opts: ResolveOpts,
    bypassCache: boolean,
  ): Promise<DnsResponse> {
    if (!bypassCache) {
      const cached = await this.read(queryKey);
      if (cached !== null) {
        return cached;
      }
    }

    const response = await this.config.resolver.query(name, type, opts);
    await this.write(queryKey, response);
    return response;
  }

  private async read(queryKey: string): Promise<DnsResponse | null> {
    try {
      const pointer = parsePointer(
        await this.config.cache.get(pointerKey(queryKey)),
      );
      if (pointer === null || pointer.expiresAt <= this.now()) {
        return null;
      }

      const cached = parseCachedResponse(
        await this.config.cache.get(responseKey(pointer.kind, queryKey)),
      );
      if (cached === null || cached.expiresAt <= this.now()) {
        return null;
      }
      return cached.response;
    } catch {
      return null;
    }
  }

  private async write(queryKey: string, response: DnsResponse): Promise<void> {
    const cacheable = cacheableResponse(response, this.config.policy);
    if (cacheable === null) {
      return;
    }

    const expiresAt = this.now() + cacheable.ttlSeconds * 1_000;
    const options = {
      expirationTtl: Math.max(
        cacheable.ttlSeconds,
        MINIMUM_PERSISTED_EXPIRATION_TTL_SECONDS,
      ),
    };
    try {
      await this.config.cache.put(
        responseKey(cacheable.kind, queryKey),
        JSON.stringify({ expiresAt, response }),
        options,
      );
      await this.config.cache.put(
        pointerKey(queryKey),
        JSON.stringify({ expiresAt, kind: cacheable.kind }),
        options,
      );
    } catch {
      // The resolver answer remains useful when the optional cache is down.
    }
  }
}

function validatePolicy(policy: DnsResponseCachePolicy): void {
  if (
    !isPositiveInteger(policy.ttlFloorSeconds) ||
    !isPositiveInteger(policy.ttlCeilingSeconds) ||
    !isPositiveInteger(policy.negativeTtlSeconds) ||
    policy.ttlFloorSeconds > policy.ttlCeilingSeconds ||
    policy.negativeTtlSeconds >= policy.ttlFloorSeconds
  ) {
    throw new Error('DNS response cache policy is invalid.');
  }
}

function cacheableResponse(
  response: DnsResponse,
  policy: DnsResponseCachePolicy,
): { kind: CacheKind; ttlSeconds: number } | null {
  if (response.transport !== 'json') {
    return null;
  }

  if (isPositiveResponse(response.message)) {
    const ttl = minimumAnswerTtl(response.message);
    if (ttl === null) {
      return null;
    }
    return {
      kind: 'positive',
      ttlSeconds: clamp(ttl, policy.ttlFloorSeconds, policy.ttlCeilingSeconds),
    };
  }

  return { kind: 'negative', ttlSeconds: policy.negativeTtlSeconds };
}

function isPositiveResponse(message: DohJsonMessage): boolean {
  return message.Status === 0 && (message.Answer?.length ?? 0) > 0;
}

function minimumAnswerTtl(message: DohJsonMessage): number | null {
  const ttls = (message.Answer ?? [])
    .map(({ TTL }) => TTL)
    .filter((ttl) => Number.isSafeInteger(ttl) && ttl >= 0);
  if (ttls.length === 0) {
    return null;
  }
  return Math.min(...ttls);
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function cacheQueryKey(
  name: string,
  type: RecordType,
  opts: ResolveOpts,
): string {
  const normalizedName =
    name === '.' ? '' : name.replace(/\.$/, '').toLowerCase();
  return [
    normalizedName,
    type,
    opts.resolver ?? 'primary',
    opts.transport ?? 'json',
    opts.dnssec === true ? 'do=1' : 'do=0',
    opts.checkingDisabled === true ? 'cd=1' : 'cd=0',
  ]
    .map(encodeURIComponent)
    .join(':');
}

function pointerKey(queryKey: string): string {
  return `assessment-dns/index/${queryKey}`;
}

function responseKey(kind: CacheKind, queryKey: string): string {
  return `assessment-dns/${kind}/${queryKey}`;
}

function parsePointer(value: string | null): CachePointer | null {
  const parsed = parseJson(value);
  if (
    !isRecord(parsed) ||
    !isTimestamp(parsed.expiresAt) ||
    (parsed.kind !== 'positive' && parsed.kind !== 'negative')
  ) {
    return null;
  }
  return { expiresAt: parsed.expiresAt, kind: parsed.kind };
}

function parseCachedResponse(value: string | null): CachedResponse | null {
  const parsed = parseJson(value);
  if (
    !isRecord(parsed) ||
    !isTimestamp(parsed.expiresAt) ||
    !isJsonDnsResponse(parsed.response)
  ) {
    return null;
  }
  return { expiresAt: parsed.expiresAt, response: parsed.response };
}

function parseJson(value: string | null): unknown {
  if (value === null) {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isJsonDnsResponse(
  value: unknown,
): value is Extract<DnsResponse, { transport: 'json' }> {
  return (
    isRecord(value) &&
    value.transport === 'json' &&
    (value.resolver === 'primary' || value.resolver === 'secondary') &&
    isRecord(value.message) &&
    typeof value.message.Status === 'number'
  );
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
