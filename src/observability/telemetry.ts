import type { ReportType } from "../shared/types";
import { SEMCONV_ATTRIBUTE_VALUES, SEMCONV_ATTRIBUTES, SEMCONV_METRICS } from "./semconv.generated";

/**
 * This module deliberately targets the m7kni stack only.  The Worker config
 * and destination provisioning remain owned by the integration lane; keeping
 * the stack identity here prevents an observability source from being reused
 * for the other stack by accident.
 */
export const OBSERVABILITY_STACK = "m7kni" as const;
export const WORKER_SCRIPT_NAMES = {
  ingest: "dmarc-reporties-ingest",
  processor: "dmarc-reporties-processor",
  app: "dmarc-reporties-app",
  public: "dmarc-reporties-public",
} as const;
/** Deployed names are environment-specific; the map above supplies local fallbacks. */
export type WorkerScriptName = string;
export const TELEMETRY_SCHEMA = "dmarc-reporties.ingest.telemetry.v1" as const;
export const INGEST_METRIC_EVENT = "ingest.metric" as const;
export const INGEST_METRIC_UNIT = SEMCONV_METRICS.dmarcIngestReportsReceived.unit;

export const INGEST_METRICS = {
  received: {
    name: SEMCONV_METRICS.dmarcIngestReportsReceived.name,
    type: SEMCONV_METRICS.dmarcIngestReportsReceived.instrument,
    unit: SEMCONV_METRICS.dmarcIngestReportsReceived.unit,
    description: SEMCONV_METRICS.dmarcIngestReportsReceived.description,
  },
  parsed: {
    name: SEMCONV_METRICS.dmarcIngestReportsParsed.name,
    type: SEMCONV_METRICS.dmarcIngestReportsParsed.instrument,
    unit: SEMCONV_METRICS.dmarcIngestReportsParsed.unit,
    description: SEMCONV_METRICS.dmarcIngestReportsParsed.description,
  },
  deduped: {
    name: SEMCONV_METRICS.dmarcIngestReportsDeduped.name,
    type: SEMCONV_METRICS.dmarcIngestReportsDeduped.instrument,
    unit: SEMCONV_METRICS.dmarcIngestReportsDeduped.unit,
    description: SEMCONV_METRICS.dmarcIngestReportsDeduped.description,
  },
  failed: {
    name: SEMCONV_METRICS.dmarcIngestReportsFailed.name,
    type: SEMCONV_METRICS.dmarcIngestReportsFailed.instrument,
    unit: SEMCONV_METRICS.dmarcIngestReportsFailed.unit,
    description: SEMCONV_METRICS.dmarcIngestReportsFailed.description,
  },
  unknown: {
    name: SEMCONV_METRICS.dmarcIngestReportsUnknown.name,
    type: SEMCONV_METRICS.dmarcIngestReportsUnknown.instrument,
    unit: SEMCONV_METRICS.dmarcIngestReportsUnknown.unit,
    description: SEMCONV_METRICS.dmarcIngestReportsUnknown.description,
  },
} as const satisfies Record<
  string,
  {
    readonly name: string;
    readonly type: "counter";
    readonly unit: typeof INGEST_METRIC_UNIT;
    readonly description: string;
  }
>;

export type IngestMetricKey = keyof typeof INGEST_METRICS;
export type IngestMetricName = (typeof INGEST_METRICS)[IngestMetricKey]["name"];

/** These dimensions are closed so a caller cannot create unbounded labels. */
export type IngestStage =
  (typeof SEMCONV_ATTRIBUTE_VALUES.ingestStage)[keyof typeof SEMCONV_ATTRIBUTE_VALUES.ingestStage];

export type IngestOutcome =
  (typeof SEMCONV_ATTRIBUTE_VALUES.ingestOutcome)[keyof typeof SEMCONV_ATTRIBUTE_VALUES.ingestOutcome];

export type IngestWorker = "ingest" | "processor";

export const INGEST_SPANS = {
  emailReceipt: "receive email",
  queuePublish: "publish ingest queue",
  queueProcess: "process ingest message",
  decode: "decode report",
  parse: "parse report",
  storage: "store report",
  deadLetter: "record dead letter",
} as const;

export type IngestSpanName = (typeof INGEST_SPANS)[keyof typeof INGEST_SPANS];

/**
 * The subset of the native Cloudflare span API used by this module.  Keeping
 * the seam structural makes the module unit-testable without a Worker runtime
 * while remaining assignable to ExecutionContext['tracing'].
 */
export interface WorkerTracing {
  enterSpan<T>(name: string, callback: (span: WorkerSpan) => T): T | Promise<T>;
}

export interface WorkerSpan {
  setAttribute(key: string, value: string | number | boolean): unknown;
  end(): void;
}

export interface TelemetrySink {
  write(record: IngestMetricRecord): void;
}

/**
 * A subject-key secret may be supplied directly or resolved at emission time.
 * The resolver form keeps request-scoped/async secret bindings out of the
 * telemetry record path while preserving the distinction between an absent
 * binding (`undefined`) and a configured-but-empty one (`''`).
 */
export type SubjectKeySecretProvider = () => string | undefined | PromiseLike<string | undefined>;
export type SubjectKeySecretSource =
  | string
  | undefined
  | PromiseLike<string | undefined>
  | SubjectKeySecretProvider;

export interface IngestTelemetryContext {
  readonly correlationId: string;
  readonly reportType?: ReportType;
  /** Raw values are accepted only for keyed hashing and are omitted without a configured key. */
  readonly reporter?: string | null;
  /** Raw values are accepted only for keyed hashing and are omitted without a configured key. */
  readonly domain?: string | null;
  readonly worker?: IngestWorker;
}

export interface IngestMetricInput extends IngestTelemetryContext {
  readonly stage: IngestStage;
  readonly outcome: IngestOutcome;
}

export interface IngestSpanInput extends IngestTelemetryContext {
  readonly stage: IngestStage;
  readonly outcome?: IngestOutcome;
}

export interface IngestMetricRecord {
  readonly schema: typeof TELEMETRY_SCHEMA;
  readonly service_name: WorkerScriptName;
  readonly event: typeof INGEST_METRIC_EVENT;
  readonly timestamp: string;
  readonly metric_name: IngestMetricName;
  readonly metric_type: "counter";
  readonly unit: typeof INGEST_METRIC_UNIT;
  readonly value: 1;
  readonly stage: IngestStage;
  readonly outcome: IngestOutcome;
  readonly correlation_id: string;
  readonly report_type: ReportType;
  readonly worker: IngestWorker;
  readonly reporter_key?: string;
  readonly domain_key?: string;
}

export interface IngestTelemetry {
  record(
    metric: IngestMetricKey | IngestMetricName,
    input: IngestMetricInput,
  ): Promise<IngestMetricRecord>;
  received(input: IngestTelemetryContext): Promise<IngestMetricRecord>;
  parsed(input: IngestTelemetryContext): Promise<IngestMetricRecord>;
  deduped(input: IngestTelemetryContext): Promise<IngestMetricRecord>;
  deadLetter(input: IngestTelemetryContext): Promise<IngestMetricRecord>;
  failed(
    input: IngestTelemetryContext & { readonly stage: IngestStage },
  ): Promise<IngestMetricRecord>;
  unknown(
    input: IngestTelemetryContext & { readonly stage: IngestStage },
  ): Promise<IngestMetricRecord>;
  withSpan<T>(
    name: IngestSpanName,
    input: IngestSpanInput,
    operation: () => T | Promise<T>,
  ): Promise<T>;
}

export interface IngestTelemetryOptions {
  readonly sink?: TelemetrySink;
  readonly tracing?: WorkerTracing;
  readonly subjectKeySecret?: SubjectKeySecretSource;
  /** The deployed Worker name; falls back to the tracked name when absent or blank. */
  readonly serviceName?: WorkerScriptName;
  readonly now?: () => Date;
}

const REPORT_TYPES: readonly ReportType[] = Object.values(
  SEMCONV_ATTRIBUTE_VALUES.ingestReportType,
);
const STAGES: readonly IngestStage[] = Object.values(SEMCONV_ATTRIBUTE_VALUES.ingestStage);
const OUTCOMES: readonly IngestOutcome[] = Object.values(SEMCONV_ATTRIBUTE_VALUES.ingestOutcome);
const WORKERS: readonly IngestWorker[] = ["ingest", "processor"];
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SUBJECT_KEY_PATTERN = /^[0-9a-f]{16}$/u;
const SUBJECT_INPUT_MAX_LENGTH = 256;

function defaultSink(): TelemetrySink {
  return {
    write(record): void {
      // Workers Logs ingests one JSON line and preserves its fields for Loki.
      console.log(JSON.stringify(record));
    },
  };
}

function safeCorrelationId(value: string): string {
  return ULID_PATTERN.test(value) || UUID_PATTERN.test(value) ? value : crypto.randomUUID();
}

function safeReportType(value: ReportType | undefined): ReportType {
  return value !== undefined && REPORT_TYPES.includes(value) ? value : "unknown";
}

function safeStage(value: IngestStage): IngestStage {
  return STAGES.includes(value) ? value : "queue";
}

function safeOutcome(value: IngestOutcome): IngestOutcome {
  return OUTCOMES.includes(value) ? value : "failed";
}

function safeWorker(value: IngestWorker | undefined, stage: IngestStage): IngestWorker {
  if (value !== undefined && WORKERS.includes(value)) return value;
  return stage === "email" ? "ingest" : "processor";
}

function safeServiceName(
  value: WorkerScriptName | undefined,
  worker: IngestWorker,
): WorkerScriptName {
  const normalized = value?.trim();
  return normalized === undefined || normalized === "" ? WORKER_SCRIPT_NAMES[worker] : normalized;
}

function metricNameFor(metric: IngestMetricKey | IngestMetricName): IngestMetricName {
  if (Object.hasOwn(INGEST_METRICS, metric)) {
    return INGEST_METRICS[metric as IngestMetricKey].name;
  }
  const names = Object.values(INGEST_METRICS).map((definition) => definition.name);
  return names.includes(metric as IngestMetricName)
    ? (metric as IngestMetricName)
    : INGEST_METRICS.failed.name;
}

function metricKeyForName(name: IngestMetricName): IngestMetricKey {
  for (const [key, definition] of Object.entries(INGEST_METRICS) as [
    IngestMetricKey,
    (typeof INGEST_METRICS)[IngestMetricKey],
  ][]) {
    if (definition.name === name) return key;
  }
  return "failed";
}

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Produce a stable, bounded, keyed dimension for a reporter or domain.
 * The source value never appears in a log or span attribute. The namespace
 * and version prevent accidental reuse if another feature hashes a different
 * kind of identifier later. The deployment secret prevents dictionary
 * reversal of low-cardinality domains and reporter addresses.
 */
export async function opaqueSubjectKey(
  kind: "reporter" | "domain",
  value: string,
  secret: string,
): Promise<string> {
  if (secret.length === 0) {
    throw new Error("opaque subject keys require a deployment secret");
  }
  const normalized = value.trim().toLowerCase().slice(0, SUBJECT_INPUT_MAX_LENGTH);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`dmarc-reporties:${kind}:v1:${normalized}`),
  );
  return bytesToHex(digest).slice(0, 16);
}

export function isOpaqueSubjectKey(value: string): boolean {
  return SUBJECT_KEY_PATTERN.test(value);
}

async function safeSubjectKeys(
  input: IngestTelemetryContext,
  secretSource: SubjectKeySecretSource,
): Promise<{
  readonly reporterKey?: string;
  readonly domainKey?: string;
}> {
  const reporter = normalizedSubjectInput(input.reporter);
  const domain = normalizedSubjectInput(input.domain);
  if (reporter === undefined && domain === undefined) return {};
  const secret = await resolveSubjectKeySecret(secretSource);
  if (secret === undefined) return {};
  const [reporterKey, domainKey] = await Promise.all([
    reporter === undefined
      ? Promise.resolve(undefined)
      : opaqueSubjectKey("reporter", reporter, secret),
    domain === undefined ? Promise.resolve(undefined) : opaqueSubjectKey("domain", domain, secret),
  ]);
  return {
    ...(reporterKey === undefined ? {} : { reporterKey }),
    ...(domainKey === undefined ? {} : { domainKey }),
  };
}

function normalizedSubjectInput(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = value.trim();
  return normalized === "" ? undefined : normalized;
}

async function resolveSubjectKeySecret(
  source: SubjectKeySecretSource,
): Promise<string | undefined> {
  const resolved = typeof source === "function" ? source() : source;
  const secret = await resolved;
  if (secret === undefined) return undefined;
  if (secret.length === 0) {
    throw new Error("opaque subject keys require a deployment secret");
  }
  return secret;
}

function memoizedSubjectKeySecret(source: SubjectKeySecretSource): SubjectKeySecretSource {
  if (typeof source !== "function") return source;
  let resolved: Promise<string | undefined> | undefined;
  return () => {
    resolved ??= Promise.resolve(source());
    return resolved;
  };
}

function spanAttributes(
  input: IngestSpanInput,
  keys: { readonly reporterKey?: string; readonly domainKey?: string },
): Record<string, string> {
  const stage = safeStage(input.stage);
  const attributes: Record<string, string> = {
    [SEMCONV_ATTRIBUTES.ingestCorrelationId]: safeCorrelationId(input.correlationId),
    [SEMCONV_ATTRIBUTES.ingestStage]: stage,
    [SEMCONV_ATTRIBUTES.ingestOutcome]: safeOutcome(input.outcome ?? "success"),
    [SEMCONV_ATTRIBUTES.ingestReportType]: safeReportType(input.reportType),
  };
  if (keys.reporterKey !== undefined) {
    attributes[SEMCONV_ATTRIBUTES.ingestReporterKey] = keys.reporterKey;
  }
  if (keys.domainKey !== undefined) {
    attributes[SEMCONV_ATTRIBUTES.ingestDomainKey] = keys.domainKey;
  }
  return attributes;
}

export function createIngestTelemetry(options: IngestTelemetryOptions = {}): IngestTelemetry {
  const sink = options.sink ?? defaultSink();
  const now = options.now ?? (() => new Date());
  const subjectKeySecret = memoizedSubjectKeySecret(options.subjectKeySecret);
  const configuredServiceName = options.serviceName?.trim();

  async function record(
    metric: IngestMetricKey | IngestMetricName,
    input: IngestMetricInput,
  ): Promise<IngestMetricRecord> {
    const metricName = metricNameFor(metric);
    const stage = safeStage(input.stage);
    const worker = safeWorker(input.worker, stage);
    const keys = await safeSubjectKeys(input, subjectKeySecret);
    const record: IngestMetricRecord = Object.freeze({
      schema: TELEMETRY_SCHEMA,
      service_name: safeServiceName(configuredServiceName, worker),
      event: INGEST_METRIC_EVENT,
      timestamp: now().toISOString(),
      metric_name: metricName,
      metric_type: "counter",
      unit: INGEST_METRIC_UNIT,
      value: 1,
      stage,
      outcome: safeOutcome(input.outcome),
      correlation_id: safeCorrelationId(input.correlationId),
      report_type: safeReportType(input.reportType),
      worker,
      ...(keys.reporterKey === undefined ? {} : { reporter_key: keys.reporterKey }),
      ...(keys.domainKey === undefined ? {} : { domain_key: keys.domainKey }),
    });
    sink.write(record);
    return record;
  }

  async function withSpan<T>(
    name: IngestSpanName,
    input: IngestSpanInput,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const tracing = options.tracing;
    if (tracing === undefined) return operation();
    const keys = await safeSubjectKeys(input, subjectKeySecret);

    return tracing.enterSpan(name, async (span) => {
      for (const [key, value] of Object.entries(spanAttributes(input, keys))) {
        span.setAttribute(key, value);
      }
      try {
        const result = await operation();
        span.setAttribute(
          SEMCONV_ATTRIBUTES.ingestOutcome,
          safeOutcome(input.outcome ?? "success"),
        );
        return result;
      } catch (error: unknown) {
        void error;
        span.setAttribute(SEMCONV_ATTRIBUTES.ingestOutcome, "failed");
        throw error;
      }
    });
  }

  return {
    record,
    received: (input) =>
      record("received", {
        ...input,
        stage: "email",
        outcome: "accepted",
      }),
    parsed: (input) =>
      record("parsed", {
        ...input,
        stage: "parse",
        outcome: "success",
      }),
    deduped: (input) =>
      record("deduped", {
        ...input,
        stage: "storage",
        outcome: "duplicate",
      }),
    deadLetter: (input) =>
      record("failed", {
        ...input,
        stage: "dlq",
        outcome: "dead-letter",
      }),
    failed: (input) =>
      record("failed", {
        ...input,
        outcome: "failed",
      }),
    unknown: (input) =>
      record("unknown", {
        ...input,
        outcome: "unknown",
      }),
    withSpan,
  };
}

export function metricKeyFromName(name: IngestMetricName): IngestMetricKey {
  return metricKeyForName(name);
}
