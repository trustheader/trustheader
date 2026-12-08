import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ingestMetricToWeaverSample,
  ingestSpanToWeaverSample,
  otlpJsonToWeaverSamples,
  runWeaverLiveCheck,
} from "../../scripts/semconv/otlp-json-to-weaver.mjs";
import {
  createIngestTelemetry,
  INGEST_SPANS,
  type IngestMetricRecord,
  observeDirectOtlp,
  type WorkerSpan,
} from "../../src/observability";
import { defaultFetch } from "../../src/shared/fetcher";
import ingest from "../../src/workers/ingest";
import processor from "../../src/workers/processor";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const COLLECTOR_ENDPOINT = "https://telemetry.example.invalid/otlp";
const COLLECTOR_AUTH = "Bearer test-only-authorization";
const DEPLOYMENT_RUN_ID = "123456789.2";
const CORRELATION_ID = "01K2ABCDEF0123456789ABCDEF";
const TEST_SUBJECT_KEY_SECRET = "fictional-test-only-subject-key-secret";

function fakeD1() {
  const statement = (sql: string) => {
    const self = {
      sql,
      bind: (..._values: unknown[]) => self,
      first: async () => ({ ok: 1 }),
      all: async () => ({ results: [] }),
      run: async () => ({ success: true }),
      raw: async () => [],
    };
    return self;
  };
  return {
    prepare: statement,
    batch: async (statements: unknown[]) => statements.map(() => ({ success: true })),
    exec: async () => ({ count: 1 }),
  };
}

function fakeKv() {
  return {
    get: async (..._args: unknown[]) => "cached",
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [] }),
  };
}

function fakeNamespace() {
  return {
    idFromName: (name: string) => ({ name }),
    idFromString: (id: string) => ({ id }),
    newUniqueId: () => ({}),
    get: (..._args: unknown[]) => ({
      enqueueSubject: async () => ({ ok: true }),
    }),
  };
}

async function collectWorkerTelemetrySamples() {
  const otlpPayloads: Record<string, unknown>[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(COLLECTOR_ENDPOINT)) {
      otlpPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil(promise: Promise<unknown>): void {
      pending.push(promise);
    },
  };
  const baseEnv = {
    OTLP_EXPORT_ENDPOINT: COLLECTOR_ENDPOINT,
    OTLP_EXPORT_AUTHORIZATION: COLLECTOR_AUTH,
    OTLP_DEPLOYMENT_RUN_ID: DEPLOYMENT_RUN_ID,
    DEPLOYMENT_ENVIRONMENT_NAME: "production",
  };

  // 1. Direct OTLP SERVER span + D1, KV, Durable Object, allowlisted HTTP and unknown HTTP CLIENT spans.
  await observeDirectOtlp(
    {
      worker: "app",
      operation: "fetch",
      httpMethod: "GET",
      correlationId: CORRELATION_ID,
      environment: {
        ...baseEnv,
        DB: fakeD1(),
        CACHE: fakeKv(),
        TENANT_COORDINATOR: fakeNamespace(),
      },
      context,
      exporterOptions: { sample: () => true },
    },
    async (env) => {
      await env.DB.prepare("SELECT 1").bind(1).first();
      await env.CACHE.get("key");
      await env.TENANT_COORDINATOR.get(env.TENANT_COORDINATOR.idFromName("t")).enqueueSubject();
      await defaultFetch("https://dns.google/resolve?name=example.invalid&type=TXT");
      await defaultFetch("https://mta-sts.example.invalid/.well-known/mta-sts.txt");
      return new Response("ok", { status: 200 });
    },
  );

  // 2. Real ingest and processor handler invocations.
  await ingest.email(
    { to: "recipient@other.invalid", setReject: vi.fn() } as never,
    {
      ...baseEnv,
      TELEMETRY_SERVICE_NAME: "prd-trustheader-ingest",
      REPORTING_DOMAIN: "reports.example.invalid",
      OUT_OF_SCOPE_MAIL_DISPOSITION: "reject",
    } as never,
    context as never,
  );
  await processor.queue(
    {
      queue: "fixture-dlq",
      messages: [{ body: null, attempts: 1, retry: vi.fn() }],
    } as never,
    {
      ...baseEnv,
      TELEMETRY_SERVICE_NAME: "prd-trustheader-processor",
    } as never,
    context as never,
  );

  await Promise.all(pending);

  // 3. Structured ingest counters and named spans.
  const ingestRecords: IngestMetricRecord[] = [];
  const ingestSpans: { name: string; attributes: Record<string, string> }[] = [];
  const telemetry = createIngestTelemetry({
    sink: {
      write(record): void {
        ingestRecords.push(record);
      },
    },
    tracing: {
      enterSpan<T>(name: string, callback: (span: WorkerSpan) => T): T {
        const attributes: Record<string, string> = {};
        const span: WorkerSpan = {
          setAttribute(key, value): void {
            attributes[key] = String(value);
          },
          end(): void {},
        };
        ingestSpans.push({ name, attributes });
        return callback(span);
      },
    },
    subjectKeySecret: TEST_SUBJECT_KEY_SECRET,
  });

  await telemetry.received({
    correlationId: CORRELATION_ID,
    reportType: "dmarc-aggregate",
    reporter: "reporter@example.invalid",
    domain: "domain.example.invalid",
    worker: "ingest",
  });
  await telemetry.parsed({
    correlationId: CORRELATION_ID,
    reportType: "dmarc-aggregate",
    reporter: "reporter@example.invalid",
    domain: "domain.example.invalid",
  });
  await telemetry.deduped({
    correlationId: CORRELATION_ID,
    reportType: "dmarc-aggregate",
    domain: "domain.example.invalid",
  });
  await telemetry.failed({
    correlationId: CORRELATION_ID,
    reportType: "dmarc-aggregate",
    stage: "dlq",
  });
  await telemetry.unknown({
    correlationId: CORRELATION_ID,
    reportType: "unknown",
    stage: "parse",
  });

  for (const [name, stage] of [
    [INGEST_SPANS.emailReceipt, "email"],
    [INGEST_SPANS.queuePublish, "queue"],
    [INGEST_SPANS.queueProcess, "queue"],
    [INGEST_SPANS.decode, "decode"],
    [INGEST_SPANS.parse, "parse"],
    [INGEST_SPANS.storage, "storage"],
    [INGEST_SPANS.deadLetter, "dlq"],
  ] as const) {
    await telemetry.withSpan(
      name,
      {
        correlationId: CORRELATION_ID,
        stage,
        reportType: "dmarc-aggregate",
        reporter: "reporter@example.invalid",
        domain: "domain.example.invalid",
      },
      () => undefined,
    );
  }

  return {
    otlpPayloads,
    samples: [
      ...otlpJsonToWeaverSamples(otlpPayloads),
      ...ingestRecords.map(ingestMetricToWeaverSample),
      ...ingestSpans.map(ingestSpanToWeaverSample),
    ],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Weaver OTLP live-check against telemetry/registry", () => {
  it("validates real Worker OTLP logs, traces, metrics and ingest telemetry with zero violations", async () => {
    const { otlpPayloads, samples } = await collectWorkerTelemetrySamples();
    expect(otlpPayloads.length).toBeGreaterThanOrEqual(5);
    expect(samples.length).toBeGreaterThanOrEqual(20);

    const { exitCode, report, stderr } = runWeaverLiveCheck(samples, { repoRoot: REPO_ROOT });
    expect(exitCode, stderr).toBe(0);
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.statistics.advice_level_counts?.violation ?? 0).toBe(0);
    expect(report.statistics.seen_non_registry_metrics).toEqual({});
    // Every registered metric is exercised by this harness.
    for (const [metricName, count] of Object.entries(report.statistics.seen_registry_metrics)) {
      expect(count, `expected metric ${metricName} to be observed`).toBeGreaterThan(0);
    }
    // Every non-deprecated registered attribute is exercised by this harness.
    for (const [attrName, count] of Object.entries(report.statistics.seen_registry_attributes)) {
      expect(count, `expected attribute ${attrName} to be observed`).toBeGreaterThan(0);
    }
  }, 60_000);

  it("fails live-check when a Worker emits an undocumented attribute", async () => {
    const { otlpPayloads } = await collectWorkerTelemetrySamples();
    const tracePayload = structuredClone(
      otlpPayloads.find((payload) => "resourceSpans" in payload),
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ attributes: Array<{ key: string; value: { stringValue: string } }> }>;
        }>;
      }>;
    };
    tracePayload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes.push({
      key: "dmarc.undocumented_attribute",
      value: { stringValue: "unexpected" },
    });

    const { exitCode, report } = runWeaverLiveCheck(otlpJsonToWeaverSamples([tracePayload]), {
      repoRoot: REPO_ROOT,
    });
    expect(exitCode).toBe(1);
    expect(report?.statistics.advice_type_counts?.missing_attribute).toBeGreaterThanOrEqual(1);
    expect(report?.statistics.seen_non_registry_attributes).toHaveProperty(
      "dmarc.undocumented_attribute",
    );
  }, 60_000);

  it("fails live-check when a Worker emits a type-mismatched attribute", async () => {
    const { otlpPayloads } = await collectWorkerTelemetrySamples();
    const tracePayload = structuredClone(
      otlpPayloads.find((payload) => "resourceSpans" in payload),
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ attributes: Array<{ key: string; value: Record<string, string> }> }>;
        }>;
      }>;
    };
    const rootAttributes = tracePayload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? [];
    const statusAttr = rootAttributes.find((entry) => entry.key === "http.response.status_code");
    expect(statusAttr).toBeDefined();
    if (statusAttr) {
      statusAttr.value = { stringValue: "200" };
    }

    const { exitCode, report } = runWeaverLiveCheck(otlpJsonToWeaverSamples([tracePayload]), {
      repoRoot: REPO_ROOT,
    });
    expect(exitCode).toBe(1);
    expect(report?.statistics.advice_type_counts?.type_mismatch).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("fails live-check when a Worker emits an undocumented metric", async () => {
    const { otlpPayloads } = await collectWorkerTelemetrySamples();
    const metricPayload = structuredClone(
      otlpPayloads.find((payload) => "resourceMetrics" in payload),
    ) as {
      resourceMetrics: Array<{
        scopeMetrics: Array<{
          metrics: Array<{ name: string }>;
        }>;
      }>;
    };
    const metric = metricPayload.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0];
    expect(metric).toBeDefined();
    if (metric) {
      metric.name = "dmarc.worker.undocumented_counter";
    }

    const { exitCode, report } = runWeaverLiveCheck(otlpJsonToWeaverSamples([metricPayload]), {
      repoRoot: REPO_ROOT,
    });
    expect(exitCode).toBe(1);
    expect(report?.statistics.advice_type_counts?.missing_metric).toBeGreaterThanOrEqual(1);
    expect(report?.statistics.seen_non_registry_metrics).toHaveProperty(
      "dmarc.worker.undocumented_counter",
    );
  }, 60_000);
});
