import type { IngestMessage } from '../shared/types';
import {
  archiveRaw,
  createArchiveKeyGenerator,
  type ArchiveBucket,
  type ArchiveKeyInput,
  type FixedLengthStreamFactory,
} from '../storage/archive';
import type { IngestMessageProcessor } from '../storage/queue-consumer';

export type BackfillExtension = 'gz' | 'zip' | 'xml' | 'json' | 'eml';

export interface BackfillSourceItem {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly extension: BackfillExtension | null;
  readonly envelopeFrom?: string;
  readonly receivedAt?: string;
}

export interface BackfillFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly modifiedAt?: string;
}

export interface BackfillProgress {
  readonly completed: number;
  readonly total: number;
  readonly name: string;
  readonly status: 'processed' | 'failed';
  readonly error?: string;
}

export interface BackfillSummary {
  readonly total: number;
  readonly processed: number;
  readonly failed: number;
  readonly failures: readonly {
    readonly name: string;
    readonly error: string;
  }[];
}

export interface BackfillOptions {
  readonly archive: ArchiveBucket;
  readonly processor: IngestMessageProcessor;
  readonly tenantId: string;
  readonly defaultEnvelopeFrom: string;
  readonly defaultEnvelopeTo: string;
  readonly now?: () => Date;
  readonly keyGenerator?: (input: ArchiveKeyInput) => string;
  readonly fixedLengthStreamFactory?: FixedLengthStreamFactory;
  readonly onProgress?: (progress: BackfillProgress) => void | Promise<void>;
}

export function adaptMbox(source: Uint8Array): readonly BackfillSourceItem[] {
  const separators: {
    readonly start: number;
    readonly contentStart: number;
    readonly envelopeFrom: string;
  }[] = [];
  let lineStart = 0;
  while (lineStart < source.byteLength) {
    let lineEnd = lineStart;
    while (lineEnd < source.byteLength && source[lineEnd] !== 0x0a) {
      lineEnd += 1;
    }
    const contentEnd =
      lineEnd > lineStart && source[lineEnd - 1] === 0x0d
        ? lineEnd - 1
        : lineEnd;
    if (startsWithAscii(source, lineStart, 'From ')) {
      const separator = new TextDecoder().decode(
        source.subarray(lineStart, contentEnd),
      );
      const envelopeFrom = separator.slice(5).split(/\s+/, 1)[0] ?? '';
      if (envelopeFrom !== '') {
        separators.push({
          start: lineStart,
          contentStart: lineEnd < source.byteLength ? lineEnd + 1 : lineEnd,
          envelopeFrom,
        });
      }
    }
    lineStart = lineEnd < source.byteLength ? lineEnd + 1 : lineEnd;
  }
  if (separators.length === 0) {
    throw new Error('mbox input contains no message separators');
  }
  return separators.map((separator, index) => ({
    name: `mbox:${String(index + 1)}.eml`,
    bytes: unescapeMboxFromLines(
      source.slice(
        separator.contentStart,
        separators[index + 1]?.start ?? source.byteLength,
      ),
    ),
    extension: 'eml',
    envelopeFrom: separator.envelopeFrom,
  }));
}

export function adaptMaildir(
  files: readonly BackfillFile[],
): readonly BackfillSourceItem[] {
  return files
    .filter((file) => /(^|\/)(?:new|cur)\//.test(normalizePath(file.path)))
    .map((file) => ({
      name: normalizePath(file.path),
      bytes: file.bytes,
      extension: 'eml' as const,
      ...(file.modifiedAt === undefined ? {} : { receivedAt: file.modifiedAt }),
    }));
}

export function adaptDirectory(
  files: readonly BackfillFile[],
): readonly BackfillSourceItem[] {
  return files.map((file) => {
    const extension = extensionFromPath(file.path);
    return {
      name: normalizePath(file.path),
      bytes:
        extension === null || extension === 'eml'
          ? file.bytes
          : wrapRawAttachment(file, extension),
      extension: extension === null ? null : 'eml',
      ...(file.modifiedAt === undefined ? {} : { receivedAt: file.modifiedAt }),
    };
  });
}

export async function runBackfill(
  items: readonly BackfillSourceItem[],
  options: BackfillOptions,
): Promise<BackfillSummary> {
  const now = options.now ?? (() => new Date());
  const keyGenerator = options.keyGenerator ?? createArchiveKeyGenerator();
  const failures: { name: string; error: string }[] = [];
  let processed = 0;
  for (const [index, item] of items.entries()) {
    let progress: BackfillProgress;
    try {
      if (item.extension === null) {
        throw new Error('unsupported backfill file extension');
      }
      const receivedAt = normalizeReceivedAt(
        item.receivedAt ?? now().toISOString(),
      );
      const envelopeFrom = item.envelopeFrom ?? options.defaultEnvelopeFrom;
      const archived = await archiveRaw({
        bucket: options.archive,
        raw: streamFrom(item.bytes),
        reportType: 'unknown',
        receivedAt,
        extension: item.extension,
        envelopeFrom,
        envelopeTo: options.defaultEnvelopeTo,
        messageId: null,
        rawSize: item.bytes.byteLength,
        ingestOrigin: 'operator-upload',
        keyGenerator,
        ...(options.fixedLengthStreamFactory === undefined
          ? {}
          : { fixedLengthStreamFactory: options.fixedLengthStreamFactory }),
      });
      const message: IngestMessage = {
        tenantId: options.tenantId,
        r2Key: archived.r2Key,
        reportTypeHint: 'unknown',
        envelopeFrom,
        envelopeTo: options.defaultEnvelopeTo,
        messageId: null,
        receivedAt,
        rawSize: item.bytes.byteLength,
        sha256: archived.sha256,
        ingestOrigin: 'operator-upload',
      };
      await options.processor.process(message, 1);
      processed += 1;
      progress = {
        completed: index + 1,
        total: items.length,
        name: item.name,
        status: 'processed',
      };
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push({ name: item.name, error: detail });
      progress = {
        completed: index + 1,
        total: items.length,
        name: item.name,
        status: 'failed',
        error: detail,
      };
    }
    await options.onProgress?.(progress);
  }
  return {
    total: items.length,
    processed,
    failed: failures.length,
    failures,
  };
}

function normalizeReceivedAt(value: string): string {
  const timestamp = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(timestamp.getTime())) {
    throw new Error('backfill receivedAt must be a valid ISO timestamp');
  }
  return timestamp.toISOString();
}

function startsWithAscii(
  source: Uint8Array,
  offset: number,
  expected: string,
): boolean {
  for (let index = 0; index < expected.length; index += 1) {
    if (source[offset + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}

function unescapeMboxFromLines(source: Uint8Array): Uint8Array {
  let escapedLines = 0;
  let lineStart = true;
  for (let index = 0; index < source.byteLength; index += 1) {
    if (lineStart && isEscapedMboxFrom(source, index)) {
      escapedLines += 1;
    }
    lineStart = source[index] === 0x0a;
  }
  if (escapedLines === 0) return source;

  const output = new Uint8Array(source.byteLength - escapedLines);
  let inputOffset = 0;
  let outputOffset = 0;
  lineStart = true;
  while (inputOffset < source.byteLength) {
    if (lineStart && isEscapedMboxFrom(source, inputOffset)) {
      inputOffset += 1;
    }
    const byte = source[inputOffset];
    if (byte === undefined) break;
    output[outputOffset] = byte;
    outputOffset += 1;
    inputOffset += 1;
    lineStart = byte === 0x0a;
  }
  return output;
}

function isEscapedMboxFrom(source: Uint8Array, offset: number): boolean {
  let cursor = offset;
  if (source[cursor] !== 0x3e) return false;
  while (source[cursor] === 0x3e) cursor += 1;
  return startsWithAscii(source, cursor, 'From ');
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/');
}

function extensionFromPath(value: string): BackfillExtension | null {
  const extension = /\.([^./\\]+)$/.exec(value)?.[1]?.toLowerCase();
  return extension === 'gz' ||
    extension === 'zip' ||
    extension === 'xml' ||
    extension === 'json' ||
    extension === 'eml'
    ? extension
    : null;
}

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}

function wrapRawAttachment(
  file: BackfillFile,
  extension: Exclude<BackfillExtension, 'eml'>,
): Uint8Array {
  const filename =
    normalizePath(file.path)
      .split('/')
      .at(-1)
      ?.replace(/[^a-z0-9._-]/gi, '_') ?? 'report';
  const boundary = 'historical-report-boundary';
  const contentType: Record<Exclude<BackfillExtension, 'eml'>, string> = {
    gz: 'application/gzip',
    zip: 'application/zip',
    xml: 'application/xml',
    json: 'application/json',
  };
  return new TextEncoder().encode(
    [
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      `Content-Type: ${contentType[extension]}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${filename}"`,
      '',
      foldBase64(encodeBase64(file.bytes)),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  );
}

function encodeBase64(bytes: Uint8Array): string {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 3) {
    const first = bytes[offset] ?? 0;
    const second = bytes[offset + 1];
    const third = bytes[offset + 2];
    output += alphabet[first >>> 2] ?? '';
    output += alphabet[((first & 0x03) << 4) | ((second ?? 0) >>> 4)] ?? '';
    output +=
      second === undefined
        ? '='
        : (alphabet[((second & 0x0f) << 2) | ((third ?? 0) >>> 6)] ?? '');
    output += third === undefined ? '=' : (alphabet[third & 0x3f] ?? '');
  }
  return output;
}

function foldBase64(value: string): string {
  const lines: string[] = [];
  for (let offset = 0; offset < value.length; offset += 76) {
    lines.push(value.slice(offset, offset + 76));
  }
  return lines.join('\r\n');
}
