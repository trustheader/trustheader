import { describe, expect, it } from "vitest";

import {
  archiveRaw,
  createArchiveKeyGenerator,
  createArchiveMetadata,
  decodeArchiveMetadata,
} from "../../src/storage/archive";

describe("archive keys", () => {
  it("uses the frozen permanent-archive layout with monotonic identifiers", () => {
    const nextKey = createArchiveKeyGenerator();

    const first = nextKey({
      reportType: "dmarc-aggregate",
      receivedAt: "2026-08-17T12:34:56.000Z",
      extension: "gz",
    });
    const second = nextKey({
      reportType: "dmarc-aggregate",
      receivedAt: "2026-08-17T12:34:56.000Z",
      extension: "gz",
    });

    expect(first).toMatch(/^raw\/dmarc-aggregate\/2026-08-17\/[0-9A-HJKMNP-TV-Z]{26}\.gz$/);
    expect(second > first).toBe(true);
  });
});

describe("archive metadata", () => {
  it("writes trusted SMTP origin with the archived message metadata", () => {
    expect(
      createArchiveMetadata({
        envelopeFrom: "sender@example.invalid",
        envelopeTo: "recipient@example.invalid",
        messageId: "<message@example.invalid>",
        receivedAt: "2026-08-17T12:34:56.000Z",
        rawSize: 42,
        sha256: "a".repeat(64),
      }),
    ).toEqual({
      "envelope-from": "sender@example.invalid",
      "envelope-to": "recipient@example.invalid",
      "ingest-origin": "smtp",
      "message-id": "<message@example.invalid>",
      "received-at": "2026-08-17T12:34:56.000Z",
      "raw-size": "42",
      sha256: "a".repeat(64),
    });
  });

  it("preserves operator origin and defaults legacy or invalid origin to SMTP", () => {
    const metadata = createArchiveMetadata({
      envelopeFrom: "operator-upload@invalid",
      envelopeTo: "recipient@example.invalid",
      messageId: null,
      receivedAt: "2026-08-17T12:34:56.000Z",
      rawSize: 42,
      sha256: "a".repeat(64),
      ingestOrigin: "operator-upload",
    });

    expect(decodeArchiveMetadata(metadata)?.ingestOrigin).toBe("operator-upload");
    const httpTlsrptMetadata = createArchiveMetadata({
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-17T12:34:56.000Z",
      rawSize: 42,
      sha256: "a".repeat(64),
      ingestOrigin: "http-tlsrpt",
    });
    expect(decodeArchiveMetadata(httpTlsrptMetadata)?.ingestOrigin).toBe("http-tlsrpt");
    expect(decodeArchiveMetadata({ ...metadata, "ingest-origin": "forged" })?.ingestOrigin).toBe(
      "smtp",
    );
    const { ["ingest-origin"]: ignored, ...legacy } = metadata;
    void ignored;
    expect(decodeArchiveMetadata(legacy)?.ingestOrigin).toBe("smtp");
  });
});

describe("raw archival", () => {
  it("declares the staging upload length without buffering the raw message", async () => {
    const { bucket: memoryBucket } = createMemoryBucket();
    const fixedReadables = new WeakSet<ReadableStream<Uint8Array>>();
    const declaredLengths: number[] = [];
    const bucket = {
      ...memoryBucket,
      async put(
        key: string,
        value: ReadableStream<Uint8Array>,
        options?: {
          customMetadata?: Record<string, string>;
          onlyIf?: { etagDoesNotMatch: string };
        },
      ): Promise<void> {
        if (key.startsWith("staging/") && !fixedReadables.has(value)) {
          throw new Error("staging upload did not use a fixed-length stream");
        }
        await memoryBucket.put(key, value, options);
      },
    };

    await archiveRaw({
      bucket,
      raw: streamFrom(new TextEncoder().encode("abc")),
      reportType: "unknown",
      receivedAt: "2026-08-17T12:34:56.000Z",
      extension: "eml",
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "recipient@example.invalid",
      messageId: null,
      rawSize: 3,
      keyGenerator: () => "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
      fixedLengthStreamFactory: (length) => {
        declaredLengths.push(length);
        const stream = new TransformStream<Uint8Array, Uint8Array>();
        fixedReadables.add(stream.readable);
        return stream;
      },
    });

    expect(declaredLengths).toEqual([3]);
  });

  it("streams the input into an immutable archive object before returning its pointer", async () => {
    const objects = new Map<string, Uint8Array>();
    const puts: {
      key: string;
      customMetadata?: Record<string, string>;
      onlyIf?: { etagDoesNotMatch: string };
    }[] = [];
    const bucket = {
      async put(
        key: string,
        value: ReadableStream<Uint8Array>,
        options?: {
          customMetadata?: Record<string, string>;
          onlyIf?: { etagDoesNotMatch: string };
        },
      ): Promise<void> {
        puts.push({
          key,
          ...(options?.customMetadata === undefined
            ? {}
            : { customMetadata: options.customMetadata }),
          ...(options?.onlyIf === undefined ? {} : { onlyIf: options.onlyIf }),
        });
        objects.set(key, await readStream(value));
      },
      get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
        const value = objects.get(key);
        return Promise.resolve(value === undefined ? null : { body: streamFrom(value) });
      },
      delete(key: string): Promise<void> {
        objects.delete(key);
        return Promise.resolve();
      },
    };

    const archived = await archiveRaw({
      bucket,
      raw: streamFrom(new TextEncoder().encode("abc")),
      reportType: "unknown",
      receivedAt: "2026-08-17T12:34:56.000Z",
      extension: "eml",
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "recipient@example.invalid",
      messageId: null,
      rawSize: 3,
      keyGenerator: () => "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
      fixedLengthStreamFactory: createTestFixedLengthStream,
    });

    expect(archived).toEqual({
      r2Key: "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
      sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    });
    expect(puts).toEqual([
      { key: "staging/01K2ABCDEF0123456789ABCDEF.eml" },
      {
        key: "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
        customMetadata: {
          "envelope-from": "sender@example.invalid",
          "envelope-to": "recipient@example.invalid",
          "ingest-origin": "smtp",
          "message-id": "",
          "received-at": "2026-08-17T12:34:56.000Z",
          "raw-size": "3",
          sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        },
        onlyIf: { etagDoesNotMatch: "*" },
      },
    ]);
    expect(objects.has(archived.r2Key)).toBe(true);
  });

  it.each([55, 56, 63, 64, 65])(
    "matches Web Crypto SHA-256 across chunks at the %i-byte padding boundary",
    async (length) => {
      const raw = Uint8Array.from({ length }, (_, index) => (index * 37) % 256);
      const { bucket } = createMemoryBucket();
      const r2Key = `raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF-${String(length)}.eml`;

      const archived = await archiveRaw({
        bucket,
        raw: streamFromChunks(chunk(raw, [1, 11, 3, 17, 5])),
        reportType: "unknown",
        receivedAt: "2026-08-17T12:34:56.000Z",
        extension: "eml",
        envelopeFrom: "sender@example.invalid",
        envelopeTo: "recipient@example.invalid",
        messageId: null,
        rawSize: raw.byteLength,
        keyGenerator: () => r2Key,
        fixedLengthStreamFactory: createTestFixedLengthStream,
      });

      const expected = await crypto.subtle.digest("SHA-256", raw);
      expect(archived.sha256).toBe(hex(new Uint8Array(expected)));
    },
  );

  it("rejects a raw-size mismatch without creating a final raw object", async () => {
    const { bucket, objects } = createMemoryBucket();
    const r2Key = "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml";

    await expect(
      archiveRaw({
        bucket,
        raw: streamFromChunks([new TextEncoder().encode("abc")]),
        reportType: "unknown",
        receivedAt: "2026-08-17T12:34:56.000Z",
        extension: "eml",
        envelopeFrom: "sender@example.invalid",
        envelopeTo: "recipient@example.invalid",
        messageId: null,
        rawSize: 4,
        keyGenerator: () => r2Key,
        fixedLengthStreamFactory: createTestFixedLengthStream,
      }),
    ).rejects.toThrow("raw stream size did not match message metadata");

    expect(objects.has(r2Key)).toBe(false);
    expect(objects).toHaveLength(0);
  });
});

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return streamFromChunks([value]);
}

function createTestFixedLengthStream(): {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
} {
  return new TransformStream<Uint8Array, Uint8Array>();
}

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function chunk(value: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let sizeIndex = 0;
  while (offset < value.byteLength) {
    const size = sizes[sizeIndex % sizes.length] ?? 1;
    chunks.push(value.slice(offset, offset + size));
    offset += size;
    sizeIndex += 1;
  }
  return chunks;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function createMemoryBucket(): {
  bucket: {
    put(
      key: string,
      value: ReadableStream<Uint8Array>,
      options?: {
        customMetadata?: Record<string, string>;
        onlyIf?: { etagDoesNotMatch: string };
      },
    ): Promise<void>;
    get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null>;
    delete(key: string): Promise<void>;
  };
  objects: Map<string, Uint8Array>;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    bucket: {
      async put(key, value): Promise<void> {
        objects.set(key, await readStream(value));
      },
      get(key): Promise<{ body: ReadableStream<Uint8Array> } | null> {
        const value = objects.get(key);
        return Promise.resolve(value === undefined ? null : { body: streamFrom(value) });
      },
      delete(key): Promise<void> {
        objects.delete(key);
        return Promise.resolve();
      },
    },
    objects,
  };
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    chunks.push(next.value);
    length += next.value.byteLength;
  }

  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
