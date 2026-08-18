import { describe, expect, it } from 'vitest';

import { createLogger } from '../../src/shared/logging';
import { createIngestHandler } from '../../src/workers/ingest';

describe('ingest email edge', () => {
  it('streams one hostile MIME body into a non-empty archive and matching digest', async () => {
    const raw = new TextEncoder().encode(
      `Content-Transfer-Encoding: base64\r\n\r\n${'A'.repeat(2_000)}`,
    );
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor('01K2EDGE000000000000000001');

    await handler.email(
      email(raw),
      environment(archive.bucket, (message) => {
        queued.push(message);
        return Promise.resolve();
      }),
    );

    const archived = archive.objects.get(
      'raw/unknown/2026-08-18/01K2EDGE000000000000000001.eml',
    );
    expect(archived).toEqual(raw);
    expect(archived?.byteLength).toBeGreaterThan(0);
    expect(queued).toEqual([
      expect.objectContaining({
        rawSize: raw.byteLength,
        sha256: await sha256(raw),
      }),
    ]);
  });

  it('retains the immutable archive when enqueueing its pointer fails', async () => {
    const raw = new TextEncoder().encode('raw report');
    const archive = memoryArchive();
    const handler = handlerFor('01K2EDGE000000000000000002');

    await expect(
      handler.email(
        email(raw),
        environment(archive.bucket, () =>
          Promise.reject(new Error('queue unavailable')),
        ),
      ),
    ).rejects.toThrow('queue unavailable');

    expect(
      archive.objects.get(
        'raw/unknown/2026-08-18/01K2EDGE000000000000000002.eml',
      ),
    ).toEqual(raw);
    expect([...archive.objects.keys()]).not.toContain(
      'staging/01K2EDGE000000000000000002.eml',
    );
  });
});

function handlerFor(id: string) {
  return createIngestHandler({
    now: () => new Date('2026-08-18T01:02:03.000Z'),
    keyGenerator: () => `raw/unknown/2026-08-18/${id}.eml`,
    fixedLengthStreamFactory: () =>
      new TransformStream<Uint8Array, Uint8Array>(),
    logger: createLogger('ingest', {
      log(message) {
        void message;
      },
      warn(message) {
        void message;
      },
      error(message) {
        void message;
      },
    }),
  });
}

function email(raw: Uint8Array) {
  return {
    from: 'sender@example.invalid',
    to: 'token@reports.example.invalid',
    headers: new Headers({ 'message-id': '<report@example.invalid>' }),
    raw: streamFrom(raw),
    rawSize: raw.byteLength,
  };
}

function environment(
  bucket: ReturnType<typeof memoryArchive>['bucket'],
  send: (message: unknown) => Promise<void>,
) {
  return {
    ARCHIVE: bucket,
    INGEST_QUEUE: { send },
    DEFAULT_TENANT_ID: 'default',
  };
}

function memoryArchive() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    bucket: {
      async put(key: string, value: ReadableStream<Uint8Array>): Promise<void> {
        objects.set(key, await readStream(value));
      },
      get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
        const value = objects.get(key);
        return Promise.resolve(
          value === undefined ? null : { body: streamFrom(value) },
        );
      },
      delete(key: string): Promise<void> {
        objects.delete(key);
        return Promise.resolve();
      },
    },
  };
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
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
