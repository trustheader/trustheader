import { describe, expect, it, vi } from "vitest";

import {
  createDirectOtlpExporter,
  type OtlpOperationEvent,
  observeDirectOtlp,
} from "../../src/observability";

const ENDPOINT = "https://telemetry.example.invalid/otlp";
const AUTHORIZATION = "Bearer test-only-authorization";
const DEPLOYMENT_RUN_ID = "123456789.2";
const STARTED_AT = new Date("2026-08-24T21:30:00.000Z");
const ENDED_AT = new Date("2026-08-24T21:30:00.125Z");

function event(overrides: Partial<OtlpOperationEvent> = {}): OtlpOperationEvent {
  return {
    worker: "app",
    operation: "fetch",
    outcome: "success",
    correlationId: "01K2ABCDEF0123456789ABCDEF",
    startedAt: STARTED_AT,
    endedAt: ENDED_AT,
    httpMethod: "GET",
    httpStatus: 200,
    ...overrides,
  };
}

function waitUntilCollector() {
  const pending: Promise<unknown>[] = [];
  return {
    context: {
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
      },
    },
    settle: () => Promise.all(pending),
  };
}

function fetchCall(call: readonly unknown[]): [string, RequestInit] {
  const [url, init] = call;
  if (typeof url !== "string" || init === null || typeof init !== "object") {
    throw new Error("expected an OTLP fetch call");
  }
  return [url, init as RequestInit];
}

describe("direct OTLP export", () => {
  it.each([
    [
      "endpoint is absent",
      {
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
    ],
    [
      "authorization is absent",
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
    ],
    [
      "deployment run identity is absent",
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
      },
    ],
    [
      "deployment run identity is malformed",
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: "not-a-run",
      },
    ],
  ] as const)("is opt-in and performs no export when the %s", async (_case, environment) => {
    const fetcher = vi.fn();
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(environment, { fetcher });

    expect(exporter.enabled).toBe(false);
    exporter.schedule(context, [event()]);
    await settle();

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("resolves authorization from Secrets Store inside waitUntil and prefers it to a direct secret", async () => {
    const storedAuthorization = "Bearer stored-test-only-authorization";
    const store = { get: vi.fn(async () => storedAuthorization) };
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_EXPORT_AUTHORIZATION_STORE: store,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      { fetcher, sample: () => false },
    );

    expect(exporter.enabled).toBe(true);
    exporter.schedule(context, [event()]);
    expect(fetcher).not.toHaveBeenCalled();
    await settle();

    expect(store.get).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
    const [, init] = fetchCall(fetcher.mock.calls[0] ?? []);
    expect(init.headers).toEqual({
      authorization: storedAuthorization,
      "content-type": "application/json",
    });
  });

  it("enables export with a Store binding and no direct secret", async () => {
    const store = { get: vi.fn(async () => AUTHORIZATION) };
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION_STORE: store,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      { fetcher, sample: () => false },
    );

    expect(exporter.enabled).toBe(true);
    exporter.schedule(context, [event()]);
    await settle();

    expect(store.get).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("contains a Store read failure inside waitUntil and never falls back to the direct secret", async () => {
    const store = {
      get: vi.fn(async () => Promise.reject(new Error("Store unavailable"))),
    };
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_EXPORT_AUTHORIZATION_STORE: store,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      { fetcher, sample: () => true },
    );

    expect(() => exporter.schedule(context, [event()])).not.toThrow();
    await expect(settle()).resolves.toEqual([undefined]);
    expect(store.get).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("treats a blank Store value as authoritative and never falls back to the direct secret", async () => {
    const store = { get: vi.fn(async () => "  ") };
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_EXPORT_AUTHORIZATION_STORE: store,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      { fetcher, sample: () => true },
    );

    exporter.schedule(context, [event()]);
    await expect(settle()).resolves.toEqual([undefined]);
    expect(store.get).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("exports one bounded OTLP/HTTP JSON batch for logs, traces, and metrics", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => true,
        randomBytes: (length) => new Uint8Array(length).fill(7),
      },
    );

    exporter.schedule(context, [event()]);
    await settle();

    expect(fetcher).toHaveBeenCalledTimes(3);
    const calls = fetcher.mock.calls.map(fetchCall);
    expect(calls.map(([url]) => url)).toEqual([
      "https://telemetry.example.invalid/otlp/v1/logs",
      "https://telemetry.example.invalid/otlp/v1/traces",
      "https://telemetry.example.invalid/otlp/v1/metrics",
    ]);
    for (const [, init] of calls) {
      expect(init.headers).toEqual({
        authorization: AUTHORIZATION,
        "content-type": "application/json",
      });
      expect(init.method).toBe("POST");
    }

    const logs = JSON.parse(String(calls[0]?.[1].body));
    const traces = JSON.parse(String(calls[1]?.[1].body));
    const metrics = JSON.parse(String(calls[2]?.[1].body));
    for (const attributes of [
      logs.resourceLogs[0].resource.attributes,
      traces.resourceSpans[0].resource.attributes,
      metrics.resourceMetrics[0].resource.attributes,
    ]) {
      expect(attributes).toEqual(
        expect.arrayContaining([
          {
            key: "service.name",
            value: { stringValue: "dmarc-reporties-app" },
          },
          {
            key: "telemetry.export.mode",
            value: { stringValue: "direct" },
          },
          {
            key: "dmarc.deployment.run_id",
            value: { stringValue: DEPLOYMENT_RUN_ID },
          },
        ]),
      );
    }
    expect(logs.resourceLogs[0].scopeLogs[0].logRecords[0]).toMatchObject({
      severityText: "INFO",
      body: { stringValue: "worker operation completed" },
    });
    expect(traces.resourceSpans[0].scopeSpans[0].spans[0]).toMatchObject({
      name: "fetch",
      kind: "SPAN_KIND_SERVER",
      status: { code: "STATUS_CODE_OK" },
    });
    expect(traces.resourceSpans[0].scopeSpans[0].spans[0].traceId).toBe(
      "07070707070707070707070707070707",
    );
    expect(traces.resourceSpans[0].scopeSpans[0].spans[0].spanId).toBe("0707070707070707");
    expect(metrics.resourceMetrics[0].scopeMetrics[0].metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "dmarc.worker.operations",
          sum: expect.objectContaining({
            aggregationTemporality: 2,
            isMonotonic: true,
          }),
        }),
        expect.objectContaining({ name: "dmarc.worker.operation.duration" }),
      ]),
    );
  });

  it.each([
    ["mcp", "dmarc-reporties-mcp"],
    ["smtp_probe", "dmarc-reporties-smtp-probe"],
  ] as const)("uses the deployed %s Worker script name", async (worker, expectedServiceName) => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => false,
      },
    );

    exporter.schedule(context, [event({ worker })]);
    await settle();

    const [, init] = fetchCall(fetcher.mock.calls[0] ?? []);
    const metrics = JSON.parse(String(init.body));
    expect(metrics.resourceMetrics[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: expectedServiceName },
    });
  });

  it("keeps metrics while sampling logs and traces, and caps every request-local batch", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => false,
      },
    );

    exporter.schedule(
      context,
      Array.from({ length: 40 }, (_, index) =>
        event({
          correlationId: `01K2ABCDEF0123456789ABC${String(index).padStart(2, "0")}`,
        }),
      ),
    );
    await settle();

    expect(fetcher).toHaveBeenCalledTimes(1);
    const [, init] = fetchCall(fetcher.mock.calls[0] ?? []);
    const metrics = JSON.parse(String(init.body));
    const count = metrics.resourceMetrics[0].scopeMetrics[0].metrics[0];
    expect(count.sum.dataPoints).toHaveLength(1);
    expect(count.sum.dataPoints[0].asInt).toBe("32");
    expect(String(init.body).length).toBeLessThanOrEqual(64 * 1024);
  });

  it("keeps metric dimensions closed and excludes correlation IDs from every metric point", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => false,
      },
    );

    exporter.schedule(context, [
      event({
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        httpMethod: "TRACE",
        httpStatus: 799,
      }),
      event({
        correlationId: "01K2ABCDEF0123456789ABCDE0",
        outcome: "error",
        httpStatus: 500,
      }),
    ]);
    await settle();

    const [, init] = fetchCall(fetcher.mock.calls[0] ?? []);
    const metrics = JSON.parse(String(init.body));
    const [count, duration] = metrics.resourceMetrics[0].scopeMetrics[0].metrics;
    expect(count.name).toBe("dmarc.worker.operations");
    expect(count.sum.dataPoints).toHaveLength(2);
    expect(count.sum.dataPoints.map((point: { asInt: string }) => point.asInt)).toEqual(["1", "1"]);
    expect(duration.name).toBe("dmarc.worker.operation.duration");

    for (const metric of [count, duration]) {
      for (const point of metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? []) {
        expect(point.attributes).toEqual(
          expect.arrayContaining([
            { key: "dmarc.worker", value: { stringValue: "app" } },
            { key: "dmarc.operation", value: { stringValue: "fetch" } },
          ]),
        );
        expect(point.attributes).not.toEqual(
          expect.arrayContaining([{ key: "dmarc.correlation_id", value: expect.anything() }]),
        );
        const keys = point.attributes.map((attribute: { key: string }) => attribute.key).sort();
        expect([
          ["dmarc.operation", "dmarc.outcome", "dmarc.worker"],
          [
            "dmarc.operation",
            "dmarc.outcome",
            "dmarc.worker",
            "http.request.method",
            "http.response.status_code",
          ],
        ]).toContainEqual(keys);
      }
    }
  });

  it("uses one head-sampling decision per event for both logs and traces", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const decisions = [true, false];
    const sample = vi.fn(() => decisions.shift() ?? false);
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample,
        randomBytes: (length) => new Uint8Array(length).fill(7),
      },
    );

    exporter.schedule(context, [event(), event({ correlationId: "01K2ABCDEF0123456789ABCDE0" })]);
    await settle();

    expect(sample).toHaveBeenCalledTimes(2);
    const calls = fetcher.mock.calls.map(fetchCall);
    const logs = JSON.parse(String(calls[0]?.[1].body));
    const traces = JSON.parse(String(calls[1]?.[1].body));
    const metrics = JSON.parse(String(calls[2]?.[1].body));
    expect(logs.resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(1);
    expect(traces.resourceSpans[0].scopeSpans[0].spans).toHaveLength(1);
    expect(metrics.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints).toEqual([
      expect.objectContaining({ asInt: "2" }),
    ]);
  });

  it("replaces a non-opaque correlation value and excludes configuration and PII from every payload", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => true,
        randomBytes: (length) => new Uint8Array(length).fill(7),
      },
    );

    exporter.schedule(context, [event({ correlationId: "person@example.invalid" })]);
    await settle();

    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const call of fetcher.mock.calls) {
      const [, init] = fetchCall(call);
      const body = String(init.body);
      expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(body).not.toContain("person@example.invalid");
      expect(body).not.toContain(ENDPOINT);
      expect(body).not.toContain(AUTHORIZATION);
    }
  });

  it("keeps every request owned by waitUntil until all three signals settle", async () => {
    const releases: Array<() => void> = [];
    const fetcher = vi.fn(
      () =>
        new Promise<Pick<Response, "ok">>((resolve) => {
          releases.push(() => resolve({ ok: true }));
        }),
    );
    const pending: Promise<unknown>[] = [];
    const context = {
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
      },
    };
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => true,
      },
    );

    exporter.schedule(context, [event()]);

    expect(pending).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(3);
    let settled = false;
    void pending[0]?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    for (const release of releases) release();
    await expect(Promise.all(pending)).resolves.toEqual([undefined]);
    expect(settled).toBe(true);
  });

  it("contains exporter failures inside waitUntil without rejecting the caller path", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("collector unavailable");
    });
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => true,
      },
    );

    expect(() =>
      exporter.schedule(context, [event({ outcome: "error", httpStatus: 500 })]),
    ).not.toThrow();
    await expect(settle()).resolves.toEqual(expect.any(Array));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("contains non-success collector responses inside waitUntil", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
        OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
      },
      {
        fetcher,
        sample: () => true,
      },
    );

    expect(() => exporter.schedule(context, [event()])).not.toThrow();
    await expect(settle()).resolves.toEqual(expect.any(Array));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("returns the application response even when direct export fails", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("collector unavailable");
    });
    const { context, settle } = waitUntilCollector();

    await expect(
      observeDirectOtlp(
        {
          environment: {
            OTLP_EXPORT_ENDPOINT: ENDPOINT,
            OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
            OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
          },
          context,
          exporterOptions: { fetcher, sample: () => true },
          worker: "public",
          operation: "fetch",
          correlationId: "01K2ABCDEF0123456789ABCDEF",
        },
        () => new Response("ok", { status: 201 }),
      ),
    ).resolves.toMatchObject({ status: 201 });
    await expect(settle()).resolves.toEqual(expect.any(Array));
  });

  it("returns the application response when every collector request is non-successful", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
    const { context, settle } = waitUntilCollector();

    await expect(
      observeDirectOtlp(
        {
          environment: {
            OTLP_EXPORT_ENDPOINT: ENDPOINT,
            OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
            OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
          },
          context,
          exporterOptions: { fetcher, sample: () => true },
          worker: "app",
          operation: "fetch",
          correlationId: "01K2ABCDEF0123456789ABCDEF",
        },
        () => new Response("accepted", { status: 202 }),
      ),
    ).resolves.toMatchObject({ status: 202 });
    await expect(settle()).resolves.toEqual(expect.any(Array));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("aborts and drops a never-settling collector request after a bounded timeout", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetcher = vi.fn((_url: string, init: RequestInit) => {
        signals.push(init.signal);
        return new Promise<Pick<Response, "ok">>(() => {});
      });
      const { context, settle } = waitUntilCollector();
      const exporter = createDirectOtlpExporter(
        {
          OTLP_EXPORT_ENDPOINT: ENDPOINT,
          OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
          OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
        },
        { fetcher, sample: () => true },
      );

      exporter.schedule(context, [event()]);
      let settled = false;
      const done = settle().then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(signals).toHaveLength(3);
      for (const signal of signals) {
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
      }
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(true);
      await expect(done).resolves.toBeUndefined();
      for (const signal of signals) {
        expect(signal?.aborted).toBe(true);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an abort rejection from a signal-aware collector fetcher and cleans up timers", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetcher = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Pick<Response, "ok">>((_resolve, reject) => {
            const signal = init.signal;
            signals.push(signal);
            if (!(signal instanceof AbortSignal)) {
              reject(new Error("Missing abort signal"));
              return;
            }
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      const { context, settle } = waitUntilCollector();
      const exporter = createDirectOtlpExporter(
        {
          OTLP_EXPORT_ENDPOINT: ENDPOINT,
          OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
          OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
        },
        { fetcher, sample: () => true },
      );

      exporter.schedule(context, [event()]);
      const done = settle();

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(done).resolves.toEqual(expect.any(Array));
      expect(fetcher).toHaveBeenCalledTimes(3);
      for (const signal of signals) {
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(true);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the application response and finishes waitUntil when the collector never settles", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(() => new Promise<Pick<Response, "ok">>(() => {}));
      const { context, settle } = waitUntilCollector();

      await expect(
        observeDirectOtlp(
          {
            environment: {
              OTLP_EXPORT_ENDPOINT: ENDPOINT,
              OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
              OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
            },
            context,
            exporterOptions: { fetcher, sample: () => true },
            worker: "app",
            operation: "fetch",
            correlationId: "01K2ABCDEF0123456789ABCDEF",
          },
          () => new Response("accepted", { status: 202 }),
        ),
      ).resolves.toMatchObject({ status: 202 });

      let settled = false;
      const done = settle().then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(true);
      await expect(done).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears request timeout timers when export requests settle promptly", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
      const { context, settle } = waitUntilCollector();
      const exporter = createDirectOtlpExporter(
        {
          OTLP_EXPORT_ENDPOINT: ENDPOINT,
          OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
          OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
        },
        { fetcher, sample: () => true },
      );

      exporter.schedule(context, [event()]);
      await settle();

      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("direct OTLP resource identity", () => {
  const WORKERS = [
    ["ingest", "dmarc-reporties-ingest"],
    ["processor", "dmarc-reporties-processor"],
    ["app", "dmarc-reporties-app"],
    ["public", "dmarc-reporties-public"],
    ["report_auth_dns", "dmarc-reporties-report-authorization-dns"],
    ["mcp", "dmarc-reporties-mcp"],
    ["smtp_probe", "dmarc-reporties-smtp-probe"],
  ] as const;
  const ENVIRONMENTS = ["production", "test"] as const;

  function resourceAttributes(resource: {
    attributes: Array<{ key: string; value: { stringValue?: string } }>;
  }): Record<string, string | undefined> {
    return Object.fromEntries(resource.attributes.map((a) => [a.key, a.value.stringValue]));
  }

  it.each(
    WORKERS.flatMap(([worker, service]) =>
      ENVIRONMENTS.map((environment) => [worker, service, environment] as const),
    ),
  )(
    "stamps %s (%s) with environment %s on logs, traces and metrics",
    async (worker, service, environment) => {
      const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
      const { context, settle } = waitUntilCollector();
      const exporter = createDirectOtlpExporter(
        {
          OTLP_EXPORT_ENDPOINT: ENDPOINT,
          OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
          OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
          DEPLOYMENT_ENVIRONMENT_NAME: environment,
        },
        { fetcher, sample: () => true, randomBytes: (length) => new Uint8Array(length).fill(7) },
      );

      exporter.schedule(context, [event({ worker })]);
      await settle();

      const bodies = fetcher.mock.calls.map((call) => JSON.parse(String(fetchCall(call)[1].body)));
      expect(bodies).toHaveLength(3);
      const resources = [
        bodies.find((b) => b.resourceLogs)?.resourceLogs[0].resource,
        bodies.find((b) => b.resourceSpans)?.resourceSpans[0].resource,
        bodies.find((b) => b.resourceMetrics)?.resourceMetrics[0].resource,
      ];
      for (const resource of resources) {
        expect(resourceAttributes(resource)).toMatchObject({
          "service.name": service,
          "service.namespace": "dmarc-reporties",
          "deployment.environment.name": environment,
        });
        expect(resourceAttributes(resource)).not.toHaveProperty("deployment.environment");
      }
    },
  );

  it.each([[undefined], [""], ["staging"], ["prod"]])(
    "never invents an environment from %j",
    async (value) => {
      const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
      const { context, settle } = waitUntilCollector();
      const exporter = createDirectOtlpExporter(
        {
          OTLP_EXPORT_ENDPOINT: ENDPOINT,
          OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
          OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
          ...(value === undefined ? {} : { DEPLOYMENT_ENVIRONMENT_NAME: value }),
        },
        { fetcher, sample: () => true },
      );
      exporter.schedule(context, [event()]);
      await settle();
      const body = JSON.parse(String(fetchCall(fetcher.mock.calls[0] as never)[1].body));
      const attrs = resourceAttributes(
        (body.resourceLogs ?? body.resourceSpans ?? body.resourceMetrics)[0].resource,
      );
      expect(attrs).not.toHaveProperty("deployment.environment.name");
      expect(attrs["service.namespace"]).toBe("dmarc-reporties");
    },
  );
});
