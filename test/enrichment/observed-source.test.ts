import { describe, expect, it, vi } from 'vitest';

import {
  ASN_ENRICHMENT_TTL_SECONDS,
  enrichObservedSource,
  type ObservedSourceEnrichmentCache,
  type ObservedSourceEnrichmentSink,
} from '../../src/enrichment/observed-source';
import type { CachedResolver } from '../../src/assessment/cache';
import type { AsnLookup } from '../../src/enrichment/asn-index';
import type { DohJsonMessage } from '../../src/shared/resolver';

describe('observed source enrichment', () => {
  it('resolves and persists reverse DNS plus ASN data on a cache miss', async () => {
    const resolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'smtp.mail.example.invalid.'),
      ]),
      'smtp.mail.example.invalid|A': message([answer(1, '192.0.2.45')]),
    });
    const lookupAsn = vi.fn<(address: string) => Promise<AsnLookup | null>>(
      () =>
        Promise.resolve({
          asn: 64_500,
          operator: 'Example Network',
          source: 'iptoasn',
        }),
    );
    const cache = new MemoryCache();
    const sink = new MemorySink();

    const result = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T10:00:00.000Z',
      },
      { resolver, lookupAsn, cache, sink, now: () => 1_000 },
    );

    expect(result).toEqual({
      ip: '192.0.2.45',
      ptr: 'smtp.mail.example.invalid',
      fcrdns_ok: 1,
      asn: 64_500,
      operator: 'Example Network',
      reverse_dns_state: 'confirmed',
      asn_source: 'iptoasn',
      asn_cache: 'miss',
    });
    expect(lookupAsn).toHaveBeenCalledWith('192.0.2.45');
    expect(cache.writes).toEqual([
      {
        key: 'source-enrichment/asn/v1/192.0.2.45',
        value: JSON.stringify({
          version: 1,
          expiresAt: 1_000 + ASN_ENRICHMENT_TTL_SECONDS * 1_000,
          asn: 64_500,
          operator: 'Example Network',
          source: 'iptoasn',
        }),
        expirationTtl: ASN_ENRICHMENT_TTL_SECONDS,
      },
    ]);
    expect(sink.writes).toEqual([
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T10:00:00.000Z',
        ptr: 'smtp.mail.example.invalid',
        fcrdns_ok: 1,
        reverse_dns_state: 'confirmed',
        asn: 64_500,
        operator: 'Example Network',
        asn_source: 'iptoasn',
      },
    ]);
  });

  it('ignores a fresh cache entry from a removed ASN source', async () => {
    const resolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([]),
    });
    const lookupAsn = vi.fn<(address: string) => Promise<AsnLookup | null>>(
      () =>
        Promise.resolve({
          asn: 64_502,
          operator: 'Licensed Network',
          source: 'iptoasn',
        }),
    );
    const cache = new MemoryCache();
    cache.values.set(
      'source-enrichment/asn/v1/192.0.2.45',
      JSON.stringify({
        version: 1,
        expiresAt: 2_000,
        asn: 64_501,
        operator: 'Cached Network',
        source: 'team-cymru',
      }),
    );
    const sink = new MemorySink();

    const result = await enrichObservedSource(
      {
        tenantId: 'tenant-b',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T11:00:00.000Z',
      },
      { resolver, lookupAsn, cache, sink, now: () => 1_000 },
    );

    expect(result).toMatchObject({
      ptr: null,
      fcrdns_ok: null,
      reverse_dns_state: 'missing-ptr',
      asn: 64_502,
      operator: 'Licensed Network',
      asn_source: 'iptoasn',
      asn_cache: 'miss',
    });
    expect(resolver.query.mock.calls).toContainEqual([
      '45.2.0.192.in-addr.arpa',
      'PTR',
    ]);
    expect(resolver.queryFresh.mock.calls).toHaveLength(0);
    expect(lookupAsn).toHaveBeenCalledWith('192.0.2.45');
    expect(cache.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({
      tenantId: 'tenant-b',
      asn: 64_502,
      operator: 'Licensed Network',
    });
  });

  it('keeps ASN data when reverse DNS fails', async () => {
    const query = vi.fn<CachedResolver['query']>(() =>
      Promise.reject(new Error('DNS unavailable')),
    );
    const queryFresh = vi.fn<CachedResolver['query']>(() =>
      Promise.reject(new Error('fresh DNS unavailable')),
    );
    const resolver: CachedResolver = { query, queryFresh };

    const result = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T12:00:00.000Z',
      },
      {
        resolver,
        lookupAsn: () =>
          Promise.resolve({
            asn: 64_500,
            operator: 'Example Network',
            source: 'iptoasn',
          }),
        cache: new MemoryCache(),
        sink: new MemorySink(),
      },
    );

    expect(result).toMatchObject({
      ptr: null,
      fcrdns_ok: null,
      reverse_dns_state: 'lookup-failed',
      asn: 64_500,
      operator: 'Example Network',
    });
  });

  it('keeps reverse DNS data when ASN lookup fails', async () => {
    const resolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'smtp.mail.example.invalid.'),
      ]),
      'smtp.mail.example.invalid|A': message([answer(1, '192.0.2.45')]),
    });

    const result = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T12:00:00.000Z',
      },
      {
        resolver,
        lookupAsn: () => Promise.reject(new Error('index unavailable')),
        cache: new MemoryCache(),
        sink: new MemorySink(),
      },
    );

    expect(result).toMatchObject({
      ptr: 'smtp.mail.example.invalid',
      fcrdns_ok: 1,
      reverse_dns_state: 'confirmed',
      asn: null,
      operator: null,
      asn_source: null,
      asn_cache: 'miss',
    });
  });

  it('preserves the aggregate-parser form for IPv4-mapped IPv6 sources', async () => {
    const resolver = mappedResolver({});
    const sink = new MemorySink();

    const result = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '::ffff:192.0.2.1',
        observedAt: '2026-08-18T12:00:00.000Z',
      },
      {
        resolver,
        lookupAsn: () => Promise.resolve(null),
        cache: new MemoryCache(),
        sink,
      },
    );

    expect(result.ip).toBe('::ffff:192.0.2.1');
    expect(sink.writes[0]?.ip).toBe('::ffff:192.0.2.1');
  });

  it('records a forward mismatch as false and keeps missing PTR distinct', async () => {
    const mismatchResolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'smtp.mail.example.invalid.'),
      ]),
      'smtp.mail.example.invalid|A': message([answer(1, '192.0.2.99')]),
    });
    const missingResolver = mappedResolver({
      '46.2.0.192.in-addr.arpa|PTR': message([]),
    });
    const dependencies = {
      lookupAsn: () => Promise.resolve(null),
      cache: new MemoryCache(),
      sink: new MemorySink(),
    };

    const mismatch = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.45',
        observedAt: '2026-08-18T12:00:00.000Z',
      },
      { ...dependencies, resolver: mismatchResolver },
    );
    const missing = await enrichObservedSource(
      {
        tenantId: 'tenant-a',
        ip: '192.0.2.46',
        observedAt: '2026-08-18T12:00:00.000Z',
      },
      { ...dependencies, resolver: missingResolver },
    );

    expect(mismatch).toMatchObject({
      ptr: 'smtp.mail.example.invalid',
      fcrdns_ok: 0,
      reverse_dns_state: 'forward-mismatch',
    });
    expect(missing).toMatchObject({
      ptr: null,
      fcrdns_ok: null,
      reverse_dns_state: 'missing-ptr',
    });
  });

  it('fails open when the optional ASN cache is unavailable', async () => {
    const resolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([]),
    });
    const cache: ObservedSourceEnrichmentCache = {
      get: () => Promise.reject(new Error('KV unavailable')),
      put: () => Promise.reject(new Error('KV unavailable')),
    };
    const sink = new MemorySink();

    await expect(
      enrichObservedSource(
        {
          tenantId: 'tenant-a',
          ip: '192.0.2.45',
          observedAt: '2026-08-18T12:00:00.000Z',
        },
        {
          resolver,
          lookupAsn: () =>
            Promise.resolve({
              asn: 64_500,
              operator: null,
              source: 'iptoasn',
            }),
          cache,
          sink,
        },
      ),
    ).resolves.toMatchObject({
      asn: 64_500,
      asn_cache: 'unavailable',
    });
    expect(sink.writes).toHaveLength(1);
  });

  it('propagates authoritative persistence failure so a queue consumer can retry', async () => {
    const resolver = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([]),
    });
    const sink: ObservedSourceEnrichmentSink = {
      upsert: () => Promise.reject(new Error('D1 unavailable')),
    };

    await expect(
      enrichObservedSource(
        {
          tenantId: 'tenant-a',
          ip: '192.0.2.45',
          observedAt: '2026-08-18T12:00:00.000Z',
        },
        {
          resolver,
          lookupAsn: () => Promise.resolve(null),
          cache: new MemoryCache(),
          sink,
        },
      ),
    ).rejects.toThrow('D1 unavailable');
  });
});

class MemoryCache implements ObservedSourceEnrichmentCache {
  readonly values = new Map<string, string>();
  readonly writes: {
    key: string;
    value: string;
    expirationTtl: number;
  }[] = [];

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }

  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<void> {
    this.values.set(key, value);
    this.writes.push({ key, value, expirationTtl: options.expirationTtl });
    return Promise.resolve();
  }
}

class MemorySink implements ObservedSourceEnrichmentSink {
  readonly writes: Parameters<ObservedSourceEnrichmentSink['upsert']>[0][] = [];

  upsert(
    enrichment: Parameters<ObservedSourceEnrichmentSink['upsert']>[0],
  ): Promise<void> {
    this.writes.push(enrichment);
    return Promise.resolve();
  }
}

function mappedResolver(
  responses: Readonly<Record<string, DohJsonMessage>>,
): CachedResolver & {
  query: ReturnType<typeof vi.fn<CachedResolver['query']>>;
  queryFresh: ReturnType<typeof vi.fn<CachedResolver['query']>>;
} {
  const query = vi.fn<CachedResolver['query']>((name, type) =>
    Promise.resolve({
      transport: 'json',
      resolver: 'primary',
      message: responses[`${name}|${type}`] ?? message([]),
    }),
  );
  const queryFresh = vi.fn<CachedResolver['query']>((name, type) =>
    Promise.resolve({
      transport: 'json',
      resolver: 'primary',
      message: responses[`${name}|${type}`] ?? message([]),
    }),
  );
  return { query, queryFresh };
}

function message(
  Answer: readonly { type: number; data: string }[],
): DohJsonMessage {
  return {
    Status: 0,
    Answer: Answer.map((record) => ({
      name: 'example.invalid.',
      TTL: 300,
      ...record,
    })),
  };
}

function answer(type: number, data: string) {
  return { type, data };
}
