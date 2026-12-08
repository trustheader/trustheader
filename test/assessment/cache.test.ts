import { describe, expect, it, vi } from "vitest";

import { createCachedResolver, type DnsResponseCacheStore } from "../../src/assessment/cache";
import type { DnsResponse, Resolver } from "../../src/shared/resolver";

const policy = {
  ttlFloorSeconds: 60,
  ttlCeilingSeconds: 600,
  negativeTtlSeconds: 30,
};

class MemoryCache implements DnsResponseCacheStore {
  readonly values = new Map<string, string>();
  readonly writes: { key: string; expirationTtl: number }[] = [];

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }

  put(key: string, value: string, options: { expirationTtl: number }): Promise<void> {
    this.values.set(key, value);
    this.writes.push({ key, expirationTtl: options.expirationTtl });
    return Promise.resolve();
  }
}

function response(ttl = 300): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: [
        {
          name: "example.invalid.",
          type: 16,
          TTL: ttl,
          data: '"v=example"',
        },
      ],
    },
  };
}

function negativeResponse(): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: { Status: 3 },
  };
}

function resolverWith(result: DnsResponse): {
  resolver: Resolver;
  query: ReturnType<typeof vi.fn<Resolver["query"]>>;
} {
  const query = vi.fn<Resolver["query"]>(() => Promise.resolve(result));
  return { resolver: { query }, query };
}

describe("DNS response cache", () => {
  it.each(["read", "write"])("returns the resolver answer when a cache %s hangs", async (stage) => {
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => {});
      const cache = {
        get: vi.fn(() => (stage === "read" ? never : Promise.resolve(null))),
        put: vi.fn(() => (stage === "write" ? never : Promise.resolve())),
      };
      const cached = createCachedResolver({
        resolver: resolverWith(response()).resolver,
        cache,
        policy,
      });
      const settled = vi.fn();
      const first = cached.query("example.invalid", "TXT").then(settled);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toHaveBeenCalledWith(response());
      await first;

      // A timeout cannot cancel KV I/O. Stop sending work to it for the rest of this sweep.
      const cacheCalls = cache.get.mock.calls.length + cache.put.mock.calls.length;
      await expect(cached.query("next.invalid", "TXT")).resolves.toEqual(response());
      expect(cache.get.mock.calls.length + cache.put.mock.calls.length).toBe(cacheCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keys fresh JSON answers by name, type, resolver, and response flags", async () => {
    let now = 1_000_000;
    const cache = new MemoryCache();
    const underlying = resolverWith(response());
    const cached = createCachedResolver({
      resolver: underlying.resolver,
      cache,
      policy,
      now: () => now,
    });
    const opts = {
      resolver: "secondary" as const,
      dnssec: true,
      checkingDisabled: true,
    };

    await cached.query("Example.Invalid.", "TXT", opts);
    await cached.query("example.invalid", "TXT", opts);

    expect(underlying.query).toHaveBeenCalledOnce();
    expect(cache.writes).toEqual([
      {
        key: "assessment-dns/positive/example.invalid:TXT:secondary:json:do%3D1:cd%3D1",
        expirationTtl: 300,
      },
      {
        key: "assessment-dns/index/example.invalid:TXT:secondary:json:do%3D1:cd%3D1",
        expirationTtl: 300,
      },
    ]);

    now += 300_001;
    await cached.query("example.invalid", "TXT", opts);
    expect(underlying.query).toHaveBeenCalledTimes(2);
  });

  it("honours positive TTL floors and ceilings and keeps negative answers separate", async () => {
    const cache = new MemoryCache();
    const shortResolver = resolverWith(response(5));
    const shortCached = createCachedResolver({
      resolver: shortResolver.resolver,
      cache,
      policy,
    });
    await shortCached.query("short.invalid", "TXT");
    expect(cache.writes[0]).toMatchObject({ expirationTtl: 60 });

    const longResolver = resolverWith(response(9_000));
    const longCache = new MemoryCache();
    const longCached = createCachedResolver({
      resolver: longResolver.resolver,
      cache: longCache,
      policy,
    });
    await longCached.query("long.invalid", "TXT");
    expect(longResolver.query).toHaveBeenCalledOnce();
    expect(longCache.writes[0]).toMatchObject({ expirationTtl: 600 });

    let now = 1_000_000;
    const negativeCache = new MemoryCache();
    const negativeResolver = resolverWith(negativeResponse());
    const negativeCached = createCachedResolver({
      resolver: negativeResolver.resolver,
      cache: negativeCache,
      policy,
      now: () => now,
    });
    await negativeCached.query("missing.invalid", "TXT");
    expect(negativeCache.writes).toEqual([
      expect.objectContaining({
        key: "assessment-dns/negative/missing.invalid:TXT:primary:json:do%3D0:cd%3D0",
        expirationTtl: 60,
      }),
      expect.objectContaining({ expirationTtl: 60 }),
    ]);
    expect(
      JSON.parse(
        negativeCache.values.get(
          "assessment-dns/negative/missing.invalid:TXT:primary:json:do%3D0:cd%3D0",
        ) ?? "",
      ),
    ).toMatchObject({ expiresAt: now + 30_000 });

    now += 30_001;
    await negativeCached.query("missing.invalid", "TXT");
    expect(negativeResolver.query).toHaveBeenCalledTimes(2);
  });

  it("deduplicates a deep SPF chain within one assessment and supports fresh rechecks", async () => {
    const cache = new MemoryCache();
    const underlying = resolverWith(response());
    const cached = createCachedResolver({
      resolver: underlying.resolver,
      cache,
      policy,
    });
    const chain = [
      "root.invalid",
      "include-one.invalid",
      "include-two.invalid",
      "include-one.invalid",
      "include-two.invalid",
      "root.invalid",
    ];

    await Promise.all(chain.map((name) => cached.query(name, "TXT")));
    expect(underlying.query).toHaveBeenCalledTimes(3);

    await cached.queryFresh("root.invalid", "TXT");
    expect(underlying.query).toHaveBeenCalledTimes(4);
  });

  it("treats malformed cache records as misses without failing resolution", async () => {
    const cache = new MemoryCache();
    cache.values.set("assessment-dns/index/example.invalid:TXT:primary:json:do%3D0:cd%3D0", "{");
    const underlying = resolverWith(response());
    const cached = createCachedResolver({
      resolver: underlying.resolver,
      cache,
      policy,
    });

    await expect(cached.query("example.invalid", "TXT")).resolves.toEqual(response());
    expect(underlying.query).toHaveBeenCalledOnce();
  });
});
