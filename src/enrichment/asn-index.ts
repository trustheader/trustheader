import { defaultFetch } from '../shared/fetcher';
import { Gunzip } from 'fflate';

import {
  VersionedDatasetCache,
  VersionedR2Dataset,
  type VersionedR2Bucket,
} from '../reference-data/versioned-r2';
import type { DohJsonMessage, Resolver } from '../shared/resolver';

export const IPTOASN_COMBINED_URL =
  'https://iptoasn.com/data/ip2asn-combined.tsv.gz';
export const ASN_DATASET_PREFIX = 'iptoasn';

const HEADER_BYTES = 32;
const V4_RECORD_BYTES = 20;
const V6_RECORD_BYTES = 44;
const FORMAT_VERSION = 1;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 96 * 1024 * 1024;
const MAGIC = new TextEncoder().encode('ASNIDX01');
const CRC32_TABLE = createCrc32Table();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: false,
});

export interface AsnLookup {
  readonly asn: number;
  readonly operator: string | null;
  readonly source: 'iptoasn' | 'team-cymru';
}

export interface AsnIndex {
  readonly ipv4Count: number;
  readonly ipv6Count: number;
  lookup(address: string): AsnLookup | null;
}

export interface AsnIndexOptions {
  readonly bucket: VersionedR2Bucket;
  readonly cache?: VersionedDatasetCache<AsnIndex>;
}

export interface AsnLookupOptions extends AsnIndexOptions {
  readonly resolver: Resolver;
}

export interface AsnRefreshOptions extends AsnIndexOptions {
  readonly fetcher?: typeof fetch;
}

export interface AsnRefreshResult {
  readonly status: 'created' | 'promoted' | 'unchanged';
  readonly ipv4Records: number;
  readonly ipv6Records: number;
}

class AsnDatasetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AsnDatasetValidationError';
  }
}

class ByteAccumulator {
  private bytes = new Uint8Array(4096);
  private lengthValue = 0;

  get length(): number {
    return this.lengthValue;
  }

  append(value: Uint8Array): number {
    const offset = this.lengthValue;
    this.ensure(value.byteLength);
    this.bytes.set(value, offset);
    this.lengthValue += value.byteLength;
    return offset;
  }

  appendV4(
    start: number,
    end: number,
    asn: number,
    operatorOffset: number,
    operatorLength: number,
  ): void {
    const offset = this.reserve(V4_RECORD_BYTES);
    const view = new DataView(this.bytes.buffer);
    view.setUint32(offset, start, true);
    view.setUint32(offset + 4, end, true);
    view.setUint32(offset + 8, asn, true);
    view.setUint32(offset + 12, operatorOffset, true);
    view.setUint32(offset + 16, operatorLength, true);
  }

  appendV6(
    start: Ipv6Value,
    end: Ipv6Value,
    asn: number,
    operatorOffset: number,
    operatorLength: number,
  ): void {
    const offset = this.reserve(V6_RECORD_BYTES);
    const view = new DataView(this.bytes.buffer);
    view.setBigUint64(offset, start.high, true);
    view.setBigUint64(offset + 8, start.low, true);
    view.setBigUint64(offset + 16, end.high, true);
    view.setBigUint64(offset + 24, end.low, true);
    view.setUint32(offset + 32, asn, true);
    view.setUint32(offset + 36, operatorOffset, true);
    view.setUint32(offset + 40, operatorLength, true);
  }

  view(): Uint8Array {
    return this.bytes.subarray(0, this.lengthValue);
  }

  private reserve(length: number): number {
    const offset = this.lengthValue;
    this.ensure(length);
    this.lengthValue += length;
    return offset;
  }

  private ensure(additional: number): void {
    const required = this.lengthValue + additional;
    if (required <= this.bytes.byteLength) return;
    let capacity = this.bytes.byteLength;
    while (capacity < required) capacity *= 2;
    const replacement = new Uint8Array(capacity);
    replacement.set(this.bytes.subarray(0, this.lengthValue));
    this.bytes = replacement;
  }
}

interface OperatorLocation {
  readonly offset: number;
  readonly length: number;
}

interface Ipv6Value {
  readonly high: bigint;
  readonly low: bigint;
}

class AsnIndexBuilder {
  private readonly ipv4 = new ByteAccumulator();
  private readonly ipv6 = new ByteAccumulator();
  private readonly operators = new ByteAccumulator();
  private lastV4Start: number | null = null;
  private lastV4End: number | null = null;
  private lastV6Start: Ipv6Value | null = null;
  private lastV6End: Ipv6Value | null = null;
  private ipv4CountValue = 0;
  private ipv6CountValue = 0;

  addLine(line: string): void {
    const fields = line.replace(/\r$/u, '').split('\t');
    if (fields.length !== 5) {
      throw new AsnDatasetValidationError(
        'Each iptoasn row must contain exactly five columns.',
      );
    }
    const [startText, endText, asnText, , operatorText] = fields;
    if (
      startText === undefined ||
      endText === undefined ||
      asnText === undefined ||
      operatorText === undefined
    ) {
      throw new AsnDatasetValidationError('The iptoasn row is incomplete.');
    }
    const asn = parseAsn(asnText);
    const operator = operatorText.trim();
    if (operator === '') {
      throw new AsnDatasetValidationError(
        'The iptoasn operator description must not be empty.',
      );
    }

    if (startText.includes(':') || endText.includes(':')) {
      if (!startText.includes(':') || !endText.includes(':')) {
        throw new AsnDatasetValidationError(
          'An iptoasn range must use one address family.',
        );
      }
      const start = parseIpv6(startText);
      const end = parseIpv6(endText);
      if (compareIpv6(start, end) > 0) {
        throw new AsnDatasetValidationError(
          'An iptoasn range start must not exceed its end.',
        );
      }
      if (
        this.lastV6Start !== null &&
        compareIpv6(start, this.lastV6Start) < 0
      ) {
        throw new AsnDatasetValidationError(
          'IPv6 iptoasn ranges must remain sorted.',
        );
      }
      if (this.lastV6End !== null && compareIpv6(start, this.lastV6End) <= 0) {
        throw new AsnDatasetValidationError(
          'IPv6 iptoasn ranges must not overlap.',
        );
      }
      this.lastV6Start = start;
      this.lastV6End = end;
      if (asn === 0) return;
      const operatorLocation = this.operatorLocation(operator);
      this.ipv6.appendV6(
        start,
        end,
        asn,
        operatorLocation.offset,
        operatorLocation.length,
      );
      this.ipv6CountValue += 1;
      return;
    }

    const start = parseIpv4(startText);
    const end = parseIpv4(endText);
    if (start > end) {
      throw new AsnDatasetValidationError(
        'An iptoasn range start must not exceed its end.',
      );
    }
    if (this.lastV4Start !== null && start < this.lastV4Start) {
      throw new AsnDatasetValidationError(
        'IPv4 iptoasn ranges must remain sorted.',
      );
    }
    if (this.lastV4End !== null && start <= this.lastV4End) {
      throw new AsnDatasetValidationError(
        'IPv4 iptoasn ranges must not overlap.',
      );
    }
    this.lastV4Start = start;
    this.lastV4End = end;
    if (asn === 0) return;
    const operatorLocation = this.operatorLocation(operator);
    this.ipv4.appendV4(
      start,
      end,
      asn,
      operatorLocation.offset,
      operatorLocation.length,
    );
    this.ipv4CountValue += 1;
  }

  finish(): Uint8Array {
    if (this.ipv4CountValue === 0 && this.ipv6CountValue === 0) {
      throw new AsnDatasetValidationError('The iptoasn dataset is empty.');
    }
    if (this.ipv4CountValue === 0 || this.ipv6CountValue === 0) {
      throw new AsnDatasetValidationError(
        'The iptoasn dataset must contain both IPv4 and IPv6 ranges.',
      );
    }
    const ipv4 = this.ipv4.view();
    const ipv6 = this.ipv6.view();
    const operators = this.operators.view();
    const total = HEADER_BYTES + ipv4.length + ipv6.length + operators.length;
    const result = new Uint8Array(total);
    result.set(MAGIC, 0);
    const view = new DataView(result.buffer);
    view.setUint32(8, FORMAT_VERSION, true);
    view.setUint32(12, this.ipv4CountValue, true);
    view.setUint32(16, this.ipv6CountValue, true);
    view.setUint32(20, operators.length, true);
    result.set(ipv4, HEADER_BYTES);
    result.set(ipv6, HEADER_BYTES + ipv4.length);
    result.set(operators, HEADER_BYTES + ipv4.length + ipv6.length);
    view.setUint32(24, crc32(result.subarray(HEADER_BYTES)), true);
    return result;
  }

  private operatorLocation(operator: string): OperatorLocation {
    const encoded = textEncoder.encode(operator);
    return {
      offset: this.operators.append(encoded),
      length: encoded.length,
    };
  }
}

class DecodedAsnIndex implements AsnIndex {
  readonly ipv4Count: number;
  readonly ipv6Count: number;
  private readonly v4Starts: Uint32Array;
  private readonly v4Ends: Uint32Array;
  private readonly v4Asns: Uint32Array;
  private readonly v4OperatorOffsets: Uint32Array;
  private readonly v4OperatorLengths: Uint32Array;
  private readonly v6StartHigh: BigUint64Array;
  private readonly v6StartLow: BigUint64Array;
  private readonly v6EndHigh: BigUint64Array;
  private readonly v6EndLow: BigUint64Array;
  private readonly v6Asns: Uint32Array;
  private readonly v6OperatorOffsets: Uint32Array;
  private readonly v6OperatorLengths: Uint32Array;
  private readonly operatorBytes: Uint8Array;

  constructor(bytes: Uint8Array, ipv4Count: number, ipv6Count: number) {
    this.ipv4Count = ipv4Count;
    this.ipv6Count = ipv6Count;
    this.v4Starts = new Uint32Array(ipv4Count);
    this.v4Ends = new Uint32Array(ipv4Count);
    this.v4Asns = new Uint32Array(ipv4Count);
    this.v4OperatorOffsets = new Uint32Array(ipv4Count);
    this.v4OperatorLengths = new Uint32Array(ipv4Count);
    this.v6StartHigh = new BigUint64Array(ipv6Count);
    this.v6StartLow = new BigUint64Array(ipv6Count);
    this.v6EndHigh = new BigUint64Array(ipv6Count);
    this.v6EndLow = new BigUint64Array(ipv6Count);
    this.v6Asns = new Uint32Array(ipv6Count);
    this.v6OperatorOffsets = new Uint32Array(ipv6Count);
    this.v6OperatorLengths = new Uint32Array(ipv6Count);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = HEADER_BYTES;
    for (let index = 0; index < ipv4Count; index += 1) {
      this.v4Starts[index] = view.getUint32(offset, true);
      this.v4Ends[index] = view.getUint32(offset + 4, true);
      this.v4Asns[index] = view.getUint32(offset + 8, true);
      this.v4OperatorOffsets[index] = view.getUint32(offset + 12, true);
      this.v4OperatorLengths[index] = view.getUint32(offset + 16, true);
      offset += V4_RECORD_BYTES;
    }
    for (let index = 0; index < ipv6Count; index += 1) {
      this.v6StartHigh[index] = view.getBigUint64(offset, true);
      this.v6StartLow[index] = view.getBigUint64(offset + 8, true);
      this.v6EndHigh[index] = view.getBigUint64(offset + 16, true);
      this.v6EndLow[index] = view.getBigUint64(offset + 24, true);
      this.v6Asns[index] = view.getUint32(offset + 32, true);
      this.v6OperatorOffsets[index] = view.getUint32(offset + 36, true);
      this.v6OperatorLengths[index] = view.getUint32(offset + 40, true);
      offset += V6_RECORD_BYTES;
    }
    this.operatorBytes = bytes.slice(offset);
    this.validateOperatorReferences();
  }

  lookup(address: string): AsnLookup | null {
    try {
      if (address.includes(':')) return this.lookupV6(parseIpv6(address));
      return this.lookupV4(parseIpv4(address));
    } catch {
      return null;
    }
  }

  private lookupV4(address: number): AsnLookup | null {
    let low = 0;
    let high = this.ipv4Count - 1;
    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2);
      const start = this.v4Starts[middle];
      const end = this.v4Ends[middle];
      if (start === undefined || end === undefined) return null;
      if (address < start) high = middle - 1;
      else if (address > end) low = middle + 1;
      else
        return this.resultAt(
          this.v4Asns,
          this.v4OperatorOffsets,
          this.v4OperatorLengths,
          middle,
        );
    }
    return null;
  }

  private lookupV6(address: Ipv6Value): AsnLookup | null {
    let low = 0;
    let high = this.ipv6Count - 1;
    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2);
      const start = this.v6Value(this.v6StartHigh, this.v6StartLow, middle);
      const end = this.v6Value(this.v6EndHigh, this.v6EndLow, middle);
      if (start === null || end === null) return null;
      if (compareIpv6(address, start) < 0) high = middle - 1;
      else if (compareIpv6(address, end) > 0) low = middle + 1;
      else
        return this.resultAt(
          this.v6Asns,
          this.v6OperatorOffsets,
          this.v6OperatorLengths,
          middle,
        );
    }
    return null;
  }

  private v6Value(
    highValues: BigUint64Array,
    lowValues: BigUint64Array,
    index: number,
  ): Ipv6Value | null {
    const high = highValues[index];
    const low = lowValues[index];
    return high === undefined || low === undefined ? null : { high, low };
  }

  private resultAt(
    asns: Uint32Array,
    offsets: Uint32Array,
    lengths: Uint32Array,
    index: number,
  ): AsnLookup | null {
    const asn = asns[index];
    const offset = offsets[index];
    const length = lengths[index];
    if (asn === undefined || offset === undefined || length === undefined) {
      return null;
    }
    return {
      asn,
      operator: textDecoder.decode(
        this.operatorBytes.subarray(offset, offset + length),
      ),
      source: 'iptoasn',
    };
  }

  private validateOperatorReferences(): void {
    for (const [offsets, lengths] of [
      [this.v4OperatorOffsets, this.v4OperatorLengths],
      [this.v6OperatorOffsets, this.v6OperatorLengths],
    ] as const) {
      for (let index = 0; index < offsets.length; index += 1) {
        const offset = offsets[index];
        const length = lengths[index];
        if (
          offset === undefined ||
          length === undefined ||
          length === 0 ||
          offset + length > this.operatorBytes.length
        ) {
          throw new AsnDatasetValidationError(
            'The ASN index contains an invalid operator reference.',
          );
        }
      }
    }
  }
}

const moduleCache = new VersionedDatasetCache<AsnIndex>();

export function createAsnIndexCache(): VersionedDatasetCache<AsnIndex> {
  return new VersionedDatasetCache<AsnIndex>();
}

export function buildAsnIndexFromTsv(tsv: string): Uint8Array {
  const builder = new AsnIndexBuilder();
  for (const line of tsv.split('\n')) {
    if (line.replace(/\r$/u, '') === '') continue;
    builder.addLine(line);
  }
  return builder.finish();
}

export function decodeAsnIndex(bytes: Uint8Array): AsnIndex {
  if (bytes.byteLength < HEADER_BYTES) {
    throw new AsnDatasetValidationError('The ASN index header is truncated.');
  }
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (bytes[index] !== MAGIC[index]) {
      throw new AsnDatasetValidationError('The ASN index magic is invalid.');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8, true) !== FORMAT_VERSION) {
    throw new AsnDatasetValidationError(
      'The ASN index version is unsupported.',
    );
  }
  const ipv4Count = view.getUint32(12, true);
  const ipv6Count = view.getUint32(16, true);
  const operatorBytes = view.getUint32(20, true);
  if (ipv4Count === 0 || ipv6Count === 0) {
    throw new AsnDatasetValidationError(
      'The ASN index must contain both IPv4 and IPv6 records.',
    );
  }
  const expectedLength =
    HEADER_BYTES +
    ipv4Count * V4_RECORD_BYTES +
    ipv6Count * V6_RECORD_BYTES +
    operatorBytes;
  if (
    !Number.isSafeInteger(expectedLength) ||
    expectedLength !== bytes.length
  ) {
    throw new AsnDatasetValidationError('The ASN index length is invalid.');
  }
  const expectedChecksum = view.getUint32(24, true);
  const actualChecksum = crc32(bytes.subarray(HEADER_BYTES));
  if (expectedChecksum !== actualChecksum) {
    throw new AsnDatasetValidationError('The ASN index checksum is invalid.');
  }
  return new DecodedAsnIndex(bytes, ipv4Count, ipv6Count);
}

export async function lookupAsn(
  address: string,
  options: AsnLookupOptions,
): Promise<AsnLookup | null> {
  let indexResult: AsnLookup | null = null;
  try {
    indexResult = await dataset(options)
      .load()
      .then((index) => index.lookup(address));
  } catch {
    // An unavailable/corrupt index is a miss; the bounded Resolver owns fallback I/O.
  }
  if (indexResult !== null) return indexResult;
  return lookupTeamCymru(address, options.resolver);
}

export async function refreshAsnIndex(
  options: AsnRefreshOptions,
): Promise<AsnRefreshResult> {
  const fetcher = options.fetcher ?? defaultFetch;
  const response = await fetcher(IPTOASN_COMBINED_URL, {
    headers: { Accept: 'application/gzip' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(
      `iptoasn refresh returned HTTP ${String(response.status)}.`,
    );
  }
  if (response.body === null) {
    throw new Error('iptoasn refresh returned no gzip response body.');
  }

  const builder = new AsnIndexBuilder();
  let carry = '';
  let compressedBytes = 0;
  let decompressedBytes = 0;
  const decoder = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: false,
  });
  const reader = response.body.getReader();
  const gunzip = new Gunzip((chunk: Uint8Array) => {
    decompressedBytes += chunk.byteLength;
    if (decompressedBytes > MAX_DECOMPRESSED_BYTES) {
      throw new AsnDatasetValidationError(
        'The decompressed iptoasn dataset exceeds the safety ceiling.',
      );
    }
    carry += decoder.decode(chunk, { stream: true });
    let newline = carry.indexOf('\n');
    while (newline !== -1) {
      const line = carry.slice(0, newline);
      carry = carry.slice(newline + 1);
      if (line.replace(/\r$/u, '') !== '') builder.addLine(line);
      newline = carry.indexOf('\n');
    }
  });

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) {
        throw new Error('iptoasn returned a non-binary gzip chunk.');
      }
      compressedBytes += value.byteLength;
      if (compressedBytes > MAX_COMPRESSED_BYTES) {
        throw new AsnDatasetValidationError(
          'The compressed iptoasn dataset exceeds the safety ceiling.',
        );
      }
      gunzip.push(value, false);
    }
    gunzip.push(new Uint8Array(), true);
    carry += decoder.decode();
  } catch (error: unknown) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof AsnDatasetValidationError) throw error;
    throw gzipError(error);
  } finally {
    reader.releaseLock();
  }
  if (carry.replace(/\r$/u, '') !== '') builder.addLine(carry);

  const promotion = await dataset(options).promote(builder.finish());
  return {
    status: promotion.status,
    ipv4Records: promotion.value.ipv4Count,
    ipv6Records: promotion.value.ipv6Count,
  };
}

function dataset(options: AsnIndexOptions): VersionedR2Dataset<AsnIndex> {
  return new VersionedR2Dataset({
    bucket: options.bucket,
    prefix: ASN_DATASET_PREFIX,
    decode: decodeAsnIndex,
    cache: options.cache ?? moduleCache,
  });
}

function parseAsn(value: string): number {
  if (!/^\d+$/u.test(value)) {
    throw new AsnDatasetValidationError('The iptoasn ASN must be an integer.');
  }
  const asn = Number(value);
  if (!Number.isSafeInteger(asn) || asn < 0 || asn > 0xffff_ffff) {
    throw new AsnDatasetValidationError(
      'The iptoasn ASN must fit an unsigned 32-bit integer.',
    );
  }
  return asn;
}

function parseIpv4(value: string): number {
  if (value !== value.trim()) {
    throw new AsnDatasetValidationError('The IPv4 address is invalid.');
  }
  const parts = value.split('.');
  if (parts.length !== 4) {
    throw new AsnDatasetValidationError('The IPv4 address is invalid.');
  }
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) {
      throw new AsnDatasetValidationError('The IPv4 address is invalid.');
    }
    const octet = Number(part);
    if (octet > 255) {
      throw new AsnDatasetValidationError('The IPv4 address is invalid.');
    }
    result = result * 256 + octet;
  }
  return result;
}

function parseIpv6(value: string): Ipv6Value {
  if (value !== value.trim() || value === '' || value.includes('%')) {
    throw new AsnDatasetValidationError('The IPv6 address is invalid.');
  }
  let normalized = value.toLowerCase();
  if (normalized.includes('.')) {
    const colon = normalized.lastIndexOf(':');
    if (colon === -1) {
      throw new AsnDatasetValidationError('The IPv6 address is invalid.');
    }
    const ipv4 = parseIpv4(normalized.slice(colon + 1));
    normalized = `${normalized.slice(0, colon)}:${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const separator = normalized.indexOf('::');
  if (separator !== -1 && normalized.slice(separator + 2).includes('::')) {
    throw new AsnDatasetValidationError('The IPv6 address is invalid.');
  }
  const compressed = separator !== -1;
  const leftText = compressed ? normalized.slice(0, separator) : normalized;
  const rightText = compressed ? normalized.slice(separator + 2) : '';
  const left = leftText === '' ? [] : leftText.split(':');
  const right = rightText === '' ? [] : rightText.split(':');
  if (left.some((part) => part === '') || right.some((part) => part === '')) {
    throw new AsnDatasetValidationError('The IPv6 address is invalid.');
  }
  if (
    (!compressed && left.length !== 8) ||
    (compressed && left.length + right.length >= 8)
  ) {
    throw new AsnDatasetValidationError('The IPv6 address is invalid.');
  }
  const missing = compressed ? 8 - left.length - right.length : 0;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  const numbers = parts.map((part) => {
    if (!/^[0-9a-f]{1,4}$/u.test(part)) {
      throw new AsnDatasetValidationError('The IPv6 address is invalid.');
    }
    return Number.parseInt(part, 16);
  });
  let high = 0n;
  let low = 0n;
  for (let index = 0; index < 4; index += 1) {
    high = (high << 16n) | BigInt(numbers[index] ?? 0);
  }
  for (let index = 4; index < 8; index += 1) {
    low = (low << 16n) | BigInt(numbers[index] ?? 0);
  }
  return { high, low };
}

function compareIpv6(left: Ipv6Value, right: Ipv6Value): number {
  if (left.high < right.high) return -1;
  if (left.high > right.high) return 1;
  if (left.low < right.low) return -1;
  if (left.low > right.low) return 1;
  return 0;
}

async function lookupTeamCymru(
  address: string,
  resolver: Resolver,
): Promise<AsnLookup | null> {
  let originName: string;
  try {
    originName = address.includes(':')
      ? `${ipv6NibbleReverse(address)}.origin6.asn.cymru.com`
      : `${ipv4Reverse(address)}.origin.asn.cymru.com`;
  } catch {
    return null;
  }
  try {
    const origin = await resolver.query(originName, 'TXT');
    const originText = firstTxt(
      origin.transport === 'json' ? origin.message : null,
    );
    if (originText === null) return null;
    const firstField = originText.split('|', 1)[0]?.trim() ?? '';
    const asnText = firstField.split(/\s+/u)[0] ?? '';
    if (!/^\d+$/u.test(asnText)) return null;
    const asn = Number(asnText);
    if (!Number.isSafeInteger(asn) || asn < 0 || asn > 0xffff_ffff) return null;
    let operator: string | null = null;
    try {
      const description = await resolver.query(
        `AS${String(asn)}.asn.cymru.com`,
        'TXT',
      );
      const descriptionText = firstTxt(
        description.transport === 'json' ? description.message : null,
      );
      const fields = descriptionText?.split('|').map((field) => field.trim());
      operator =
        fields !== undefined && fields.length >= 5 && fields[4] !== ''
          ? fields.slice(4).join(' | ')
          : null;
    } catch {
      operator = null;
    }
    return { asn, operator, source: 'team-cymru' };
  } catch {
    return null;
  }
}

function firstTxt(message: DohJsonMessage | null): string | null {
  if (message?.Status !== 0) return null;
  for (const answer of message.Answer ?? []) {
    if (answer.type !== 16) continue;
    const decoded = decodeTxt(answer.data);
    if (decoded !== null) return decoded;
  }
  return null;
}

function decodeTxt(value: string): string | null {
  const chunks = [...value.matchAll(/"((?:[^"\\]|\\.)*)"/gu)];
  if (chunks.length === 0) return null;
  return chunks
    .map((chunk) =>
      (chunk[1] ?? '').replace(/\\"/gu, '"').replace(/\\\\/gu, '\\'),
    )
    .join('');
}

function ipv6NibbleReverse(address: string): string {
  const value = parseIpv6(address);
  const full = `${value.high.toString(16).padStart(16, '0')}${value.low.toString(16).padStart(16, '0')}`;
  let reversed = '';
  for (let index = full.length - 1; index >= 0; index -= 1) {
    reversed += `${full[index] ?? ''}${index === 0 ? '' : '.'}`;
  }
  return reversed;
}

function ipv4Reverse(address: string): string {
  const value = parseIpv4(address);
  return [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    value >>> 24,
  ].join('.');
}

function gzipError(error: unknown): Error {
  const detail = error instanceof Error ? ` ${error.message}` : '';
  return new Error(`Failed to decompress the iptoasn gzip dataset.${detail}`);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0);
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (value & 1 ? 0xedb8_8320 : 0);
    }
    table[index] = value;
  }
  return table;
}
