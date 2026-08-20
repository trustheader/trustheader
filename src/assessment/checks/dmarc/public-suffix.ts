import { defaultFetch } from '../../../shared/fetcher';
import {
  VersionedDatasetCache,
  VersionedR2Dataset,
  type VersionedR2Bucket,
} from '../../../reference-data/versioned-r2';

import { compareDiscoveryWithPsl, type DiscoveryComparison } from './discovery';
import { normalizeDomain } from './record';

export const PUBLIC_SUFFIX_LIST_URL =
  'https://publicsuffix.org/list/public_suffix_list.dat';
export const PUBLIC_SUFFIX_DATASET_PREFIX = 'public-suffix-list';

const FORMAT_HEADER = 'PSLIDX02';
const FORMAT_LICENCE = 'licence:MPL-2.0';
const FORMAT_SOURCE = `source:${PUBLIC_SUFFIX_LIST_URL}`;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const moduleCache = new VersionedDatasetCache<PublicSuffixIndex>();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export interface PublicSuffixIndex {
  readonly ruleCount: number;
  organisationalDomain(domain: string): string | null;
}

export interface PublicSuffixIndexOptions {
  readonly bucket: VersionedR2Bucket;
  readonly cache?: VersionedDatasetCache<PublicSuffixIndex>;
}

export interface PublicSuffixRefreshOptions extends PublicSuffixIndexOptions {
  readonly fetcher?: typeof fetch;
}

export interface PublicSuffixRefreshResult {
  readonly status: 'created' | 'promoted' | 'unchanged';
  readonly ruleCount: number;
}

export type DiscoveryComparisonOutcome =
  | {
      readonly status: 'compared';
      readonly comparison: DiscoveryComparison;
    }
  | {
      readonly status: 'skipped';
      readonly reason:
        'public-suffix-index-unavailable' | 'no-registrable-domain';
    };

class DecodedPublicSuffixIndex implements PublicSuffixIndex {
  readonly ruleCount: number;

  constructor(
    private readonly exact: ReadonlySet<string>,
    private readonly wildcard: ReadonlySet<string>,
    private readonly exception: ReadonlySet<string>,
  ) {
    this.ruleCount = exact.size + wildcard.size + exception.size;
  }

  organisationalDomain(domain: string): string | null {
    const normalized = normalizeDomain(domain);
    if (normalized === null) {
      throw new Error('Public-suffix lookup domain is invalid.');
    }
    const labels = normalized.split('.');
    let publicSuffixLabels = 1; // The prevailing default rule is "*".

    for (let index = 0; index < labels.length; index += 1) {
      const candidate = labels.slice(index).join('.');
      if (this.exception.has(candidate)) {
        publicSuffixLabels = labels.length - index - 1;
        break;
      }
      if (this.exact.has(candidate)) {
        publicSuffixLabels = Math.max(
          publicSuffixLabels,
          labels.length - index,
        );
      }
      if (
        index > 0 &&
        this.wildcard.has(candidate) &&
        labels.length - index + 1 > publicSuffixLabels
      ) {
        publicSuffixLabels = labels.length - index + 1;
      }
    }

    if (labels.length <= publicSuffixLabels) return null;
    return labels.slice(-(publicSuffixLabels + 1)).join('.');
  }
}

export function buildPublicSuffixIndex(source: string): Uint8Array {
  const rules = new Set<string>();
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('//')) continue;
    rules.add(normalizeRule(line));
  }
  if (rules.size === 0) throw new Error('The public suffix list is empty.');

  const sorted = [...rules].sort();
  return encoder.encode(
    `${FORMAT_HEADER}\n${FORMAT_SOURCE}\n${FORMAT_LICENCE}\n${String(sorted.length)}\n${sorted.join('\n')}\n`,
  );
}

export function decodePublicSuffixIndex(bytes: Uint8Array): PublicSuffixIndex {
  const lines = decoder.decode(bytes).split('\n');
  if (lines.at(-1) !== '') {
    throw new Error('The public suffix index is truncated.');
  }
  lines.pop();
  const header = lines.shift();
  const source = lines.shift();
  const licence = lines.shift();
  const countText = lines.shift();
  if (
    header !== FORMAT_HEADER ||
    source !== FORMAT_SOURCE ||
    licence !== FORMAT_LICENCE ||
    countText === undefined ||
    !/^\d+$/u.test(countText)
  ) {
    throw new Error('The public suffix index header is invalid.');
  }
  const expectedCount = Number(countText);
  if (!Number.isSafeInteger(expectedCount) || expectedCount !== lines.length) {
    throw new Error('The public suffix index rule count is invalid.');
  }

  const exact = new Set<string>();
  const wildcard = new Set<string>();
  const exception = new Set<string>();
  let previous: string | null = null;
  for (const line of lines) {
    const rule = normalizeRule(line);
    if (previous !== null && rule <= previous) {
      throw new Error('The public suffix index rules are not strictly sorted.');
    }
    previous = rule;
    if (rule.startsWith('!')) exception.add(rule.slice(1));
    else if (rule.startsWith('*.')) wildcard.add(rule.slice(2));
    else exact.add(rule);
  }
  return Object.freeze(
    new DecodedPublicSuffixIndex(exact, wildcard, exception),
  );
}

export async function loadPublicSuffixIndex(
  options: PublicSuffixIndexOptions,
): Promise<PublicSuffixIndex> {
  return dataset(options).load();
}

export async function refreshPublicSuffixIndex(
  options: PublicSuffixRefreshOptions,
): Promise<PublicSuffixRefreshResult> {
  const response = await (options.fetcher ?? defaultFetch)(
    PUBLIC_SUFFIX_LIST_URL,
    {
      headers: { Accept: 'text/plain' },
      signal: AbortSignal.timeout(60_000),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Public suffix refresh returned HTTP ${String(response.status)}.`,
    );
  }
  if (response.body === null) {
    throw new Error('Public suffix refresh returned no response body.');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) {
        throw new Error('Public suffix refresh returned a non-binary chunk.');
      }
      length += value.byteLength;
      if (length > MAX_SOURCE_BYTES) {
        throw new Error('The public suffix list exceeds the safety ceiling.');
      }
      chunks.push(value);
    }
  } catch (error: unknown) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const sourceBytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    sourceBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const candidate = buildPublicSuffixIndex(decoder.decode(sourceBytes));
  const promotion = await dataset(options).promote(candidate);
  return { status: promotion.status, ruleCount: promotion.value.ruleCount };
}

export async function compareDiscoveryWithPublicSuffixIndex(
  subjectDomain: string,
  treeWalkOrganisationalDomain: string,
  options: PublicSuffixIndexOptions,
): Promise<DiscoveryComparisonOutcome> {
  const normalizedSubject = normalizeDomain(subjectDomain);
  if (normalizedSubject === null) {
    throw new Error('Public-suffix comparison subject is invalid.');
  }

  let index: PublicSuffixIndex;
  try {
    index = await loadPublicSuffixIndex(options);
  } catch {
    return Object.freeze({
      status: 'skipped',
      reason: 'public-suffix-index-unavailable',
    });
  }
  const pslDomain = index.organisationalDomain(normalizedSubject);
  if (pslDomain === null) {
    return Object.freeze({
      status: 'skipped',
      reason: 'no-registrable-domain',
    });
  }
  return Object.freeze({
    status: 'compared',
    comparison: compareDiscoveryWithPsl(
      treeWalkOrganisationalDomain,
      pslDomain,
    ),
  });
}

function dataset(
  options: PublicSuffixIndexOptions,
): VersionedR2Dataset<PublicSuffixIndex> {
  return new VersionedR2Dataset({
    bucket: options.bucket,
    prefix: PUBLIC_SUFFIX_DATASET_PREFIX,
    decode: decodePublicSuffixIndex,
    cache: options.cache ?? moduleCache,
  });
}

function normalizeRule(rule: string): string {
  const marker = rule.startsWith('!') ? '!' : rule.startsWith('*.') ? '*.' : '';
  const body = marker === '' ? rule : rule.slice(marker.length);
  const normalized = normalizeDomain(body);
  if (normalized === null)
    throw new Error('The public suffix list contains an invalid rule.');
  return `${marker}${normalized}`;
}
