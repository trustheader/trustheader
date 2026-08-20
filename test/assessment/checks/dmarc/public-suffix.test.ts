import { describe, expect, it } from 'vitest';

import type {
  VersionedR2Bucket,
  VersionedR2ObjectBody,
} from '../../../../src/reference-data/versioned-r2';
import { VersionedDatasetCache } from '../../../../src/reference-data/versioned-r2';
import {
  buildPublicSuffixIndex,
  compareDiscoveryWithPublicSuffixIndex,
  decodePublicSuffixIndex,
  loadPublicSuffixIndex,
  refreshPublicSuffixIndex,
  type PublicSuffixIndex,
} from '../../../../src/assessment/checks/dmarc/public-suffix';

const SAMPLE = `// Mozilla Public License 2.0\ncom\nuk\nco.uk\n*.ck\n!www.ck\n`;

describe('legacy public-suffix comparison index', () => {
  it('retains source provenance and licence in the derived index', () => {
    const encoded = new TextDecoder().decode(buildPublicSuffixIndex(SAMPLE));

    expect(encoded).toContain('MPL-2.0');
    expect(encoded).toContain(
      'https://publicsuffix.org/list/public_suffix_list.dat',
    );
  });

  it('implements exact, wildcard, exception, and default PSL rules', () => {
    const index = decodePublicSuffixIndex(buildPublicSuffixIndex(SAMPLE));

    expect(index.organisationalDomain('mail.example.co.uk')).toBe(
      'example.co.uk',
    );
    expect(index.organisationalDomain('a.b.ck')).toBe('a.b.ck');
    expect(index.organisationalDomain('a.www.ck')).toBe('www.ck');
    expect(index.organisationalDomain('mail.example.unknown')).toBe(
      'example.unknown',
    );
    expect(index.organisationalDomain('co.uk')).toBeNull();
  });

  it('uses the versioned R2 current object and surfaces divergence', async () => {
    const bucket = new MemoryBucket();
    await refreshPublicSuffixIndex({
      bucket,
      cache: new VersionedDatasetCache(),
      fetcher: () => Promise.resolve(new Response(SAMPLE)),
    });

    const outcome = await compareDiscoveryWithPublicSuffixIndex(
      'division.example.co.uk',
      'division.example.co.uk',
      { bucket, cache: new VersionedDatasetCache() },
    );

    expect([...bucket.objects.keys()]).toEqual([
      'public-suffix-list/current.v1.bin',
    ]);
    expect(outcome).toEqual({
      status: 'compared',
      comparison: {
        treeWalkOrganisationalDomain: 'division.example.co.uk',
        pslOrganisationalDomain: 'example.co.uk',
        diverges: true,
      },
    });
  });

  it('reports an unavailable comparison as skipped, never as a pass', async () => {
    await expect(
      compareDiscoveryWithPublicSuffixIndex('example.test', 'example.test', {
        bucket: new MemoryBucket(),
        cache: new VersionedDatasetCache(),
      }),
    ).resolves.toEqual({
      status: 'skipped',
      reason: 'public-suffix-index-unavailable',
    });
  });

  it('rejects truncated indexes instead of caching partial data', async () => {
    const bucket = new MemoryBucket();
    bucket.objects.set(
      'public-suffix-list/current.v1.bin',
      new TextEncoder().encode('PSLIDX01\n1\ncom'),
    );

    await expect(
      loadPublicSuffixIndex({
        bucket,
        cache: new VersionedDatasetCache<PublicSuffixIndex>(),
      }),
    ).rejects.toThrow(
      'No valid public-suffix-list dataset version is available.',
    );
  });
});

class MemoryBucket implements VersionedR2Bucket {
  readonly objects = new Map<string, Uint8Array>();
  private revision = 0;

  get(key: string): Promise<VersionedR2ObjectBody | null> {
    const bytes = this.objects.get(key);
    if (bytes === undefined) return Promise.resolve(null);
    return Promise.resolve({
      etag: String(this.revision),
      bytes: () => Promise.resolve(bytes.slice()),
    });
  }

  put(key: string, value: Uint8Array): Promise<{ readonly etag: string }> {
    this.objects.set(key, value.slice());
    this.revision += 1;
    return Promise.resolve({ etag: String(this.revision) });
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}
