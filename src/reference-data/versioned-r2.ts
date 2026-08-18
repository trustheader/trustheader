export interface VersionedR2ObjectBody {
  readonly etag: string;
  bytes(): Promise<Uint8Array>;
}

export interface VersionedR2Conditional {
  readonly etagMatches?: string;
  readonly etagDoesNotMatch?: string;
}

export interface VersionedR2PutOptions {
  readonly onlyIf?: VersionedR2Conditional | Headers;
  readonly httpMetadata?: { readonly contentType: string };
}

/** The structural subset of an R2 binding used by a versioned dataset. */
export interface VersionedR2Bucket {
  get(key: string): Promise<VersionedR2ObjectBody | null>;
  put(
    key: string,
    value: Uint8Array,
    options?: VersionedR2PutOptions,
  ): Promise<{ readonly etag: string } | null>;
  delete(key: string): Promise<void>;
}

export class VersionedDatasetUnavailableError extends Error {
  constructor(prefix: string) {
    super(`No valid ${prefix} dataset version is available.`);
    this.name = 'VersionedDatasetUnavailableError';
  }
}

export class VersionedDatasetConflictError extends Error {
  constructor(prefix: string) {
    super(`The ${prefix} dataset changed during promotion.`);
    this.name = 'VersionedDatasetConflictError';
  }
}

/**
 * Holds only an immutable decoded value (or its in-flight load), never an R2
 * binding. One instance may therefore live safely at module scope.
 */
export class VersionedDatasetCache<T> {
  private current: Promise<T> | null = null;

  get(): Promise<T> | null {
    return this.current;
  }

  begin(load: Promise<T>): void {
    this.current = load;
  }

  replace(value: T): void {
    this.current = Promise.resolve(value);
  }

  clearIf(load: Promise<T>): void {
    if (this.current === load) {
      this.current = null;
    }
  }
}

export interface VersionedR2DatasetOptions<T> {
  readonly bucket: VersionedR2Bucket;
  readonly prefix: string;
  readonly decode: (bytes: Uint8Array) => T;
  readonly cache: VersionedDatasetCache<T>;
}

export interface VersionedDatasetPromotion<T> {
  readonly status: 'created' | 'promoted' | 'unchanged';
  readonly value: T;
}

const OBJECT_METADATA = {
  contentType: 'application/octet-stream',
} as const;

/**
 * Validates, cold-loads, and atomically advances one current/previous pair.
 * The caller must serialize refreshes; the ETag precondition is the final
 * stale-writer guard, not a replacement for coordination.
 */
export class VersionedR2Dataset<T> {
  readonly currentKey: string;
  readonly previousKey: string;
  private readonly bucket: VersionedR2Bucket;
  private readonly decode: (bytes: Uint8Array) => T;
  private readonly cache: VersionedDatasetCache<T>;
  private readonly prefix: string;

  constructor(options: VersionedR2DatasetOptions<T>) {
    this.prefix = validatePrefix(options.prefix);
    this.currentKey = `${this.prefix}/current.v1.bin`;
    this.previousKey = `${this.prefix}/previous.v1.bin`;
    this.bucket = options.bucket;
    this.decode = options.decode;
    this.cache = options.cache;
  }

  load(): Promise<T> {
    const warm = this.cache.get();
    if (warm !== null) {
      return warm;
    }

    const loading = this.loadCold();
    this.cache.begin(loading);
    void loading.catch(() => {
      this.cache.clearIf(loading);
    });
    return loading;
  }

  async promote(candidate: Uint8Array): Promise<VersionedDatasetPromotion<T>> {
    // Decode first: no R2 object changes until the candidate is known-good.
    const decoded = this.decode(candidate);
    const current = await this.bucket.get(this.currentKey);

    if (current === null) {
      const created = await this.bucket.put(this.currentKey, candidate, {
        onlyIf: new Headers({ 'If-None-Match': '*' }),
        httpMetadata: OBJECT_METADATA,
      });
      if (created === null) {
        throw new VersionedDatasetConflictError(this.prefix);
      }
      this.cache.replace(decoded);
      return { status: 'created', value: decoded };
    }

    const currentBytes = await current.bytes();
    if (bytesEqual(currentBytes, candidate)) {
      this.cache.replace(decoded);
      return { status: 'unchanged', value: decoded };
    }
    if (isValid(currentBytes, this.decode)) {
      const previous = await this.bucket.get(this.previousKey);
      const previousBytes = previous === null ? null : await previous.bytes();
      const copied = await this.bucket.put(this.previousKey, currentBytes, {
        httpMetadata: OBJECT_METADATA,
      });
      if (copied === null) {
        throw new Error(
          `Could not retain the previous ${this.prefix} dataset.`,
        );
      }

      try {
        const promoted = await this.bucket.put(this.currentKey, candidate, {
          onlyIf: { etagMatches: current.etag },
          httpMetadata: OBJECT_METADATA,
        });
        if (promoted === null) {
          throw new VersionedDatasetConflictError(this.prefix);
        }
      } catch (error: unknown) {
        await this.restorePrevious(previousBytes);
        throw error;
      }
    } else {
      const promoted = await this.bucket.put(this.currentKey, candidate, {
        onlyIf: { etagMatches: current.etag },
        httpMetadata: OBJECT_METADATA,
      });
      if (promoted === null) {
        throw new VersionedDatasetConflictError(this.prefix);
      }
    }

    this.cache.replace(decoded);
    return { status: 'promoted', value: decoded };
  }

  private async loadCold(): Promise<T> {
    const current = await this.readValid(this.currentKey);
    if (current !== null) {
      return current;
    }

    const previous = await this.readValid(this.previousKey);
    if (previous !== null) {
      return previous;
    }
    throw new VersionedDatasetUnavailableError(this.prefix);
  }

  private async readValid(key: string): Promise<T | null> {
    try {
      const object = await this.bucket.get(key);
      if (object === null) {
        return null;
      }
      return this.decode(await object.bytes());
    } catch {
      return null;
    }
  }

  private async restorePrevious(
    previousBytes: Uint8Array | null,
  ): Promise<void> {
    if (previousBytes === null) {
      await this.bucket.delete(this.previousKey);
      return;
    }
    const restored = await this.bucket.put(this.previousKey, previousBytes, {
      httpMetadata: OBJECT_METADATA,
    });
    if (restored === null) {
      throw new Error(`Could not restore the previous ${this.prefix} dataset.`);
    }
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isValid(
  bytes: Uint8Array,
  decode: (bytes: Uint8Array) => unknown,
): boolean {
  try {
    decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function validatePrefix(prefix: string): string {
  if (
    !/^[a-z0-9](?:[a-z0-9/-]*[a-z0-9])?$/u.test(prefix) ||
    prefix.includes('//') ||
    prefix.split('/').includes('..')
  ) {
    throw new Error('Versioned dataset prefix is invalid.');
  }
  return prefix;
}
