import { expect, it, vi } from "vitest";

import { createLogger } from "../../src/shared/logging";
import { createIngestHandler } from "../../src/workers/ingest";

it("archives the hostile email stream before enqueueing its pointer-only message", async () => {
  const events: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const bucket = {
    async put(key: string, value: ReadableStream<Uint8Array>): Promise<void> {
      events.push(`archive:${key}`);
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
  const queued: unknown[] = [];
  const logs: string[] = [];
  const handler = createIngestHandler({
    now: () => new Date("2026-08-17T12:34:56.000Z"),
    keyGenerator: () => "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
    fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
    logger: createLogger("ingest", {
      log(message): void {
        logs.push(message);
      },
      warn(message): void {
        logs.push(message);
      },
      error(message): void {
        logs.push(message);
      },
    }),
  });

  await handler.email(
    {
      from: "sender@example.invalid",
      to: "recipient@reports.example.invalid",
      headers: new Headers({ "message-id": "<message@example.invalid>" }),
      raw: streamFrom(new TextEncoder().encode("abc")),
      rawSize: 3,
    },
    {
      ARCHIVE: bucket,
      INGEST_QUEUE: {
        send(message: unknown): Promise<void> {
          events.push("queue");
          queued.push(message);
          return Promise.resolve();
        },
      },
      REPORTING_DOMAIN: "reports.example.invalid",
      DEFAULT_TENANT_ID: "default",
      INGEST_RECIPIENT_WINDOW_LIMIT: "120",
      INGEST_RATE_LIMITER: {
        limit(): Promise<{ success: boolean }> {
          return Promise.resolve({ success: true });
        },
      },
    },
  );

  expect(events).toEqual([
    "archive:staging/01K2ABCDEF0123456789ABCDEF.eml",
    "archive:raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
    "queue",
  ]);
  expect(queued).toEqual([
    {
      tenantId: "default",
      r2Key: "raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml",
      reportTypeHint: "unknown",
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "recipient@reports.example.invalid",
      messageId: "<message@example.invalid>",
      receivedAt: "2026-08-17T12:34:56.000Z",
      rawSize: 3,
      ingestOrigin: "smtp",
      sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
  ]);
  const records = logs.map(parseLog);
  expect(records.map((record) => record.event)).toEqual([
    "request-received",
    "archive-written",
    "queue-enqueued",
  ]);
  expect(new Set(records.map((record) => record.correlationId))).toHaveLength(1);
});

it("reserves before archive and hands the immutable reference to the durable inbox", async () => {
  const events: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const archiveKey = "raw/unknown/2026-08-17/01K2DURABLE000000000000000.eml";
  const bucket = {
    async put(key: string, value: ReadableStream<Uint8Array>): Promise<void> {
      events.push(`archive:${key}`);
      objects.set(key, await readStream(value));
    },
    get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
      const value = objects.get(key);
      return Promise.resolve(value === undefined ? null : { body: streamFrom(value) });
    },
    delete: vi.fn(() => Promise.resolve()),
  };
  const reserve = vi.fn(() => {
    events.push("reserve");
    return Promise.resolve({ status: "reserved" as const, r2Key: archiveKey });
  });
  const commitArchive = vi.fn((r2Key: string) => {
    events.push("commit");
    return Promise.resolve({ status: "authorised" as const, r2Key });
  });
  const queue = vi.fn();
  const logs: string[] = [];
  const handler = createIngestHandler({
    now: () => new Date("2026-08-17T12:34:56.000Z"),
    keyGenerator: () => archiveKey,
    fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
    durableInbox: () => ({ reserve, commitArchive, cancelReservation: vi.fn() }),
    logger: createLogger("ingest", {
      log: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => logs.push(message),
    }),
  });
  const token = "000102030405060708090a0b0c0d0e0f1011121314151617";

  await handler.email(
    {
      from: "sender@example.invalid",
      to: `${token}@reports.example.invalid`,
      headers: new Headers(),
      raw: streamFrom(new TextEncoder().encode("abc")),
      rawSize: 3,
      setReject: vi.fn(),
    },
    ingestEnvironment(bucket, queue),
  );

  expect(events).toEqual([
    "reserve",
    "archive:staging/01K2DURABLE000000000000000.eml",
    `archive:${archiveKey}`,
    "commit",
  ]);
  expect(queue).not.toHaveBeenCalled();
  expect(logs.map(parseLog).map((record) => record.event)).toEqual([
    "request-received",
    "archive-written",
  ]);
  expect(reserve).toHaveBeenCalledWith({
    r2Key: archiveKey,
    rawBytes: 3,
    lookup: {
      kind: "central-token",
      reportToken: token,
      recipientDomain: "reports.example.invalid",
    },
  });
});

it("rejects a full durable inbox before consuming or archiving a hostile body", async () => {
  let bodyConsumed = false;
  const hostileBody = streamFrom(
    new TextEncoder().encode('<!DOCTYPE x [<!ENTITY y "z">]><x>&y;</x>'),
  );
  const put = vi.fn();
  const setReject = vi.fn();
  const handler = createIngestHandler({
    keyGenerator: () => "raw/unknown/2026-08-17/01K2SHED000000000000000000.eml",
    durableInbox: () => ({
      reserve: () =>
        Promise.resolve({
          status: "shed" as const,
          reason: "byte-capacity" as const,
          metric: "durable_inbox_shed_total",
          alertInput: { condition: "durable-inbox-capacity-shed", reason: "byte-capacity" },
        }),
      commitArchive: vi.fn(),
      cancelReservation: vi.fn(),
    }),
  });
  const token = "000102030405060708090a0b0c0d0e0f1011121314151617";

  const message = {
    from: "sender@example.invalid",
    to: `${token}@reports.example.invalid`,
    headers: new Headers(),
    rawSize: 48,
    setReject,
    get raw() {
      bodyConsumed = true;
      return hostileBody;
    },
  };

  await handler.email(message, ingestEnvironment({ put, get: vi.fn(), delete: vi.fn() }, vi.fn()));

  expect(setReject).toHaveBeenCalledWith("report inbox capacity exceeded");
  expect(put).not.toHaveBeenCalled();
  expect(bodyConsumed).toBe(false);
});

function ingestEnvironment(bucket: unknown, send: (message: unknown) => Promise<unknown>) {
  return {
    ARCHIVE: bucket,
    INGEST_QUEUE: { send },
    REPORTING_DOMAIN: "reports.example.invalid",
    DEFAULT_TENANT_ID: "default",
    INGEST_RECIPIENT_WINDOW_LIMIT: "120",
    INGEST_RATE_LIMITER: { limit: () => Promise.resolve({ success: true }) },
  } as never;
}

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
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

function parseLog(message: string): {
  event: string;
  correlationId: string;
} {
  const value = JSON.parse(message) as unknown;
  if (
    !isRecord(value) ||
    typeof value.event !== "string" ||
    typeof value.correlationId !== "string"
  ) {
    throw new Error("log record did not match the structured logging shape");
  }
  return { event: value.event, correlationId: value.correlationId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
