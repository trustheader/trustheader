import { describe, expect, it, vi } from 'vitest';

import {
  TLSRPT_HTTPS_PATH,
  createTlsrptHttpHandler,
  type TlsrptHttpEnvironment,
} from '../../src/ingest/tlsrpt-http';
import type { ArchiveBucket } from '../../src/storage/archive';

describe('public TLS report HTTPS ingestion', () => {
  it.each([
    ['application/tlsrpt+json', 'json'],
    ['application/tlsrpt+gzip', 'gz'],
  ] as const)(
    'accepts an unauthenticated %s POST and archives before enqueueing',
    async (contentType, extension) => {
      const raw = new TextEncoder().encode('{"report-id":"synthetic"}');
      const harness = createHarness();
      const response = await harness.handler(
        reportRequest(raw, contentType),
        harness.environment,
      );

      const r2Key = `raw/tlsrpt/2026-08-18/01K2TLSRPT0000000000000000.${extension}`;
      expect(response.status).toBe(201);
      expect(harness.events).toEqual([
        `archive:staging/01K2TLSRPT0000000000000000.${extension}`,
        `archive:${r2Key}`,
        'queue',
      ]);
      expect(harness.objects.get(r2Key)).toEqual(raw);
      expect(harness.queued).toEqual([
        {
          tenantId: 'default',
          r2Key,
          reportTypeHint: 'tlsrpt',
          envelopeFrom: '',
          envelopeTo: '',
          messageId: null,
          receivedAt: '2026-08-18T05:06:07.000Z',
          rawSize: raw.byteLength,
          sha256: await sha256(raw),
        },
      ]);
    },
  );

  it('requires injectable rate-limit admission before accepting a write', async () => {
    const harness = createHarness({ admitted: false });
    const response = await harness.handler(
      reportRequest(new Uint8Array([0x7b, 0x7d]), 'application/tlsrpt+json'),
      harness.environment,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(harness.admit).toHaveBeenCalledWith({
      tenantId: 'default',
      clientAddress: null,
    });
    expect(harness.events).toEqual([]);
  });

  it.each([
    [null, 411],
    ['0', 400],
    ['65', 413],
    ['not-a-number', 400],
  ])('rejects invalid content length %s with %i', async (length, status) => {
    const harness = createHarness({ maximumRawBytes: 64 });
    const request = reportRequest(
      new Uint8Array([0x7b, 0x7d]),
      'application/tlsrpt+json',
      length,
    );

    const response = await harness.handler(request, harness.environment);

    expect(response.status).toBe(status);
    expect(harness.events).toEqual([]);
  });

  it('rejects a streamed payload that overruns a dishonest declared size', async () => {
    const harness = createHarness({ maximumRawBytes: 8 });
    const response = await harness.handler(
      reportRequest(
        new Uint8Array(16).fill(0x61),
        'application/tlsrpt+json',
        '8',
      ),
      harness.environment,
    );

    expect(response.status).toBe(413);
    expect(harness.queued).toEqual([]);
    expect(
      [...harness.objects.keys()].some((key) => key.startsWith('raw/')),
    ).toBe(false);
  });

  it('rejects unsupported media types and methods without archiving', async () => {
    const harness = createHarness();
    const wrongType = await harness.handler(
      reportRequest(new Uint8Array([0x7b, 0x7d]), 'application/json'),
      harness.environment,
    );
    const wrongMethod = await harness.handler(
      new Request(`https://reports.example.invalid${TLSRPT_HTTPS_PATH}`),
      harness.environment,
    );

    expect(wrongType.status).toBe(415);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    expect(harness.events).toEqual([]);
  });

  it('refuses dashboard routes on the public handler without consulting admission', async () => {
    const harness = createHarness();
    const response = await harness.handler(
      new Request('https://reports.example.invalid/api/v1/reports'),
      harness.environment,
    );

    expect(response.status).toBe(404);
    expect(harness.admit).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
  });
});

function createHarness(
  options: {
    admitted?: boolean;
    maximumRawBytes?: number;
  } = {},
) {
  const events: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const queued: unknown[] = [];
  const admit = vi.fn(() => Promise.resolve(options.admitted ?? true));
  const bucket: ArchiveBucket = {
    async put(key, value): Promise<void> {
      events.push(`archive:${key}`);
      objects.set(key, await readStream(value));
    },
    get(key) {
      const value = objects.get(key);
      return Promise.resolve(
        value === undefined ? null : { body: streamFrom(value) },
      );
    },
    delete(key) {
      objects.delete(key);
      return Promise.resolve();
    },
  };
  const environment: TlsrptHttpEnvironment = {
    ARCHIVE: bucket,
    INGEST_QUEUE: {
      send(message) {
        events.push('queue');
        queued.push(message);
        return Promise.resolve();
      },
    },
    DEFAULT_TENANT_ID: 'default',
  };
  const handler = createTlsrptHttpHandler({
    maximumRawBytes: options.maximumRawBytes ?? 64,
    admit,
    now: () => new Date('2026-08-18T05:06:07.000Z'),
    keyGenerator: ({ extension }) =>
      `raw/tlsrpt/2026-08-18/01K2TLSRPT0000000000000000.${extension}`,
    fixedLengthStreamFactory: () =>
      new TransformStream<Uint8Array, Uint8Array>(),
  });

  return { handler, environment, events, objects, queued, admit };
}

function reportRequest(
  body: Uint8Array,
  contentType: string,
  contentLength?: string | null,
): Request {
  const headers = new Headers({ 'content-type': contentType });
  if (contentLength !== null) {
    headers.set('content-length', contentLength ?? String(body.byteLength));
  }
  return new Request(`https://reports.example.invalid${TLSRPT_HTTPS_PATH}`, {
    method: 'POST',
    headers,
    body,
  });
}

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
