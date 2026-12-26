import { describe, expect, it, vi } from "vitest";

import { createLogger } from "../../src/shared/logging";
import { createIngestHandler } from "../../src/workers/ingest";

describe("ingest email edge", () => {
  it("keeps slow inbound counters in waitUntil after the exact extraction rejection", async () => {
    const archive = memoryArchive();
    const send = vi.fn(async () => undefined);
    const writes: { sql: string; values: unknown[] }[] = [];
    const bucketStart = "2026-08-18T01:02:00.000Z";
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reserve = vi.fn(async () => {
      await pending;
      return { reserved: true, bucketStart };
    });
    const database = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            return {
              all: async () => ({
                results: sql.includes("FROM inbound_channel")
                  ? [
                      {
                        tenant_id: "tenant-shape",
                        channel_id: "c".repeat(32),
                        opt_in_state: "enabled",
                        provider_path: "microsoft-365",
                      },
                    ]
                  : [{ domain: "tenant.invalid" }],
              }),
              first: async () => null,
              run: async () => {
                writes.push({ sql, values });
              },
            };
          },
        };
      },
    } as unknown as D1Database;
    const context = {
      observations: [] as Promise<unknown>[],
      waitUntil(promise: Promise<unknown>) {
        // Assert the Worker forwards a receiver-bound context method.
        this.observations.push(promise);
      },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const raw = new TextEncoder().encode(
        [
          "Content-Type: multipart/mixed; boundary=counter-boundary",
          "",
          "--counter-boundary",
          "Content-Type: application/octet-stream",
          "",
          ...Array.from({ length: 5 }, () => "x".repeat(16_000)),
          "",
        ].join("\r\n"),
      );
      const rejected: string[] = [];
      await handlerFor("unused").email(
        email(raw, `inbound-${"b".repeat(48)}@reports.example.invalid`, (reason) =>
          rejected.push(reason),
        ),
        {
          ...environment(archive.bucket, send),
          DB: database,
          INBOUND_ANALYSIS_ENABLED: "true",
          INBOUND_EXTRACTION_COUNTER: { getByName: () => ({ reserve }) } as never,
        },
        context,
      );
      expect(rejected).toEqual(["inbound extraction rejected: inbound-non-message-part-too-large"]);
      expect(context.observations).toHaveLength(1);
      expect(writes).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(archive.objects.size).toBe(0);
      // Ordinary slow reservation latency must not end the observation at 50ms.
      await new Promise<void>((resolve) => setTimeout(resolve, 470));
      release?.();
      await Promise.all(context.observations);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(writes).toHaveLength(2);
      expect(writes[0]?.sql).toContain("INSERT INTO inbound_extraction_discard_bucket");
      expect(writes[0]?.values.slice(0, 4)).toEqual([
        "tenant-shape",
        bucketStart,
        "inbound-non-message-part-too-large",
        1,
      ]);
      expect(writes[1]?.sql).toContain("INSERT INTO inbound_extraction_rejection_bucket");
      expect(writes[1]?.values).toEqual([
        "tenant-shape",
        bucketStart,
        "inbound-non-message-part-too-large",
      ]);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      release?.();
      await Promise.all(context.observations);
      consoleError.mockRestore();
      consoleLog.mockRestore();
    }
  });
  it("resolves the telemetry subject key from Secrets Store in handler context", async () => {
    const archive = memoryArchive();
    const store = { get: vi.fn(() => Promise.resolve("store-subject-key")) };
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handler = handlerFor("01K2EDGE00000000000000000B");

    try {
      await handler.email(
        email(new TextEncoder().encode("report email")),
        environment(archive.bucket, () => Promise.resolve(), {
          TELEMETRY_SUBJECT_KEY_SECRET: "direct-subject-key",
          TELEMETRY_SUBJECT_KEY_SECRET_STORE: store,
        }),
      );
    } finally {
      consoleLog.mockRestore();
    }

    expect(store.get).toHaveBeenCalledOnce();
  });

  it("keeps non-replayable email ingest available when the telemetry Store read fails", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const store = {
      get: vi.fn(() => Promise.reject(new Error("store unavailable"))),
    };
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handler = handlerFor("01K2EDGE00000000000000000C");

    try {
      await handler.email(
        email(new TextEncoder().encode("report email")),
        environment(
          archive.bucket,
          (message) => {
            queued.push(message);
            return Promise.resolve();
          },
          {
            TELEMETRY_SUBJECT_KEY_SECRET: "direct-value-must-not-win",
            TELEMETRY_SUBJECT_KEY_SECRET_STORE: store,
          },
        ),
      );
    } finally {
      consoleLog.mockRestore();
    }

    expect(store.get).toHaveBeenCalledOnce();
    expect(archive.objects).toHaveLength(1);
    expect(queued).toHaveLength(1);
  });

  it("rejects per-zone mail before archive when the recipient budget is exhausted", async () => {
    const archive = memoryArchive();
    const send = vi.fn(async () => {});
    const rejected: string[] = [];
    await handlerFor("01K2EDGE000000000000000001").email(
      email(new TextEncoder().encode("report"), "reports@other.invalid", (reason) =>
        rejected.push(reason),
      ),
      environment(archive.bucket, send, {
        INGEST_RATE_LIMITER: { limit: async () => ({ success: false }) },
      }),
    );
    expect(rejected).toEqual(["recipient admission budget exceeded"]);
    expect(archive.objects.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["reports", "dmarc"])("archives %s per-zone mail after admission", async (local) => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const raw = new TextEncoder().encode(
      "Content-Transfer-Encoding: base64\r\n\r\n" + "A".repeat(2000),
    );
    const limit = vi.fn(async () => ({ success: true }));
    await handlerFor("01K2EDGE000000000000000001").email(
      email(raw, local + "@other.invalid"),
      environment(
        archive.bucket,
        async (message) => {
          queued.push(message);
        },
        { INGEST_RATE_LIMITER: { limit } },
      ),
    );
    expect(limit).toHaveBeenCalledTimes(2);
    expect([...archive.objects.values()]).toEqual([raw]);
    expect(queued).toMatchObject([
      {
        sha256: await sha256(raw),
        recipientIdentity: {
          kind: "per-zone-domain",
          recipientDomain: "other.invalid",
          reportToken: null,
        },
      },
    ]);
  });

  it.each([
    ["an invalid per-zone address", "reports@bad..invalid"],
    ["an unrelated plus address", "reports+copy@other.invalid"],
    ["an apex address", "person@example.invalid"],
    ["another zone subdomain", "person@notifications.example.invalid"],
  ])("rejects %s before archive or queue side effects", async (_description, recipient) => {
    const raw = new TextEncoder().encode("ordinary email");
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    const logs: string[] = [];
    const handler = handlerFor("01K2EDGE000000000000000000", logs);

    await handler.email(
      email(raw, recipient, (reason) => rejected.push(reason)),
      environment(archive.bucket, (message) => {
        queued.push(message);
        return Promise.resolve();
      }),
    );

    expect(rejected).toEqual(["recipient is outside the reporting domain"]);
    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
    const records = logs.map(parseLog);
    expect(records.map((record) => record.event)).toEqual(["request-received", "request-rejected"]);
    expect(new Set(records.map((record) => record.correlationId)).size).toBe(1);
    expect(records.at(-1)?.mailDisposition).toBe("reject");
  });

  it("silently drops out-of-scope mail when configured", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    const forwarded: string[] = [];
    const logs: string[] = [];
    const handler = handlerFor("01K2EDGE000000000000000004", logs);

    await handler.email(
      email(
        new TextEncoder().encode("ordinary email"),
        "person@example.invalid",
        (reason) => rejected.push(reason),
        (recipient) => {
          forwarded.push(recipient);
          return Promise.resolve();
        },
      ),
      environment(
        archive.bucket,
        (message) => {
          queued.push(message);
          return Promise.resolve();
        },
        { OUT_OF_SCOPE_MAIL_DISPOSITION: "drop" },
      ),
    );

    expect(rejected).toHaveLength(0);
    expect(forwarded).toHaveLength(0);
    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
    expect(logs.map(parseLog).at(-1)?.mailDisposition).toBe("drop");
  });

  it("forwards out-of-scope mail to the configured fallback before returning", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const forwarded: string[] = [];
    const logs: string[] = [];
    const handler = handlerFor("01K2EDGE000000000000000005", logs);

    await handler.email(
      email(
        new TextEncoder().encode("ordinary email"),
        "person@example.invalid",
        () => undefined,
        (recipient) => {
          forwarded.push(recipient);
          return Promise.resolve();
        },
      ),
      environment(
        archive.bucket,
        (message) => {
          queued.push(message);
          return Promise.resolve();
        },
        {
          OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
          OUT_OF_SCOPE_MAIL_FORWARD_TO: "operator@example.invalid",
        },
      ),
    );

    expect(forwarded).toEqual(["operator@example.invalid"]);
    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
    expect(logs.map(parseLog).at(-1)?.mailDisposition).toBe("forward");
  });

  it("prefers the forwarding destination from Secrets Store over the direct binding", async () => {
    const archive = memoryArchive();
    const forwarded: string[] = [];
    const store = { get: vi.fn(() => Promise.resolve("stored@example.invalid")) };
    const handler = handlerFor("01K2EDGE00000000000000000D");

    await handler.email(
      email(
        new TextEncoder().encode("ordinary email"),
        "person@example.invalid",
        () => undefined,
        (recipient) => {
          forwarded.push(recipient);
          return Promise.resolve();
        },
      ),
      environment(archive.bucket, () => Promise.resolve(), {
        OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
        OUT_OF_SCOPE_MAIL_FORWARD_TO: "direct-must-not-win@example.invalid",
        OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE: store,
      }),
    );

    expect(store.get).toHaveBeenCalledOnce();
    expect(forwarded).toEqual(["stored@example.invalid"]);
    expect(archive.objects).toHaveLength(0);
  });

  it.each([
    ["cannot be read", () => Promise.reject(new Error("store unavailable"))],
    ["is blank", () => Promise.resolve("  ")],
  ] as const)(
    "fails closed when the configured forwarding Store binding %s",
    async (_case, get) => {
      const archive = memoryArchive();
      const forwarded: string[] = [];
      const handler = handlerFor("01K2EDGE00000000000000000E");

      await expect(
        handler.email(
          email(
            new TextEncoder().encode("ordinary email"),
            "person@example.invalid",
            () => undefined,
            (recipient) => {
              forwarded.push(recipient);
              return Promise.resolve();
            },
          ),
          environment(archive.bucket, () => Promise.resolve(), {
            OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
            OUT_OF_SCOPE_MAIL_FORWARD_TO: "direct-must-not-win@example.invalid",
            OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE: { get },
          }),
        ),
      ).rejects.toThrow();

      expect(forwarded).toHaveLength(0);
      expect(archive.objects).toHaveLength(0);
    },
  );

  it("preserves the Store read failure as the forwarding configuration error cause", async () => {
    const archive = memoryArchive();
    const handler = handlerFor("01K2EDGE00000000000000000F");
    const storeFailure = new Error("synthetic Store failure");

    await expect(
      handler.email(
        email(new TextEncoder().encode("ordinary email"), "person@example.invalid"),
        environment(archive.bucket, () => Promise.resolve(), {
          OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
          OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE: {
            get: () => Promise.reject(storeFailure),
          },
        }),
      ),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "Secrets Store binding is unreadable" }),
    });
  });

  it("propagates forwarding failure without archive or queue side effects", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor("01K2EDGE000000000000000006");

    await expect(
      handler.email(
        email(
          new TextEncoder().encode("ordinary email"),
          "person@example.invalid",
          () => undefined,
          () => Promise.reject(new Error("fallback unavailable")),
        ),
        environment(
          archive.bucket,
          (message) => {
            queued.push(message);
            return Promise.resolve();
          },
          {
            OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
            OUT_OF_SCOPE_MAIL_FORWARD_TO: "operator@example.invalid",
          },
        ),
      ),
    ).rejects.toThrow("fallback unavailable");

    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("requires a fallback address before forwarding out-of-scope mail", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor("01K2EDGE000000000000000007");

    await expect(
      handler.email(
        email(new TextEncoder().encode("ordinary email"), "person@example.invalid"),
        environment(
          archive.bucket,
          (message) => {
            queued.push(message);
            return Promise.resolve();
          },
          { OUT_OF_SCOPE_MAIL_DISPOSITION: "forward" },
        ),
      ),
    ).rejects.toThrow(
      "OUT_OF_SCOPE_MAIL_FORWARD_TO must be a valid envelope recipient when forwarding out-of-scope mail",
    );

    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("rejects an invalid forwarding recipient without side effects", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor("01K2EDGE000000000000000008");

    await expect(
      handler.email(
        email(new TextEncoder().encode("ordinary email"), "person@example.invalid"),
        environment(
          archive.bucket,
          (message) => {
            queued.push(message);
            return Promise.resolve();
          },
          {
            OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
            OUT_OF_SCOPE_MAIL_FORWARD_TO: "not an address",
          },
        ),
      ),
    ).rejects.toThrow("must be a valid envelope recipient");

    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("logs an unsupported disposition as an operation failure", async () => {
    const archive = memoryArchive();
    const logs: string[] = [];
    const handler = handlerFor("01K2EDGE000000000000000009", logs);

    await expect(
      handler.email(
        email(new TextEncoder().encode("ordinary email"), "person@example.invalid"),
        environment(archive.bucket, () => Promise.resolve(), {
          OUT_OF_SCOPE_MAIL_DISPOSITION: "archive-anyway",
        }),
      ),
    ).rejects.toThrow("must be reject, drop, or forward");

    expect(logs.map(parseLog).at(-1)?.event).toBe("operation-failed");
  });

  it("accepts a recipient on the configured reporting domain", async () => {
    const raw = new TextEncoder().encode("report email");
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    const handler = handlerFor("01K2EDGE000000000000000003");

    await handler.email(
      email(raw, "token@reports.example.invalid", (reason) => rejected.push(reason)),
      environment(archive.bucket, (message) => {
        queued.push(message);
        return Promise.resolve();
      }),
    );

    expect(rejected).toHaveLength(0);
    expect(archive.objects).toHaveLength(1);
    expect(queued).toHaveLength(1);
  });

  it("rejects an over-budget hostile in-namespace message before archive and queue", async () => {
    const raw = new TextEncoder().encode(
      `Content-Type: multipart/mixed; boundary=x\r\n\r\n${"--x\r\n".repeat(2_000)}`,
    );
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    const logs: string[] = [];
    const limiter = { limit: vi.fn(() => Promise.resolve({ success: false })) };
    const handler = handlerFor("01K2EDGE00000000000000000D", logs);

    await handler.email(
      email(raw, "token@reports.example.invalid", (reason) => rejected.push(reason)),
      environment(
        archive.bucket,
        (message) => {
          queued.push(message);
          return Promise.resolve();
        },
        { INGEST_RATE_LIMITER: limiter },
      ),
    );

    expect(rejected).toEqual(["recipient admission budget exceeded"]);
    expect(limiter.limit).toHaveBeenCalledOnce();
    expect(logs.map(parseLog)).toContainEqual(
      expect.objectContaining({ event: "smtp-admission-exhausted", outcome: "rejected" }),
    );
    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
    expect(logs.map(parseLog)).toContainEqual(
      expect.objectContaining({ event: "request-rejected", outcome: "rejected", itemCount: 1 }),
    );
  });

  it("does not archive when the admission binding fails closed", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor("01K2EDGE00000000000000000E");

    await expect(
      handler.email(
        email(new TextEncoder().encode("hostile in-namespace mail")),
        environment(
          archive.bucket,
          (message) => {
            queued.push(message);
            return Promise.resolve();
          },
          {
            INGEST_RATE_LIMITER: {
              limit: () => Promise.reject(new Error("rate limiter unavailable")),
            },
          },
        ),
      ),
    ).rejects.toThrow("rate limiter unavailable");

    expect(archive.objects).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("admits a legitimate 120-message burst across sender domains and rejects only N+1 without losing admitted work", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    const logs: string[] = [];
    const counts = new Map<string, number>();
    let keys = 0;
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handler = createIngestHandler({
      now: () => new Date("2026-08-18T01:02:03.000Z"),
      keyGenerator: () => `raw/unknown/2026-08-18/01K2EDGE${String(++keys).padStart(18, "0")}.eml`,
      fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
      logger: createLogger("ingest", {
        log(message) {
          logs.push(message);
        },
        warn(message) {
          logs.push(message);
        },
        error(message) {
          logs.push(message);
        },
      }),
    });
    const env = environment(
      archive.bucket,
      (message) => {
        queued.push(message);
        return Promise.resolve();
      },
      {
        INGEST_RATE_LIMITER: {
          limit(input: { readonly key: string; readonly delta?: number }) {
            const current = counts.get(input.key) ?? 0;
            if (current >= 120) return Promise.resolve({ success: false });
            counts.set(input.key, current + (input.delta ?? 1));
            return Promise.resolve({ success: true });
          },
        },
      },
    );

    try {
      for (let index = 0; index < 121; index += 1) {
        await handler.email(
          {
            ...email(
              new TextEncoder().encode(`hostile in-namespace mail ${String(index)}`),
              "same-token@reports.example.invalid",
              (reason) => rejected.push(reason),
            ),
            from: `reporter@sender-${String(index % 5)}.example.invalid`,
          },
          env,
        );
      }
    } finally {
      consoleLog.mockRestore();
    }

    expect(archive.objects).toHaveLength(120);
    expect(queued).toHaveLength(120);
    expect(rejected).toEqual(["recipient admission budget exceeded"]);
    expect(logs.map(parseLog).filter((record) => record.event === "archive-written")).toHaveLength(
      120,
    );
    expect(logs.map(parseLog).filter((record) => record.event === "request-rejected")).toHaveLength(
      1,
    );
    expect(logs.join("\n")).not.toContain("same-token@reports.example.invalid");
  });

  it("streams one hostile MIME body into a non-empty archive and matching digest", async () => {
    const raw = new TextEncoder().encode(
      `Content-Transfer-Encoding: base64\r\n\r\n${"A".repeat(2_000)}`,
    );
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const handler = handlerFor("01K2EDGE000000000000000001");

    await handler.email(
      email(raw),
      environment(archive.bucket, (message) => {
        queued.push(message);
        return Promise.resolve();
      }),
    );

    const archived = archive.objects.get("raw/unknown/2026-08-18/01K2EDGE000000000000000001.eml");
    expect(archived).toEqual(raw);
    expect(archived?.byteLength).toBeGreaterThan(0);
    expect(queued).toEqual([
      expect.objectContaining({
        rawSize: raw.byteLength,
        sha256: await sha256(raw),
      }),
    ]);
  });

  it("uses the archive correlation id across receipt and queue-publish spans", async () => {
    const raw = new TextEncoder().encode("report email");
    const archive = memoryArchive();
    const spans: {
      name: string;
      attributes: Record<string, string>;
    }[] = [];
    const handler = handlerFor("01K2EDGE00000000000000000A");

    await handler.email(
      email(raw),
      environment(archive.bucket, () => Promise.resolve()),
      {
        tracing: {
          enterSpan<T>(
            name: string,
            callback: (span: {
              setAttribute(key: string, value: string | number | boolean): void;
              end(): void;
            }) => T,
          ): T {
            const attributes: Record<string, string> = {};
            spans.push({ name, attributes });
            return callback({
              setAttribute(key, value): void {
                attributes[key] = String(value);
              },
              end(): void {
                // Intentionally empty test span.
              },
            });
          },
        },
      },
    );

    expect(spans.map((span) => span.name)).toEqual(["receive email", "publish ingest queue"]);
    expect(new Set(spans.map((span) => span.attributes["ingest.correlation_id"]))).toEqual(
      new Set(["01K2EDGE00000000000000000A"]),
    );
  });

  it("retains the immutable archive when enqueueing its pointer fails", async () => {
    const raw = new TextEncoder().encode("raw report");
    const archive = memoryArchive();
    const handler = handlerFor("01K2EDGE000000000000000002");

    await expect(
      handler.email(
        email(raw),
        environment(archive.bucket, () => Promise.reject(new Error("queue unavailable"))),
      ),
    ).rejects.toThrow("queue unavailable");

    expect(archive.objects.get("raw/unknown/2026-08-18/01K2EDGE000000000000000002.eml")).toEqual(
      raw,
    );
    expect([...archive.objects.keys()]).not.toContain("staging/01K2EDGE000000000000000002.eml");
  });

  it("applies INGEST_RATE_LIMITER before entering handleInboundCopyAtEdge", async () => {
    const archive = memoryArchive();
    const prepare = vi.fn(() => {
      throw new Error("D1 must not be queried before rate limiting");
    });
    const limiter = { limit: vi.fn(() => Promise.resolve({ success: false })) };
    const rejected: string[] = [];
    const raw = new TextEncoder().encode("From: sender@example.invalid\r\n\r\nbody");
    const handler = handlerFor("01K2EDGE000000000000000010");

    await handler.email(
      email(raw, `inbound-${"a".repeat(48)}@reports.example.invalid`, (reason) =>
        rejected.push(reason),
      ),
      {
        ...environment(archive.bucket, () => Promise.resolve(), {
          INGEST_RATE_LIMITER: limiter,
        }),
        DB: { prepare } as unknown as D1Database,
        INBOUND_ANALYSIS_ENABLED: "true",
      },
    );

    expect(limiter.limit).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(rejected).toEqual(["recipient admission budget exceeded"]);
    expect(archive.objects.size).toBe(0);
  });

  it("handles durable inbox authority-deferred cleanly without throwing or rejecting", async () => {
    const archive = memoryArchive();
    const rejected: string[] = [];
    const logs: string[] = [];
    const r2Key = "raw/unknown/2026-08-18/01K2EDGE000000000000000011.eml";
    const handler = createIngestHandler({
      now: () => new Date("2026-08-18T01:02:03.000Z"),
      keyGenerator: () => r2Key,
      fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
      logger: createLogger("ingest", {
        log(message) {
          logs.push(message);
        },
        warn(message) {
          logs.push(message);
        },
        error(message) {
          logs.push(message);
        },
      }),
      durableInbox: () => ({
        reserve: async () => ({ status: "reserved", r2Key }),
        commitArchive: async () => ({ status: "authority-deferred", r2Key }),
        cancelReservation: async () => ({ status: "cancelled", r2Key }),
      }),
    });

    await expect(
      handler.email(
        email(
          new TextEncoder().encode("report email"),
          `${"a".repeat(48)}@reports.example.invalid`,
          (reason) => rejected.push(reason),
        ),
        environment(archive.bucket, () => Promise.resolve()),
      ),
    ).resolves.toBeUndefined();

    expect(rejected).toEqual([]);
    expect(archive.objects.has(r2Key)).toBe(true);
  });

  it("caps one sender domain before it can exhaust another sender's recipient admission budget", async () => {
    const archive = memoryArchive();
    const queued: unknown[] = [];
    const rejected: string[] = [];
    let keys = 0;
    const counts = new Map<string, number>();
    const perKeyLimit = 120;
    const limiter = {
      limit(input: { readonly key: string; readonly delta?: number }) {
        const current = counts.get(input.key) ?? 0;
        if (current >= perKeyLimit) {
          return Promise.resolve({ success: false });
        }
        counts.set(input.key, current + (input.delta ?? 1));
        return Promise.resolve({ success: true });
      },
    };
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handler = createIngestHandler({
      now: () => new Date("2026-08-18T01:02:03.000Z"),
      keyGenerator: () => `raw/unknown/2026-08-18/01K2SBND${String(++keys).padStart(18, "0")}.eml`,
      fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
      logger: createLogger("ingest", {
        log: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      }),
    });
    const env = environment(
      archive.bucket,
      (message) => {
        queued.push(message);
        return Promise.resolve();
      },
      { INGEST_RATE_LIMITER: limiter },
    );

    try {
      let firstSenderAccepted = 0;
      for (let index = 0; index < perKeyLimit + 1; index += 1) {
        let rejectReason: string | undefined;
        await handler.email(
          {
            ...email(
              new TextEncoder().encode(`sender-a mail ${String(index)}`),
              "same-token@reports.example.invalid",
              (reason) => {
                rejectReason = reason;
                rejected.push(reason);
              },
            ),
            from: `burst-${String(index)}@sender-a.example.invalid`,
          },
          env,
        );
        if (rejectReason === undefined) {
          firstSenderAccepted += 1;
        } else {
          break;
        }
      }

      expect(firstSenderAccepted).toBeGreaterThan(0);
      expect(firstSenderAccepted).toBeLessThan(perKeyLimit);
      expect(rejected).toEqual(["recipient admission budget exceeded"]);

      const otherSenderRejected: string[] = [];
      await handler.email(
        {
          ...email(
            new TextEncoder().encode("sender-b legitimate report"),
            "same-token@reports.example.invalid",
            (reason) => otherSenderRejected.push(reason),
          ),
          from: "dmarc@reporter-b.example.invalid",
        },
        env,
      );
      expect(otherSenderRejected).toEqual([]);
      expect(queued).toHaveLength(firstSenderAccepted + 1);

      const otherRecipientRejected: string[] = [];
      await handler.email(
        {
          ...email(
            new TextEncoder().encode("sender-a to other recipient"),
            "other-token@reports.example.invalid",
            (reason) => otherRecipientRejected.push(reason),
          ),
          from: "burst@sender-a.example.invalid",
        },
        env,
      );
      expect(otherRecipientRejected).toEqual([]);
      expect(queued).toHaveLength(firstSenderAccepted + 2);
    } finally {
      consoleLog.mockRestore();
    }
  });
});

function handlerFor(id: string, logs: string[] = []) {
  return createIngestHandler({
    now: () => new Date("2026-08-18T01:02:03.000Z"),
    keyGenerator: () => `raw/unknown/2026-08-18/${id}.eml`,
    fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
    logger: createLogger("ingest", {
      log(message) {
        logs.push(message);
      },
      warn(message) {
        logs.push(message);
      },
      error(message) {
        logs.push(message);
      },
    }),
  });
}

function email(
  raw: Uint8Array,
  to = "token@reports.example.invalid",
  setReject: (reason: string) => void = () => undefined,
  forward: (recipient: string) => Promise<void> = () => Promise.resolve(),
) {
  return {
    from: "sender@example.invalid",
    to,
    headers: new Headers({ "message-id": "<report@example.invalid>" }),
    raw: streamFrom(raw),
    rawSize: raw.byteLength,
    setReject,
    forward,
  };
}

function environment(
  bucket: ReturnType<typeof memoryArchive>["bucket"],
  send: (message: unknown) => Promise<void>,
  options: {
    OUT_OF_SCOPE_MAIL_DISPOSITION?: string;
    OUT_OF_SCOPE_MAIL_FORWARD_TO?: string;
    OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE?: { get(): Promise<string> };
    TELEMETRY_SUBJECT_KEY_SECRET?: string;
    TELEMETRY_SUBJECT_KEY_SECRET_STORE?: { get(): Promise<string> };
    INGEST_RATE_LIMITER?: {
      limit(input: {
        readonly key: string;
        readonly delta?: number;
      }): Promise<{ success: boolean }>;
    };
  } = {},
) {
  return {
    ARCHIVE: bucket,
    INGEST_QUEUE: { send },
    REPORTING_DOMAIN: "reports.example.invalid",
    DEFAULT_TENANT_ID: "default",
    INGEST_RECIPIENT_WINDOW_LIMIT: "120",
    INGEST_RATE_LIMITER: {
      limit: () => Promise.resolve({ success: true }),
    },
    ...options,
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
        return Promise.resolve(value === undefined ? null : { body: streamFrom(value) });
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

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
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
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseLog(message: string): {
  event: string;
  correlationId: string;
  mailDisposition?: string;
  outcome?: string;
  itemCount?: number;
} {
  const value = JSON.parse(message) as Record<string, unknown>;
  if (typeof value.event !== "string" || typeof value.correlationId !== "string") {
    throw new Error("log record did not match the structured logging shape");
  }
  return {
    event: value.event,
    correlationId: value.correlationId,
    ...(typeof value.mailDisposition === "string"
      ? { mailDisposition: value.mailDisposition }
      : {}),
    ...(typeof value.outcome === "string" ? { outcome: value.outcome } : {}),
    ...(typeof value.itemCount === "number" ? { itemCount: value.itemCount } : {}),
  };
}
