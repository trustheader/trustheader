import { describe, expect, it, vi } from "vitest";

import {
  createTlsrptHttpHandler,
  TLSRPT_HTTPS_PATH,
  type TlsrptHttpEnvironment,
} from "../../src/ingest/tlsrpt-http";
import type { ArchiveBucket } from "../../src/storage/archive";
import { createProcessorHandler } from "../../src/workers/processor";

describe("public TLS report HTTPS ingestion", () => {
  it.each([
    ["application/tlsrpt+json", "json"],
    ["application/tlsrpt+gzip", "gz"],
  ] as const)(
    "accepts an unauthenticated %s POST and archives before enqueueing",
    async (contentType, extension) => {
      const raw = new TextEncoder().encode('{"report-id":"synthetic"}');
      const harness = createHarness();
      const response = await harness.handler(reportRequest(raw, contentType), harness.environment);

      const r2Key = `raw/tlsrpt/2026-08-18/01K2TLSRPT0000000000000000.${extension}`;
      expect(response.status).toBe(201);
      expect(harness.events).toEqual([
        `archive:staging/01K2TLSRPT0000000000000000.${extension}`,
        `archive:${r2Key}`,
        "queue",
      ]);
      expect(harness.objects.get(r2Key)).toEqual(raw);
      expect(harness.metadata.get(r2Key)?.["ingest-origin"]).toBe("http-tlsrpt");
      expect(harness.queued).toEqual([
        {
          tenantId: "default",
          r2Key,
          reportTypeHint: "tlsrpt",
          envelopeFrom: "",
          envelopeTo: "",
          messageId: null,
          receivedAt: "2026-08-18T05:06:07.000Z",
          rawSize: raw.byteLength,
          sha256: await sha256(raw),
          ingestOrigin: "http-tlsrpt",
        },
      ]);
    },
  );

  it("requires injectable rate-limit admission before accepting a write", async () => {
    const harness = createHarness({ admitted: false });
    const response = await harness.handler(
      reportRequest(new Uint8Array([0x7b, 0x7d]), "application/tlsrpt+json"),
      harness.environment,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(harness.admit).toHaveBeenCalledWith({
      tenantId: "default",
      clientAddress: null,
    });
    expect(harness.events).toEqual([]);
  });

  it.each([
    [null, 411],
    ["0", 400],
    ["65", 413],
    ["not-a-number", 400],
  ])("rejects invalid content length %s with %i", async (length, status) => {
    const harness = createHarness({ maximumRawBytes: 64 });
    const request = reportRequest(new Uint8Array([0x7b, 0x7d]), "application/tlsrpt+json", length);

    const response = await harness.handler(request, harness.environment);

    expect(response.status).toBe(status);
    expect(harness.events).toEqual([]);
  });

  it("rejects a streamed payload that overruns a dishonest declared size", async () => {
    const harness = createHarness({ maximumRawBytes: 8 });
    const response = await harness.handler(
      reportRequest(new Uint8Array(16).fill(0x61), "application/tlsrpt+json", "8"),
      harness.environment,
    );

    expect(response.status).toBe(413);
    expect(harness.queued).toEqual([]);
    expect([...harness.objects.keys()].some((key) => key.startsWith("raw/"))).toBe(false);
  });

  it("rejects unsupported media types and methods without archiving", async () => {
    const harness = createHarness();
    const wrongType = await harness.handler(
      reportRequest(new Uint8Array([0x7b, 0x7d]), "application/json"),
      harness.environment,
    );
    const wrongMethod = await harness.handler(
      new Request(`https://reports.example.invalid${TLSRPT_HTTPS_PATH}`),
      harness.environment,
    );

    expect(wrongType.status).toBe(415);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    expect(harness.events).toEqual([]);
  });

  it("refuses dashboard routes on the public handler without consulting admission", async () => {
    const harness = createHarness();
    const response = await harness.handler(
      new Request("https://reports.example.invalid/api/v1/reports"),
      harness.environment,
    );

    expect(response.status).toBe(404);
    expect(harness.admit).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
  });

  it("ingests a POST /v1/tls payload through processor.queue without pre-resolution or DLQ failure", async () => {
    const tlsReport = JSON.stringify({
      "organization-name": "Synthetic Reporter",
      "date-range": {
        "start-datetime": "2026-08-18T00:00:00Z",
        "end-datetime": "2026-08-18T23:59:59Z",
      },
      "contact-info": "tlsrpt@reporter.example.invalid",
      "report-id": "http-tlsrpt-e2e-1",
      policies: [
        {
          policy: {
            "policy-type": "sts",
            "policy-string": ["version: STSv1", "mode: enforce"],
            "policy-domain": "example.invalid",
          },
          summary: {
            "total-successful-session-count": 5,
            "total-failure-session-count": 0,
          },
        },
      ],
    });
    const raw = new TextEncoder().encode(tlsReport);
    const harness = createHarness({ maximumRawBytes: 8192 });
    const response = await harness.handler(
      reportRequest(raw, "application/tlsrpt+json"),
      harness.environment,
    );
    expect(response.status).toBe(201);
    expect(harness.queued).toHaveLength(1);

    const queries: { sql: string; params: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        params: [] as unknown[],
        bind(...params: unknown[]) {
          this.params = params;
          return this;
        },
        async run() {
          queries.push({ sql, params: this.params });
          return { meta: { changes: 1 } };
        },
        async first() {
          queries.push({ sql, params: this.params });
          if (sql.includes("FROM monitored_domain")) {
            return { tenant_id: "default", is_active: 1 };
          }
          return null;
        },
        async all() {
          queries.push({ sql, params: this.params });
          return { results: [] };
        },
      };
      return statement;
    });
    const db = {
      prepare,
      batch: vi.fn(async (statements: readonly { run(): Promise<unknown> }[]) => {
        for (const statement of statements) {
          await statement.run();
        }
        return [];
      }),
    } as unknown as D1Database;

    const scheduleNextRun = vi.fn(async () => undefined);
    const getByName = vi.fn(() => ({ scheduleNextRun }));
    const dlqMessages: unknown[] = [];
    const acked: number[] = [];
    const retried: number[] = [];
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await createProcessorHandler().queue(
        {
          queue: "dmarc-ingest",
          messages: [
            {
              body: harness.queued[0],
              attempts: 1,
              ack: () => acked.push(1),
              retry: () => retried.push(1),
            },
          ],
        } as unknown as MessageBatch,
        {
          DB: db,
          TENANT_COORDINATOR: { getByName },
          ARCHIVE: harness.environment.ARCHIVE as unknown as R2Bucket,
          ANALYTICS: { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset,
          CACHE: {
            get: vi.fn(async () => null),
            put: vi.fn(async () => undefined),
          } as unknown as KVNamespace,
          REFERENCE_DATA: {} as unknown as R2Bucket,
          INGEST_DLQ: {
            send: vi.fn(async (msg: unknown) => {
              dlqMessages.push(msg);
            }),
          } as unknown as Queue,
          DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/primary",
          DNS_RESOLVER_SECONDARY: "https://resolver.example.invalid/secondary",
          REPORTING_DOMAIN: "reports.example.invalid",
          MAX_RAW_REPORT_BYTES: "26214400",
          MAX_DECOMPRESSED_BYTES: "10485760",
          TELEMETRY_SERVICE_NAME: "dmarc-processor-test",
        } as unknown as Cloudflare.ProcessorEnv,
      );
    } finally {
      consoleLog.mockRestore();
    }

    expect(getByName).toHaveBeenCalledExactlyOnceWith("default");
    expect(scheduleNextRun).toHaveBeenCalledExactlyOnceWith(
      "alert-evaluation",
      expect.any(Number),
      "ingest",
    );
    expect(acked).toEqual([1]);
    expect(retried).toEqual([]);
    expect(dlqMessages).toEqual([]);
    expect(
      queries.some(
        ({ sql, params }) =>
          sql.includes("INSERT INTO ingest_receipt_event") && params.includes("http-tlsrpt"),
      ),
    ).toBe(true);
    expect(queries.some(({ sql }) => sql.includes("INSERT INTO tlsrpt_policy"))).toBe(true);
    expect(queries.some(({ sql }) => sql.includes("pre_resolution_ingest_archive"))).toBe(false);
  });
});

function createHarness(options: { admitted?: boolean; maximumRawBytes?: number } = {}) {
  const events: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const metadata = new Map<string, Record<string, string> | undefined>();
  const queued: unknown[] = [];
  const admit = vi.fn(() => Promise.resolve(options.admitted ?? true));
  const bucket: ArchiveBucket = {
    async put(key, value, putOptions): Promise<void> {
      events.push(`archive:${key}`);
      objects.set(key, await readStream(value));
      metadata.set(key, putOptions?.customMetadata);
    },
    get(key) {
      const value = objects.get(key);
      const customMetadata = metadata.get(key);
      return Promise.resolve(
        value === undefined
          ? null
          : {
              body: streamFrom(value),
              ...(customMetadata === undefined ? {} : { customMetadata }),
            },
      );
    },
    delete(key) {
      objects.delete(key);
      metadata.delete(key);
      return Promise.resolve();
    },
  };
  const environment: TlsrptHttpEnvironment = {
    ARCHIVE: bucket,
    INGEST_QUEUE: {
      send(message) {
        events.push("queue");
        queued.push(message);
        return Promise.resolve();
      },
    },
    DEFAULT_TENANT_ID: "default",
  };
  const handler = createTlsrptHttpHandler({
    maximumRawBytes: options.maximumRawBytes ?? 64,
    admit,
    now: () => new Date("2026-08-18T05:06:07.000Z"),
    keyGenerator: ({ extension }) =>
      `raw/tlsrpt/2026-08-18/01K2TLSRPT0000000000000000.${extension}`,
    fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
  });

  return { handler, environment, events, objects, metadata, queued, admit };
}

function reportRequest(
  body: Uint8Array,
  contentType: string,
  contentLength?: string | null,
): Request {
  const headers = new Headers({ "content-type": contentType });
  if (contentLength !== null) {
    headers.set("content-length", contentLength ?? String(body.byteLength));
  }
  return new Request(`https://reports.example.invalid${TLSRPT_HTTPS_PATH}`, {
    method: "POST",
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

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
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
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
