import { describe, expect, it } from 'vitest';

import {
  VersionedDatasetCache,
  VersionedDatasetConflictError,
  VersionedDatasetUnavailableError,
  VersionedR2Dataset,
  type VersionedR2Bucket,
  type VersionedR2ObjectBody,
  type VersionedR2PutOptions,
} from '../../src/reference-data/versioned-r2';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

function decodeVersion(value: Uint8Array): string {
  const decoded = decoder.decode(value);
  if (!/^v\d+$/u.test(decoded)) {
    throw new Error('invalid version');
  }
  return decoded;
}

describe('versioned R2 dataset', () => {
  it('retains the immediate predecessor across V1, V2, and V3 promotions', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);

    await expect(dataset.promote(bytes('v1'))).resolves.toMatchObject({
      status: 'created',
      value: 'v1',
    });
    expect(bucket.text('asn/current.v1.bin')).toBe('v1');
    expect(bucket.text('asn/previous.v1.bin')).toBeNull();
    const createCondition = bucket.putOptions[0]?.onlyIf;
    expect(createCondition).toBeInstanceOf(Headers);
    expect(
      createCondition instanceof Headers
        ? createCondition.get('If-None-Match')
        : null,
    ).toBe('*');

    await expect(dataset.promote(bytes('v2'))).resolves.toMatchObject({
      status: 'promoted',
      value: 'v2',
    });
    expect(bucket.text('asn/current.v1.bin')).toBe('v2');
    expect(bucket.text('asn/previous.v1.bin')).toBe('v1');

    await expect(dataset.promote(bytes('v3'))).resolves.toMatchObject({
      status: 'promoted',
      value: 'v3',
    });
    expect(bucket.text('asn/current.v1.bin')).toBe('v3');
    expect(bucket.text('asn/previous.v1.bin')).toBe('v2');
    await expect(dataset.load()).resolves.toBe('v3');
  });

  it('keeps the true predecessor when the current candidate is replayed', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);
    await dataset.promote(bytes('v1'));
    await dataset.promote(bytes('v2'));

    await expect(dataset.promote(bytes('v2'))).resolves.toMatchObject({
      status: 'unchanged',
      value: 'v2',
    });
    expect(bucket.text('asn/current.v1.bin')).toBe('v2');
    expect(bucket.text('asn/previous.v1.bin')).toBe('v1');
  });

  it('validates a candidate before writing or reading the live object', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);

    await expect(dataset.promote(bytes('broken'))).rejects.toThrow(
      'invalid version',
    );
    expect(bucket.getCalls).toEqual([]);
    expect(bucket.putCalls).toEqual([]);
  });

  it('keeps the old current object and warm cache when the rollback copy fails', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);
    await dataset.promote(bytes('v1'));
    bucket.failPutKey = 'asn/previous.v1.bin';

    await expect(dataset.promote(bytes('v2'))).rejects.toThrow(
      'injected put failure',
    );
    expect(bucket.text('asn/current.v1.bin')).toBe('v1');
    await expect(dataset.load()).resolves.toBe('v1');
  });

  it('rejects a stale conditional replacement without changing the warm value', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);
    await dataset.promote(bytes('v1'));
    bucket.conflictNextConditionalPut = true;

    await expect(dataset.promote(bytes('v2'))).rejects.toBeInstanceOf(
      VersionedDatasetConflictError,
    );
    expect(bucket.text('asn/current.v1.bin')).toBe('v1');
    await expect(dataset.load()).resolves.toBe('v1');
  });

  it('keeps current and warm data when the current-object write fails', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);
    await dataset.promote(bytes('v1'));
    await dataset.promote(bytes('v2'));
    bucket.failPutKey = 'asn/current.v1.bin';

    await expect(dataset.promote(bytes('v3'))).rejects.toThrow(
      'injected put failure',
    );
    expect(bucket.text('asn/current.v1.bin')).toBe('v2');
    expect(bucket.text('asn/previous.v1.bin')).toBe('v1');
    await expect(dataset.load()).resolves.toBe('v2');
  });

  it('removes a newly created rollback copy when current promotion fails', async () => {
    const bucket = new MemoryR2Bucket();
    const dataset = createDataset(bucket);
    await dataset.promote(bytes('v1'));
    bucket.failPutKey = 'asn/current.v1.bin';

    await expect(dataset.promote(bytes('v2'))).rejects.toThrow(
      'injected put failure',
    );
    expect(bucket.text('asn/current.v1.bin')).toBe('v1');
    expect(bucket.text('asn/previous.v1.bin')).toBeNull();
    await expect(dataset.load()).resolves.toBe('v1');
  });

  it('cold-loads a valid previous object when current is corrupt', async () => {
    const bucket = new MemoryR2Bucket();
    bucket.seed('asn/current.v1.bin', bytes('corrupt'));
    bucket.seed('asn/previous.v1.bin', bytes('v7'));
    const dataset = createDataset(bucket);

    await expect(dataset.load()).resolves.toBe('v7');
    expect(bucket.getCalls).toEqual([
      'asn/current.v1.bin',
      'asn/previous.v1.bin',
    ]);
  });

  it('clears a rejected cold-load promise so a later request can retry', async () => {
    const bucket = new MemoryR2Bucket();
    bucket.seed('asn/current.v1.bin', bytes('v4'));
    bucket.rejectNextGet = true;
    const dataset = createDataset(bucket);

    await expect(dataset.load()).rejects.toBeInstanceOf(
      VersionedDatasetUnavailableError,
    );
    await expect(dataset.load()).resolves.toBe('v4');
  });
});

function createDataset(bucket: VersionedR2Bucket): VersionedR2Dataset<string> {
  return new VersionedR2Dataset({
    bucket,
    prefix: 'asn',
    decode: decodeVersion,
    cache: new VersionedDatasetCache<string>(),
  });
}

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

class MemoryR2Bucket implements VersionedR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  readonly getCalls: string[] = [];
  readonly putCalls: string[] = [];
  readonly putOptions: VersionedR2PutOptions[] = [];
  failPutKey: string | null = null;
  conflictNextConditionalPut = false;
  rejectNextGet = false;
  private nextEtag = 1;

  get(key: string): Promise<VersionedR2ObjectBody | null> {
    this.getCalls.push(key);
    if (this.rejectNextGet) {
      this.rejectNextGet = false;
      return Promise.reject(new Error('injected get failure'));
    }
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
    this.putCalls.push(key);
    this.putOptions.push(options);
    if (this.failPutKey === key) {
      return Promise.reject(new Error('injected put failure'));
    }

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
    const value = this.objects.get(key);
    return value === undefined ? null : decoder.decode(value.bytes);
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
