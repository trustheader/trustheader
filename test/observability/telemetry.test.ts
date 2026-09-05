import { describe, expect, it, vi } from "vitest";

import {
  createIngestTelemetry,
  INGEST_METRIC_EVENT,
  INGEST_METRIC_UNIT,
  INGEST_METRICS,
  INGEST_SPANS,
  type IngestMetricRecord,
  opaqueSubjectKey,
  TELEMETRY_SCHEMA,
  WORKER_SCRIPT_NAMES,
  type WorkerSpan,
} from "../../src/observability";

const CORRELATION_ID = "01K2ABCDEF0123456789ABCDEF";
const NOW = new Date("2026-08-20T10:00:00.000Z");
const TEST_SUBJECT_KEY_SECRET = "fictional-test-only-subject-key-secret";

function sinkFor(records: IngestMetricRecord[]) {
  return {
    write(record: IngestMetricRecord): void {
      records.push(record);
    },
  };
}

describe("ingest telemetry metrics", () => {
  it("uses an explicit deployed service name for emitted records", async () => {
    const records: IngestMetricRecord[] = [];
    const options = {
      sink: sinkFor(records),
      now: () => NOW,
      serviceName: "production-prefix-ingest",
    };
    const telemetry = createIngestTelemetry(options);

    await telemetry.received({
      correlationId: CORRELATION_ID,
      reportType: "dmarc-aggregate",
      worker: "ingest",
    });

    expect(records[0]?.service_name).toBe("production-prefix-ingest");
  });

  it("falls back to the tracked service name when the configured name is blank", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      serviceName: "  ",
    });

    await telemetry.received({
      correlationId: CORRELATION_ID,
      reportType: "unknown",
      worker: "ingest",
    });

    expect(records[0]?.service_name).toBe(WORKER_SCRIPT_NAMES.ingest);
  });

  it("falls back safely for inherited object property names", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      now: () => NOW,
    });

    await telemetry.record("constructor" as never, {
      correlationId: CORRELATION_ID,
      reportType: "unknown",
      stage: "parse",
      outcome: "failed",
    });

    expect(records).toHaveLength(1);
    expect(records[0]?.metric_name).toBe(INGEST_METRICS.failed.name);
  });

  it("emits the five stable counters with bounded dimensions and units", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      subjectKeySecret: TEST_SUBJECT_KEY_SECRET,
      now: () => NOW,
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
      reporter: "reporter@example.invalid",
      domain: "domain.example.invalid",
    });
    await telemetry.failed({
      correlationId: CORRELATION_ID,
      reportType: "dmarc-aggregate",
      domain: "domain.example.invalid",
      stage: "dlq",
    });
    await telemetry.deadLetter({
      correlationId: CORRELATION_ID,
      reportType: "dmarc-aggregate",
      domain: "domain.example.invalid",
    });
    await telemetry.unknown({
      correlationId: CORRELATION_ID,
      reportType: "unknown",
      stage: "parse",
      domain: "domain.example.invalid",
    });

    expect(records.map((record) => record.metric_name)).toEqual([
      INGEST_METRICS.received.name,
      INGEST_METRICS.parsed.name,
      INGEST_METRICS.deduped.name,
      INGEST_METRICS.failed.name,
      INGEST_METRICS.failed.name,
      INGEST_METRICS.unknown.name,
    ]);
    expect(records).toMatchObject([
      { stage: "email", outcome: "accepted", worker: "ingest" },
      { stage: "parse", outcome: "success", worker: "processor" },
      { stage: "storage", outcome: "duplicate", worker: "processor" },
      { stage: "dlq", outcome: "failed", worker: "processor" },
      { stage: "dlq", outcome: "dead-letter", worker: "processor" },
      { stage: "parse", outcome: "unknown", worker: "processor" },
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        schema: TELEMETRY_SCHEMA,
        service_name:
          record.worker === "ingest" ? WORKER_SCRIPT_NAMES.ingest : WORKER_SCRIPT_NAMES.processor,
        event: INGEST_METRIC_EVENT,
        timestamp: NOW.toISOString(),
        metric_type: "counter",
        unit: INGEST_METRIC_UNIT,
        value: 1,
        correlation_id: CORRELATION_ID,
      });
      expect(record.reporter_key ?? record.domain_key).toMatch(/^[0-9a-f]{16}$/u);
      expect(JSON.stringify(record)).not.toContain("reporter@example.invalid");
      expect(JSON.stringify(record)).not.toContain("domain.example.invalid");
      expect(JSON.stringify(record)).not.toContain("192.0.2.1");
    }
  });

  it("uses stable opaque keys with a deployment secret", async () => {
    const domainKey = await opaqueSubjectKey(
      "domain",
      "domain.example.invalid",
      TEST_SUBJECT_KEY_SECRET,
    );
    const sameDomainKey = await opaqueSubjectKey(
      "domain",
      "DOMAIN.EXAMPLE.INVALID",
      TEST_SUBJECT_KEY_SECRET,
    );
    const reporterKey = await opaqueSubjectKey(
      "reporter",
      "domain.example.invalid",
      TEST_SUBJECT_KEY_SECRET,
    );

    expect(domainKey).toMatch(/^[0-9a-f]{16}$/u);
    expect(domainKey).toBe(sameDomainKey);
    expect(reporterKey).not.toBe(domainKey);
    expect(domainKey).not.toContain("domain");
    await expect(
      opaqueSubjectKey("domain", "domain.example.invalid", "different-fictional-test-only-secret"),
    ).resolves.not.toBe(domainKey);
  });

  it("omits subject dimensions without a deployment secret", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({ sink: sinkFor(records) });

    await telemetry.received({
      correlationId: CORRELATION_ID,
      reporter: "reporter@example.invalid",
      domain: "domain.example.invalid",
    });

    expect(records[0]).not.toHaveProperty("reporter_key");
    expect(records[0]).not.toHaveProperty("domain_key");
  });

  it("resolves an async subject-key secret at emission time", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      subjectKeySecret: () => Promise.resolve(TEST_SUBJECT_KEY_SECRET),
    });

    await telemetry.received({
      correlationId: CORRELATION_ID,
      reporter: "reporter@example.invalid",
      domain: "domain.example.invalid",
    });

    expect(records[0]?.reporter_key).toMatch(/^[0-9a-f]{16}$/u);
    expect(records[0]?.domain_key).toMatch(/^[0-9a-f]{16}$/u);
    expect(JSON.stringify(records[0])).not.toContain("reporter@example.invalid");
    expect(JSON.stringify(records[0])).not.toContain("domain.example.invalid");
  });

  it("resolves the subject-key secret once per telemetry instance", async () => {
    const provider = vi.fn(() => Promise.resolve(TEST_SUBJECT_KEY_SECRET));
    const telemetry = createIngestTelemetry({
      sink: sinkFor([]),
      subjectKeySecret: provider,
    });

    await telemetry.received({
      correlationId: CORRELATION_ID,
      domain: "first.example.invalid",
    });
    await telemetry.parsed({
      correlationId: CORRELATION_ID,
      domain: "second.example.invalid",
    });

    expect(provider).toHaveBeenCalledOnce();
  });

  it("omits subject dimensions when an async secret is absent", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      subjectKeySecret: () => Promise.resolve(undefined),
    });

    await telemetry.received({
      correlationId: CORRELATION_ID,
      reporter: "reporter@example.invalid",
      domain: "domain.example.invalid",
    });

    expect(records[0]).not.toHaveProperty("reporter_key");
    expect(records[0]).not.toHaveProperty("domain_key");
  });

  it("fails loudly when the configured subject-key secret is empty", async () => {
    const records: IngestMetricRecord[] = [];
    const telemetry = createIngestTelemetry({
      sink: sinkFor(records),
      subjectKeySecret: () => Promise.resolve(""),
    });

    await expect(
      telemetry.received({
        correlationId: CORRELATION_ID,
        reporter: "reporter@example.invalid",
        domain: "domain.example.invalid",
      }),
    ).rejects.toThrow("opaque subject keys require a deployment secret");
    expect(records).toHaveLength(0);
  });

  it("does not resolve the subject-key secret when no subject is present", async () => {
    const provider = vi.fn(() => Promise.resolve(""));
    const telemetry = createIngestTelemetry({
      sink: sinkFor([]),
      subjectKeySecret: provider,
    });

    await expect(
      telemetry.failed({
        correlationId: CORRELATION_ID,
        stage: "queue",
      }),
    ).resolves.toMatchObject({ outcome: "failed" });
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("ingest telemetry tracing", () => {
  it("propagates one correlation id across email, queue and storage spans", async () => {
    const spans: { name: string; attributes: Record<string, string> }[] = [];
    const tracing = {
      enterSpan<T>(name: string, callback: (span: WorkerSpan) => T): T {
        const attributes: Record<string, string> = {};
        const span: WorkerSpan = {
          setAttribute(key, value): void {
            attributes[key] = String(value);
          },
          end: vi.fn(),
        };
        spans.push({ name, attributes });
        return callback(span);
      },
    };
    const telemetry = createIngestTelemetry({
      tracing,
      subjectKeySecret: TEST_SUBJECT_KEY_SECRET,
    });

    await telemetry.withSpan(
      INGEST_SPANS.emailReceipt,
      {
        correlationId: CORRELATION_ID,
        stage: "email",
        reportType: "unknown",
        domain: "domain.example.invalid",
      },
      () => undefined,
    );
    await telemetry.withSpan(
      INGEST_SPANS.queueProcess,
      {
        correlationId: CORRELATION_ID,
        stage: "queue",
        reportType: "dmarc-aggregate",
        domain: "domain.example.invalid",
      },
      () => undefined,
    );
    await telemetry.withSpan(
      INGEST_SPANS.storage,
      {
        correlationId: CORRELATION_ID,
        stage: "storage",
        reportType: "dmarc-aggregate",
        domain: "domain.example.invalid",
      },
      () => undefined,
    );

    expect(spans.map((span) => span.name)).toEqual([
      INGEST_SPANS.emailReceipt,
      INGEST_SPANS.queueProcess,
      INGEST_SPANS.storage,
    ]);
    expect(new Set(spans.map((span) => span.attributes["ingest.correlation_id"]))).toEqual(
      new Set([CORRELATION_ID]),
    );
    for (const span of spans) {
      expect(span.attributes["ingest.domain_key"]).toMatch(/^[0-9a-f]{16}$/u);
      expect(JSON.stringify(span.attributes)).not.toContain("domain.example.invalid");
    }
  });

  it("marks a span failed when the wrapped operation throws", async () => {
    const attributes: Record<string, string> = {};
    const tracing = {
      enterSpan<T>(_name: string, callback: (span: WorkerSpan) => T): T {
        return callback({
          setAttribute(key, value): void {
            attributes[key] = String(value);
          },
          end: vi.fn(),
        });
      },
    };
    const telemetry = createIngestTelemetry({ tracing });
    await expect(
      telemetry.withSpan(
        INGEST_SPANS.parse,
        { correlationId: CORRELATION_ID, stage: "parse" },
        () => {
          throw new Error("not emitted");
        },
      ),
    ).rejects.toThrow("not emitted");
    expect(attributes["ingest.outcome"]).toBe("failed");
  });
});
