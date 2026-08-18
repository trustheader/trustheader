import { gzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import {
  ASN_DATASET_PREFIX,
  IPTOASN_COMBINED_URL,
  buildAsnIndexFromTsv,
  createAsnIndexCache,
  decodeAsnIndex,
  lookupAsn,
  refreshAsnIndex,
} from '../../src/enrichment/asn-index';
import type {
  VersionedR2Bucket,
  VersionedR2ObjectBody,
  VersionedR2PutOptions,
} from '../../src/reference-data/versioned-r2';
import type {
  DnsResponse,
  DohJsonMessage,
  Resolver,
} from '../../src/shared/resolver';

const encoder = new TextEncoder();

const representativeTsv = [
  '1.0.0.0\t1.0.0.9\t64500\tZZ\tFirst Network',
  '1.0.0.10\t1.0.0.19\t0\tNone\tNot routed',
  '1.0.0.20\t1.0.0.29\t64501\tZZ\tMiddle Network',
  '255.255.255.255\t255.255.255.255\t4294967295\tZZ\tHighest Network',
  '2001:db8::\t2001:db8::9\t64510\tZZ\tFirst IPv6 Network',
  '2001:db8::20\t2001:db8::29\t64511\tZZ\tMiddle IPv6 Network',
  '2001:db8:0:ffff:ffff:ffff:ffff:fffe\t2001:db8:1::1\t64512\tZZ\tCrossing IPv6 Network',
  'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\tffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\t4294967295\tZZ\tHighest IPv6 Network',
].join('\n');

describe('iptoasn binary index', () => {
  it('finds exact IPv4 and IPv6 boundaries, gaps, and high values', () => {
    const index = decodeAsnIndex(buildAsnIndexFromTsv(representativeTsv));

    expect(index.lookup('1.0.0.0')).toEqual({
      asn: 64500,
      operator: 'First Network',
      source: 'iptoasn',
    });
    expect(index.lookup('1.0.0.9')?.asn).toBe(64500);
    expect(index.lookup('1.0.0.10')).toBeNull();
    expect(index.lookup('1.0.0.20')?.asn).toBe(64501);
    expect(index.lookup('1.0.0.29')?.asn).toBe(64501);
    expect(index.lookup('255.255.255.255')).toEqual({
      asn: 4_294_967_295,
      operator: 'Highest Network',
      source: 'iptoasn',
    });

    expect(index.lookup('2001:db8::')?.asn).toBe(64510);
    expect(index.lookup('2001:db8::9')?.asn).toBe(64510);
    expect(index.lookup('2001:db8::a')).toBeNull();
    expect(index.lookup('2001:db8::20')?.asn).toBe(64511);
    expect(index.lookup('2001:db8::29')?.asn).toBe(64511);
    expect(index.lookup('2001:0db8:0000:ffff:ffff:ffff:ffff:ffff')?.asn).toBe(
      64512,
    );
    expect(index.lookup('2001:db8:1::')?.asn).toBe(64512);
    expect(index.lookup('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')).toEqual({
      asn: 4_294_967_295,
      operator: 'Highest IPv6 Network',
      source: 'iptoasn',
    });
    expect(index.lookup('not-an-address')).toBeNull();
  });

  it('binary-searches first, middle, and last records in each address family', () => {
    const index = decodeAsnIndex(buildAsnIndexFromTsv(representativeTsv));

    expect(index.lookup('1.0.0.1')?.operator).toBe('First Network');
    expect(index.lookup('1.0.0.21')?.operator).toBe('Middle Network');
    expect(index.lookup('255.255.255.255')?.operator).toBe('Highest Network');
    expect(index.lookup('2001:db8::1')?.operator).toBe('First IPv6 Network');
    expect(index.lookup('2001:db8::21')?.operator).toBe('Middle IPv6 Network');
    expect(
      index.lookup('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')?.operator,
    ).toBe('Highest IPv6 Network');
  });

  it.each([
    ['', 'empty'],
    ['1.0.0.0\t1.0.0.1\t64500\tZZ', 'five columns'],
    [
      '1.0.0.2\t1.0.0.1\t64500\tZZ\tBackwards\n2001:db8::\t2001:db8::1\t64500\tZZ\tIPv6',
      'range',
    ],
    [
      '1.0.0.2\t1.0.0.3\t64500\tZZ\tSecond\n1.0.0.0\t1.0.0.1\t64500\tZZ\tFirst\n2001:db8::\t2001:db8::1\t64500\tZZ\tIPv6',
      'sorted',
    ],
    [
      '1.0.0.0\t1.0.0.9\t64500\tZZ\tFirst\n1.0.0.9\t1.0.0.20\t64501\tZZ\tOverlap\n2001:db8::\t2001:db8::1\t64500\tZZ\tIPv6',
      'overlap',
    ],
    [
      '1.0.0.0\t1.0.0.1\t4294967296\tZZ\tToo High\n2001:db8::\t2001:db8::1\t64500\tZZ\tIPv6',
      'ASN',
    ],
    ['1.0.0.0\t1.0.0.1\t64500\tZZ\tIPv4 only', 'both IPv4 and IPv6'],
  ])('rejects malformed source data (%s)', (tsv, expected) => {
    expect(() => buildAsnIndexFromTsv(tsv)).toThrow(expected);
  });

  it('rejects a structurally corrupt binary index', () => {
    const encoded = buildAsnIndexFromTsv(representativeTsv);
    encoded[encoded.length - 1] = (encoded[encoded.length - 1] ?? 0) ^ 0xff;
    expect(() => decodeAsnIndex(encoded)).toThrow('checksum');
  });
});

describe('ASN lookup seam', () => {
  it('cold-loads once, then serves both families warm without DNS', async () => {
    const bucket = new MemoryR2Bucket();
    bucket.seed(
      `${ASN_DATASET_PREFIX}/current.v1.bin`,
      buildAsnIndexFromTsv(representativeTsv),
    );
    const cache = createAsnIndexCache();
    const query = vi.fn<Resolver['query']>();
    const config = { bucket, resolver: { query }, cache };

    await expect(lookupAsn('1.0.0.1', config)).resolves.toMatchObject({
      asn: 64500,
      source: 'iptoasn',
    });
    await expect(lookupAsn('2001:db8::1', config)).resolves.toMatchObject({
      asn: 64510,
      source: 'iptoasn',
    });
    await lookupAsn('1.0.0.2', config);

    expect(bucket.getCalls).toEqual([`${ASN_DATASET_PREFIX}/current.v1.bin`]);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an invalid address without sending a DNS query', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>();

    await expect(
      lookupAsn('not-an-address', {
        bucket,
        resolver: { query },
        cache,
      }),
    ).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('uses the exact IPv4 Cymru origin and AS-description query shapes', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>((name) => {
      if (name === '50.2.0.192.origin.asn.cymru.com') {
        return Promise.resolve(
          dnsResponse(
            message([
              txt('"64512 | 192.0.2.0/24 | ZZ | registry | 2026-01-01"'),
            ]),
          ),
        );
      }
      if (name === 'AS64512.asn.cymru.com') {
        return Promise.resolve(
          dnsResponse(
            message([
              txt('"64512 | ZZ | registry | 2026-01-01 | Example" " Operator"'),
            ]),
          ),
        );
      }
      return Promise.reject(new Error(`unexpected query ${name}`));
    });

    await expect(
      lookupAsn('192.0.2.50', { bucket, resolver: { query }, cache }),
    ).resolves.toEqual({
      asn: 64512,
      operator: 'Example Operator',
      source: 'team-cymru',
    });
    expect(query.mock.calls).toEqual([
      ['50.2.0.192.origin.asn.cymru.com', 'TXT'],
      ['AS64512.asn.cymru.com', 'TXT'],
    ]);
  });

  it('uses the full reversed-nibble IPv6 Cymru query shape', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>((name) => {
      if (name.endsWith('.origin6.asn.cymru.com')) {
        return Promise.resolve(
          dnsResponse(
            message([
              txt('"64513 | 2001:db8::/32 | ZZ | registry | 2026-01-01"'),
            ]),
          ),
        );
      }
      return Promise.resolve(
        dnsResponse(
          message([
            txt('"64513 | ZZ | registry | 2026-01-01 | IPv6 Operator"'),
          ]),
        ),
      );
    });

    await expect(
      lookupAsn('2001:db8:ffff::abcd', {
        bucket,
        resolver: { query },
        cache,
      }),
    ).resolves.toMatchObject({ asn: 64513, source: 'team-cymru' });
    expect(query.mock.calls[0]).toEqual([
      'd.c.b.a.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.f.f.f.f.8.b.d.0.1.0.0.2.origin6.asn.cymru.com',
      'TXT',
    ]);
  });

  it.each([
    ['NXDOMAIN', dnsResponse({ Status: 3 })],
    ['malformed TXT', dnsResponse(message([txt('"not an origin answer"')]))],
    [
      'wire response',
      {
        transport: 'wire' as const,
        resolver: 'primary' as const,
        message: new ArrayBuffer(0),
      },
    ],
  ])(
    'treats a %s Cymru origin response as a miss',
    async (_label, response) => {
      const { bucket, cache } = seededIndex();
      const query = vi.fn<Resolver['query']>(() => Promise.resolve(response));

      await expect(
        lookupAsn('192.0.2.50', { bucket, resolver: { query }, cache }),
      ).resolves.toBeNull();
      expect(query).toHaveBeenCalledOnce();
    },
  );

  it('treats a rejected Cymru origin lookup as a miss', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>(() =>
      Promise.reject(new Error('resolver unavailable')),
    );

    await expect(
      lookupAsn('192.0.2.50', { bucket, resolver: { query }, cache }),
    ).resolves.toBeNull();
  });

  it('keeps a valid origin ASN when its description lookup is malformed', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>((name) =>
      Promise.resolve(
        dnsResponse(
          name.startsWith('AS')
            ? message([txt('"wrong | answer"')])
            : message([
                txt('"64512 | 192.0.2.0/24 | ZZ | registry | 2026-01-01"'),
              ]),
        ),
      ),
    );

    await expect(
      lookupAsn('192.0.2.50', { bucket, resolver: { query }, cache }),
    ).resolves.toEqual({
      asn: 64512,
      operator: null,
      source: 'team-cymru',
    });
  });
});

describe('ASN index refresh', () => {
  it('streams, validates, and promotes the exact combined upstream URL', async () => {
    const bucket = new MemoryR2Bucket();
    const cache = createAsnIndexCache();
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(gzipResponse(representativeTsv)),
    );

    await expect(refreshAsnIndex({ bucket, cache, fetcher })).resolves.toEqual({
      status: 'created',
      ipv4Records: 3,
      ipv6Records: 4,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(IPTOASN_COMBINED_URL);
    expect(init).toMatchObject({
      headers: { Accept: 'application/gzip' },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(bucket.text(`${ASN_DATASET_PREFIX}/current.v1.bin`)).not.toBeNull();
  });

  it.each([
    [
      'network rejection',
      () => Promise.reject(new Error('upstream unavailable')),
      'upstream unavailable',
    ],
    [
      'non-2xx response',
      () => Promise.resolve(new Response(null, { status: 503 })),
      'HTTP 503',
    ],
    [
      'invalid gzip',
      () => Promise.resolve(new Response('not gzip', { status: 200 })),
      'gzip',
    ],
    [
      'invalid data',
      () => Promise.resolve(gzipResponse('invalid row')),
      'five columns',
    ],
  ])(
    'leaves the prior current serving after %s',
    async (_label, reply, error) => {
      const { bucket, cache } = seededIndex();
      const query = vi.fn<Resolver['query']>();
      await lookupAsn('1.0.0.1', { bucket, resolver: { query }, cache });
      const fetcher = vi.fn<typeof fetch>(reply);

      await expect(refreshAsnIndex({ bucket, cache, fetcher })).rejects.toThrow(
        error,
      );
      await expect(
        lookupAsn('1.0.0.1', { bucket, resolver: { query }, cache }),
      ).resolves.toMatchObject({ asn: 64500, source: 'iptoasn' });
    },
  );

  it('leaves the prior current and warm cache serving after a promotion conflict', async () => {
    const { bucket, cache } = seededIndex();
    const query = vi.fn<Resolver['query']>();
    await lookupAsn('1.0.0.1', { bucket, resolver: { query }, cache });
    bucket.conflictNextConditionalPut = true;
    const changed = representativeTsv.replaceAll('64500', '65000');

    await expect(
      refreshAsnIndex({
        bucket,
        cache,
        fetcher: vi.fn<typeof fetch>(() =>
          Promise.resolve(gzipResponse(changed)),
        ),
      }),
    ).rejects.toThrow('changed during promotion');
    await expect(
      lookupAsn('1.0.0.1', { bucket, resolver: { query }, cache }),
    ).resolves.toMatchObject({ asn: 64500, source: 'iptoasn' });
  });
});

function seededIndex(): {
  readonly bucket: MemoryR2Bucket;
  readonly cache: ReturnType<typeof createAsnIndexCache>;
} {
  const bucket = new MemoryR2Bucket();
  bucket.seed(
    `${ASN_DATASET_PREFIX}/current.v1.bin`,
    buildAsnIndexFromTsv(representativeTsv),
  );
  return { bucket, cache: createAsnIndexCache() };
}

function gzipResponse(tsv: string): Response {
  const body = gzipSync(encoder.encode(tsv));
  return new Response(body, {
    status: 200,
    headers: { 'Content-Length': String(body.byteLength) },
  });
}

function dnsResponse(messageValue: DohJsonMessage): DnsResponse {
  return {
    transport: 'json',
    resolver: 'primary',
    message: messageValue,
  };
}

function message(
  answers: readonly { type: number; data: string }[],
): DohJsonMessage {
  return {
    Status: 0,
    Answer: answers.map((answer) => ({
      name: 'example.invalid.',
      type: answer.type,
      TTL: 300,
      data: answer.data,
    })),
  };
}

function txt(data: string): { readonly type: 16; readonly data: string } {
  return { type: 16, data };
}

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

class MemoryR2Bucket implements VersionedR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  readonly getCalls: string[] = [];
  conflictNextConditionalPut = false;
  private nextEtag = 1;

  get(key: string): Promise<VersionedR2ObjectBody | null> {
    this.getCalls.push(key);
    const stored = this.objects.get(key);
    return Promise.resolve(
      stored === undefined
        ? null
        : {
            etag: stored.etag,
            bytes: () => Promise.resolve(stored.bytes.slice()),
          },
    );
  }

  put(
    key: string,
    value: Uint8Array,
    options: VersionedR2PutOptions = {},
  ): Promise<{ readonly etag: string } | null> {
    const current = this.objects.get(key);
    const onlyIf = conditional(options.onlyIf);
    if (this.conflictNextConditionalPut && onlyIf.etagMatches !== undefined) {
      this.conflictNextConditionalPut = false;
      return Promise.resolve(null);
    }
    if (
      onlyIf.etagMatches !== undefined &&
      current?.etag !== onlyIf.etagMatches
    ) {
      return Promise.resolve(null);
    }
    if (onlyIf.etagDoesNotMatch === '*' && current !== undefined) {
      return Promise.resolve(null);
    }
    const stored = {
      bytes: value.slice(),
      etag: `etag-${String(this.nextEtag)}`,
    };
    this.nextEtag += 1;
    this.objects.set(key, stored);
    return Promise.resolve({ etag: stored.etag });
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  seed(key: string, value: Uint8Array): void {
    const etag = `etag-${String(this.nextEtag)}`;
    this.nextEtag += 1;
    this.objects.set(key, { bytes: value.slice(), etag });
  }

  text(key: string): string | null {
    const stored = this.objects.get(key);
    return stored === undefined ? null : new TextDecoder().decode(stored.bytes);
  }
}

function conditional(value: VersionedR2PutOptions['onlyIf']): {
  readonly etagMatches?: string;
  readonly etagDoesNotMatch?: string;
} {
  if (!(value instanceof Headers)) return value ?? {};
  const etagMatches = value.get('If-Match');
  const etagDoesNotMatch = value.get('If-None-Match');
  return {
    ...(etagMatches === null ? {} : { etagMatches }),
    ...(etagDoesNotMatch === null ? {} : { etagDoesNotMatch }),
  };
}
