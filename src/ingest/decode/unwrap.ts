import { concatBytes, toUint8Array, type ByteSource } from './bytes';
import { DecodeError } from './errors';
import { decompressGzip } from './gzip';
import { assertContainerDepth, assertNoDoctypeOrEntity } from './hardening';
import {
  detectFormat,
  type DetectionMetadata,
  type PayloadFormat,
} from './magic';
import { normalizeDecodeLimits, type DecodeLimits } from './limits';
import { extractZip } from './zip';

export interface UnwrappedPayload {
  readonly bytes: Uint8Array;
  readonly format: Exclude<PayloadFormat, 'gzip' | 'zip'>;
  readonly containerDepth: number;
  readonly containerFormats: readonly ('gzip' | 'zip')[];
  readonly diagnostics: {
    readonly filename: string | null;
    readonly declaredContentType: string | null;
  };
}

export interface DecodeBudget {
  decompressedBytes: number;
}

export interface UnwrapOptions extends DecodeLimits, DetectionMetadata {
  /** @internal Shared by one message so attachment limits cannot reset. */
  budget?: DecodeBudget;
}

export async function unwrapPayload(
  source: ByteSource,
  options: UnwrapOptions = {},
): Promise<readonly UnwrappedPayload[]> {
  const bytes = toUint8Array(source);
  const limits = normalizeDecodeLimits(options);
  const leaves: UnwrappedPayload[] = [];
  const budget = options.budget ?? { decompressedBytes: 0 };
  const diagnostics = {
    filename: options.filename ?? null,
    declaredContentType: options.declaredContentType ?? null,
  };

  await visit(bytes, 0, [], diagnostics);
  return leaves;

  async function visit(
    current: Uint8Array,
    depth: number,
    containerFormats: readonly ('gzip' | 'zip')[],
    currentDiagnostics: UnwrappedPayload['diagnostics'],
  ): Promise<void> {
    const format = detectFormat(current);
    if (format === 'gzip') {
      assertContainerDepth(depth, limits.maxContainerDepth);
      const expanded = await decompressGzip(current, limits);
      accountDecompressed(expanded.byteLength);
      assertNoDoctypeOrEntity(expanded);
      await visit(expanded, depth + 1, [...containerFormats, 'gzip'], {
        ...currentDiagnostics,
      });
      return;
    }
    if (format === 'zip') {
      assertContainerDepth(depth, limits.maxContainerDepth);
      const entries = await extractZip(current, limits);
      if (entries.length === 0) {
        leaves.push({
          bytes: new Uint8Array(current),
          format: 'unknown',
          containerDepth: depth + 1,
          containerFormats: [...containerFormats, 'zip'],
          diagnostics: currentDiagnostics,
        });
        return;
      }
      for (const entry of entries) {
        accountDecompressed(entry.bytes.byteLength);
        assertNoDoctypeOrEntity(entry.bytes);
        await visit(entry.bytes, depth + 1, [...containerFormats, 'zip'], {
          ...currentDiagnostics,
          filename: entry.name,
        });
      }
      return;
    }

    assertNoDoctypeOrEntity(current);
    if (containerFormats.length === 0) {
      accountDecompressed(current.byteLength);
    }
    leaves.push({
      bytes: new Uint8Array(concatBytes([current])),
      format,
      containerDepth: depth,
      containerFormats,
      diagnostics: currentDiagnostics,
    });
  }

  function accountDecompressed(byteCount: number): void {
    budget.decompressedBytes += byteCount;
    if (budget.decompressedBytes > limits.maxDecompressedBytes) {
      throw new DecodeError(
        `decompressed output exceeds ${String(limits.maxDecompressedBytes)} bytes`,
        'decompressed-size-exceeded',
      );
    }
  }
}

export const decodePayload = unwrapPayload;
