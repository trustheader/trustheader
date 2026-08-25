import { describe, expect, it, vi } from "vitest";

import {
  createDirectOtlpExporter,
  type OtlpOperationEvent,
  observeDirectOtlp,
} from "../../src/observability";

const ENDPOINT = "https://telemetry.example.invalid/otlp";
const AUTHORIZATION = "Bearer test-only-authorization";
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
  it("is opt-in and performs no export when either configured value is absent", async () => {
    const fetcher = vi.fn();
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter({ OTLP_EXPORT_ENDPOINT: ENDPOINT }, { fetcher });

    expect(exporter.enabled).toBe(false);
    exporter.schedule(context, [event()]);
    await settle();

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("exports one bounded OTLP/HTTP JSON batch for logs, traces, and metrics", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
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
      expect(init.headers).toMatchObject({
        authorization: AUTHORIZATION,
        "content-type": "application/json",
      });
      expect(init.method).toBe("POST");
    }

    const logs = JSON.parse(String(calls[0]?.[1].body));
    const traces = JSON.parse(String(calls[1]?.[1].body));
    const metrics = JSON.parse(String(calls[2]?.[1].body));
    expect(logs.resourceLogs[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "dmarc-reporties-app" },
    });
    expect(logs.resourceLogs[0].scopeLogs[0].logRecords[0]).toMatchObject({
      severityText: "INFO",
      body: { stringValue: "worker operation completed" },
    });
    expect(traces.resourceSpans[0].scopeSpans[0].spans[0]).toMatchObject({
      name: "fetch",
      kind: "SPAN_KIND_SERVER",
      status: { code: "STATUS_CODE_OK" },
    });
    expect(traces.resourceSpans[0].scopeSpans[0].spans[0].traceId).toBe("BwcHBwcHBwcHBwcHBwcHBw==");
    expect(metrics.resourceMetrics[0].scopeMetrics[0].metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "dmarc.worker.operations",
          sum: expect.objectContaining({
            aggregationTemporality: 1,
            isMonotonic: true,
          }),
        }),
        expect.objectContaining({ name: "dmarc.worker.operation.duration" }),
      ]),
    );
  });

  it("uses the deployed MCP Worker script name", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
      },
      { fetcher, sample: () => false },
    );

    exporter.schedule(context, [event({ worker: "mcp" })]);
    await settle();

    const [, init] = fetchCall(fetcher.mock.calls[0] ?? []);
    const metrics = JSON.parse(String(init.body));
    expect(metrics.resourceMetrics[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "dmarc-reporties-mcp" },
    });
  });

  it("keeps metrics while sampling logs and traces, and caps every request-local batch", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { context, settle } = waitUntilCollector();
    const exporter = createDirectOtlpExporter(
      {
        OTLP_EXPORT_ENDPOINT: ENDPOINT,
        OTLP_EXPORT_AUTHORIZATION: AUTHORIZATION,
      },
      { fetcher, sample: () => false },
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
    expect(metrics.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints).toHaveLength(32);
    expect(String(init.body).length).toBeLessThanOrEqual(64 * 1024);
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
      },
      { fetcher, sample: () => true },
    );

    expect(() =>
      exporter.schedule(context, [event({ outcome: "error", httpStatus: 500 })]),
    ).not.toThrow();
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
});
