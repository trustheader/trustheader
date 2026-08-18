import {
  ArchiveSizeMismatchError,
  archiveRaw,
  createArchiveKeyGenerator,
  type ArchiveBucket,
  type ArchiveKeyInput,
  type FixedLengthStreamFactory,
} from '../storage/archive';
import type { IngestMessage } from '../shared/types';

export const TLSRPT_HTTPS_PATH = '/v1/tls' as const;

export interface TlsrptHttpEnvironment {
  readonly ARCHIVE: ArchiveBucket;
  readonly INGEST_QUEUE: {
    send(message: IngestMessage): Promise<unknown>;
  };
  readonly DEFAULT_TENANT_ID: string;
}

export interface TlsrptAdmissionInput {
  readonly tenantId: string;
  readonly clientAddress: string | null;
}

export type TlsrptRateLimitAdmission = (
  input: TlsrptAdmissionInput,
) => Promise<boolean>;

export interface TlsrptHttpHandlerOptions {
  readonly maximumRawBytes: number;
  readonly admit: TlsrptRateLimitAdmission;
  readonly now?: () => Date;
  readonly keyGenerator?: (input: ArchiveKeyInput) => string;
  readonly fixedLengthStreamFactory?: FixedLengthStreamFactory;
}

type TlsrptHttpHandler = (
  request: Request,
  environment: TlsrptHttpEnvironment,
) => Promise<Response>;

interface AcceptedMediaType {
  readonly extension: 'json' | 'gz';
}

class PayloadTooLargeError extends Error {}

export function createTlsrptHttpHandler({
  maximumRawBytes,
  admit,
  now = () => new Date(),
  keyGenerator = createArchiveKeyGenerator(),
  fixedLengthStreamFactory,
}: TlsrptHttpHandlerOptions): TlsrptHttpHandler {
  if (!Number.isSafeInteger(maximumRawBytes) || maximumRawBytes < 1) {
    throw new Error('maximumRawBytes must be a positive safe integer');
  }

  return async (request, environment) => {
    const url = new URL(request.url);
    if (url.pathname !== TLSRPT_HTTPS_PATH) {
      return response(404);
    }
    if (request.method !== 'POST') {
      return response(405, { allow: 'POST' });
    }
    if ([...url.searchParams].length !== 0) {
      return response(400);
    }

    const tenantId = environment.DEFAULT_TENANT_ID.trim();
    if (tenantId.length === 0) {
      return response(503);
    }

    let admitted: boolean;
    try {
      admitted = await admit({
        tenantId,
        clientAddress: request.headers.get('cf-connecting-ip'),
      });
    } catch {
      return response(503);
    }
    if (!admitted) {
      return response(429, { 'retry-after': '60' });
    }

    const mediaType = acceptedMediaType(request.headers.get('content-type'));
    if (mediaType === null) {
      return response(415);
    }

    const contentLength = request.headers.get('content-length');
    if (contentLength === null) {
      return response(411);
    }
    const rawSize = parseContentLength(contentLength);
    if (rawSize === null || rawSize === 0) {
      return response(400);
    }
    if (rawSize > maximumRawBytes) {
      return response(413);
    }
    if (request.body === null) {
      return response(400);
    }
    const requestBody: ReadableStream<unknown> = request.body;

    const receivedAt = now().toISOString();
    try {
      const archived = await archiveRaw({
        bucket: environment.ARCHIVE,
        raw: enforceMaximumBytes(requestBody, maximumRawBytes),
        reportType: 'tlsrpt',
        receivedAt,
        extension: mediaType.extension,
        envelopeFrom: '',
        envelopeTo: '',
        messageId: null,
        rawSize,
        keyGenerator,
        ...(fixedLengthStreamFactory === undefined
          ? {}
          : { fixedLengthStreamFactory }),
      });

      await environment.INGEST_QUEUE.send({
        tenantId,
        r2Key: archived.r2Key,
        reportTypeHint: 'tlsrpt',
        envelopeFrom: '',
        envelopeTo: '',
        messageId: null,
        receivedAt,
        rawSize,
        sha256: archived.sha256,
      });
      return response(201);
    } catch (error) {
      if (
        hasCause(error, (current) => current instanceof PayloadTooLargeError)
      ) {
        return response(413);
      }
      if (
        hasCause(
          error,
          (current) => current instanceof ArchiveSizeMismatchError,
        )
      ) {
        return response(400);
      }
      return response(503);
    }
  };
}

function acceptedMediaType(value: string | null): AcceptedMediaType | null {
  const mediaType = value?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType === 'application/tlsrpt+json') {
    return { extension: 'json' };
  }
  if (mediaType === 'application/tlsrpt+gzip') {
    return { extension: 'gz' };
  }
  return null;
}

function parseContentLength(value: string): number | null {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function enforceMaximumBytes(
  body: ReadableStream<unknown>,
  maximumRawBytes: number,
): ReadableStream<Uint8Array> {
  let observedBytes = 0;
  return body.pipeThrough(
    new TransformStream<unknown, Uint8Array>({
      transform(chunk, controller) {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('TLS report body chunk is not binary data');
        }
        observedBytes += chunk.byteLength;
        if (observedBytes > maximumRawBytes) {
          throw new PayloadTooLargeError();
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

function hasCause(value: unknown, matches: (error: Error) => boolean): boolean {
  let current = value;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    if (matches(current)) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

function response(status: number, additionalHeaders?: HeadersInit): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (additionalHeaders !== undefined) {
    new Headers(additionalHeaders).forEach((value, name) => {
      headers.set(name, value);
    });
  }
  return new Response(null, { status, headers });
}
