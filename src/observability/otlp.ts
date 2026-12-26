import { untracedFetch } from "../shared/fetcher";
import {
  type ClientSpanRecord,
  instrumentEnvironment,
  RequestTracer,
  runWithTracer,
} from "./client-spans";
import { SEMCONV_ATTRIBUTE_VALUES, SEMCONV_ATTRIBUTES, SEMCONV_METRICS } from "./semconv.generated";

/**
 * Direct OTLP export deliberately has no module-scoped event buffer. A Worker
 * isolate can serve unrelated tenants, so cross-request buffering would both
 * leak request state and make its memory/cost unbounded. Callers hand one
 * request-local batch to `schedule`; it is capped before any network call and
 * always settles inside `waitUntil`.
 */
export const OTLP_MAX_EVENTS_PER_BATCH = 32;
export const OTLP_MAX_PAYLOAD_BYTES = 64 * 1024;
export const OTLP_LOG_TRACE_SAMPLE_RATE = 0.1;
export const OTLP_EXPORT_TIMEOUT_MS = 5_000;

const OTLP_SCOPE_NAME = "dmarc-reporties.direct-otlp";
const OTLP_SCOPE_VERSION = "1.0.0";
const OTLP_METRIC_OPERATION_COUNT = SEMCONV_METRICS.dmarcWorkerOperations.name;
const OTLP_METRIC_OPERATION_DURATION = SEMCONV_METRICS.dmarcWorkerOperationDuration.name;
const DEPLOYMENT_RUN_ID_PATTERN = /^[1-9][0-9]{0,19}\.[1-9][0-9]{0,9}$/u;
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type OtlpWorker =
  (typeof SEMCONV_ATTRIBUTE_VALUES.dmarcWorker)[keyof typeof SEMCONV_ATTRIBUTE_VALUES.dmarcWorker];
export type OtlpOperation =
  (typeof SEMCONV_ATTRIBUTE_VALUES.dmarcOperation)[keyof typeof SEMCONV_ATTRIBUTE_VALUES.dmarcOperation];
export type OtlpOutcome =
  (typeof SEMCONV_ATTRIBUTE_VALUES.dmarcOutcome)[keyof typeof SEMCONV_ATTRIBUTE_VALUES.dmarcOutcome];

export interface OtlpOperationEvent {
  readonly worker: OtlpWorker;
  readonly operation: OtlpOperation;
  readonly outcome: OtlpOutcome;
  readonly correlationId: string;
  readonly startedAt: Date;
  readonly endedAt: Date;
  readonly httpMethod?: string;
  readonly httpStatus?: number;
  /**
   * The request's own trace identity and the CLIENT spans recorded under it.
   * Absent for events that were not produced by `observeDirectOtlp`.
   */
  readonly trace?: {
    readonly traceId: string;
    readonly spanId: string;
    readonly clientSpans: readonly ClientSpanRecord[];
  };
}

export interface OtlpExportEnvironment {
  /** Existing deployed service identity; absent or blank keeps the Worker fallback. */
  readonly TELEMETRY_SERVICE_NAME?: string;
  readonly OTLP_EXPORT_ENDPOINT?: string;
  readonly OTLP_EXPORT_AUTHORIZATION_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly OTLP_EXPORT_AUTHORIZATION?: string;
  readonly OTLP_DEPLOYMENT_RUN_ID?: string;
  /**
   * Set by the deploy-time config resolver: "production" or "test". Emitted as
   * the deployment.environment.name resource attribute; anything else is
   * dropped rather than invented.
   */
  readonly DEPLOYMENT_ENVIRONMENT_NAME?: string;
}

export interface OtlpWaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface DirectOtlpExporter {
  readonly enabled: boolean;
  schedule(context: OtlpWaitUntilContext, events: readonly OtlpOperationEvent[]): void;
}

type OtlpFetcher = (input: string, init: RequestInit) => Promise<Pick<Response, "ok">>;

export interface DirectOtlpExporterOptions {
  readonly fetcher?: OtlpFetcher;
  /** A test seam; production sampling uses Worker Web Crypto. */
  readonly sample?: () => boolean;
  /** A test seam; production IDs use Worker Web Crypto. */
  readonly randomBytes?: (length: number) => Uint8Array;
}

interface OtlpExportConfiguration {
  readonly authorization?: string;
  readonly authorizationStore?: Pick<SecretsStoreSecret, "get">;
  readonly deploymentRunId: string;
  readonly serviceName?: string;
  readonly environmentName?: TelemetryEnvironmentName;
  readonly logsUrl: string;
  readonly metricsUrl: string;
  readonly tracesUrl: string;
}

interface OtlpAttribute {
  readonly key: string;
  readonly value: { readonly stringValue?: string; readonly intValue?: string };
}

export type TelemetryEnvironmentName = "production" | "test";

function telemetryEnvironmentName(value: string | undefined): TelemetryEnvironmentName | undefined {
  const normalized = value?.trim();
  return normalized === "production" || normalized === "test" ? normalized : undefined;
}

function configuredExporter(env: OtlpExportEnvironment): OtlpExportConfiguration | undefined {
  const endpoint = env.OTLP_EXPORT_ENDPOINT?.trim();
  const authorization = env.OTLP_EXPORT_AUTHORIZATION?.trim();
  const authorizationStore = env.OTLP_EXPORT_AUTHORIZATION_STORE;
  const deploymentRunId = env.OTLP_DEPLOYMENT_RUN_ID?.trim();
  const serviceName = env.TELEMETRY_SERVICE_NAME?.trim();
  const environmentName = telemetryEnvironmentName(env.DEPLOYMENT_ENVIRONMENT_NAME);
  if (
    endpoint === undefined ||
    endpoint === "" ||
    (authorizationStore === undefined && (authorization === undefined || authorization === "")) ||
    deploymentRunId === undefined ||
    !DEPLOYMENT_RUN_ID_PATTERN.test(deploymentRunId)
  ) {
    return undefined;
  }

  try {
    const base = new URL(endpoint);
    if (
      base.protocol !== "https:" ||
      base.username !== "" ||
      base.password !== "" ||
      base.search !== "" ||
      base.hash !== ""
    ) {
      return undefined;
    }
    if (!base.pathname.endsWith("/")) base.pathname = `${base.pathname}/`;
    return {
      ...(authorization === undefined || authorization === "" ? {} : { authorization }),
      ...(authorizationStore === undefined ? {} : { authorizationStore }),
      deploymentRunId,
      ...(serviceName === undefined || serviceName === "" ? {} : { serviceName }),
      ...(environmentName === undefined ? {} : { environmentName }),
      logsUrl: new URL("v1/logs", base).toString(),
      tracesUrl: new URL("v1/traces", base).toString(),
      metricsUrl: new URL("v1/metrics", base).toString(),
    };
  } catch {
    return undefined;
  }
}

async function resolveAuthorization(
  configuration: OtlpExportConfiguration,
): Promise<string | undefined> {
  try {
    const authorization =
      configuration.authorizationStore === undefined
        ? configuration.authorization
        : await configuration.authorizationStore.get();
    const trimmed = authorization?.trim();
    return trimmed === undefined || trimmed === "" ? undefined : trimmed;
  } catch {
    // A configured Store is authoritative. Its failure disables only this
    // telemetry batch and must never expose or fall back to a direct secret.
    return undefined;
  }
}

function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function defaultSample(): boolean {
  const bytes = defaultRandomBytes(4);
  const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  return value / 2 ** 32 < OTLP_LOG_TRACE_SAMPLE_RATE;
}

function hexadecimal(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function timestampNanoseconds(value: Date): string {
  return String(BigInt(value.getTime()) * 1_000_000n);
}

function fallbackServiceName(worker: OtlpWorker): string {
  if (worker === "report_auth_dns") return "dmarc-reporties-report-authorization-dns";
  if (worker === "smtp_probe") return "dmarc-reporties-smtp-probe";
  return `dmarc-reporties-${worker}`;
}

function resource(
  worker: OtlpWorker,
  configuration: Pick<
    OtlpExportConfiguration,
    "deploymentRunId" | "environmentName" | "serviceName"
  >,
): {
  readonly attributes: readonly OtlpAttribute[];
} {
  return {
    attributes: [
      {
        key: SEMCONV_ATTRIBUTES.serviceName,
        value: { stringValue: configuration.serviceName ?? fallbackServiceName(worker) },
      },
      { key: SEMCONV_ATTRIBUTES.serviceNamespace, value: { stringValue: "dmarc-reporties" } },
      ...(configuration.environmentName === undefined
        ? []
        : [
            {
              key: SEMCONV_ATTRIBUTES.deploymentEnvironmentName,
              value: { stringValue: configuration.environmentName },
            },
          ]),
      { key: SEMCONV_ATTRIBUTES.cloudProvider, value: { stringValue: "cloudflare" } },
      {
        key: SEMCONV_ATTRIBUTES.telemetryExportMode,
        value: { stringValue: SEMCONV_ATTRIBUTE_VALUES.telemetryExportMode.direct },
      },
      {
        key: SEMCONV_ATTRIBUTES.dmarcDeploymentRunId,
        value: { stringValue: configuration.deploymentRunId },
      },
    ],
  };
}

function scope(): { readonly name: string; readonly version: string } {
  return { name: OTLP_SCOPE_NAME, version: OTLP_SCOPE_VERSION };
}

function boundedHttpMethod(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toUpperCase();
  return /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/u.test(normalized) ? normalized : undefined;
}

function boundedHttpStatus(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function attributes(event: OtlpOperationEvent): readonly OtlpAttribute[] {
  const method = boundedHttpMethod(event.httpMethod);
  const status = boundedHttpStatus(event.httpStatus);
  return [
    { key: SEMCONV_ATTRIBUTES.dmarcWorker, value: { stringValue: event.worker } },
    { key: SEMCONV_ATTRIBUTES.dmarcOperation, value: { stringValue: event.operation } },
    { key: SEMCONV_ATTRIBUTES.dmarcOutcome, value: { stringValue: event.outcome } },
    {
      key: SEMCONV_ATTRIBUTES.dmarcCorrelationId,
      value: { stringValue: event.correlationId },
    },
    ...(method === undefined
      ? []
      : [{ key: SEMCONV_ATTRIBUTES.httpRequestMethod, value: { stringValue: method } }]),
    ...(status === undefined
      ? []
      : [
          {
            key: SEMCONV_ATTRIBUTES.httpResponseStatusCode,
            value: { intValue: String(status) },
          },
        ]),
  ];
}

/**
 * Metric dimensions are deliberately narrower than log/span attributes. A
 * correlation ID is useful for following one operation through logs and
 * traces, but it must never define a metric series. The remaining dimensions
 * are all closed unions or explicitly bounded values.
 */
function metricAttributes(event: OtlpOperationEvent): readonly OtlpAttribute[] {
  return attributes(event).filter(({ key }) => key !== SEMCONV_ATTRIBUTES.dmarcCorrelationId);
}

interface OtlpMetricGroup {
  readonly attributes: readonly OtlpAttribute[];
  readonly events: readonly OtlpOperationEvent[];
}

function metricGroups(events: readonly OtlpOperationEvent[]): readonly OtlpMetricGroup[] {
  const groups = new Map<
    string,
    { attributes: readonly OtlpAttribute[]; events: OtlpOperationEvent[] }
  >();
  for (const event of events) {
    const attributesForMetric = metricAttributes(event);
    const key = JSON.stringify(attributesForMetric);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { attributes: attributesForMetric, events: [event] });
    } else {
      group.events.push(event);
    }
  }
  return [...groups.values()];
}

function earliestStart(events: readonly OtlpOperationEvent[]): Date {
  return events.reduce(
    (earliest, event) => (event.startedAt < earliest ? event.startedAt : earliest),
    events[0]?.startedAt ?? new Date(0),
  );
}

function latestEnd(events: readonly OtlpOperationEvent[]): Date {
  return events.reduce(
    (latest, event) => (event.endedAt > latest ? event.endedAt : latest),
    events[0]?.endedAt ?? new Date(0),
  );
}

function selectedEvents(events: readonly OtlpOperationEvent[]): readonly OtlpOperationEvent[] {
  return events.slice(0, OTLP_MAX_EVENTS_PER_BATCH).map((event) => ({
    ...event,
    correlationId:
      ULID_PATTERN.test(event.correlationId) || UUID_PATTERN.test(event.correlationId)
        ? event.correlationId
        : crypto.randomUUID(),
  }));
}

function boundedJson<T>(
  events: readonly OtlpOperationEvent[],
  build: (events: readonly OtlpOperationEvent[]) => T,
): string | undefined {
  let current = events;
  while (current.length > 0) {
    const encoded = JSON.stringify(build(current));
    if (encoded.length <= OTLP_MAX_PAYLOAD_BYTES) return encoded;
    current = current.slice(0, -1);
  }
  return undefined;
}

/**
 * Trims CLIENT spans before it ever drops a SERVER/INTERNAL span: the request
 * span is the useful one, the children are best effort.
 */
function boundedTraces(
  events: readonly OtlpOperationEvent[],
  build: (events: readonly OtlpOperationEvent[], maxClientSpans: number) => object,
): string | undefined {
  if (events.length === 0) return undefined;
  for (const cap of [Number.POSITIVE_INFINITY, 48, 24, 12, 6]) {
    const encoded = JSON.stringify(build(events, cap));
    if (encoded.length <= OTLP_MAX_PAYLOAD_BYTES) return encoded;
  }
  return boundedJson(events, (batch) => build(batch, 0));
}

function logsPayload(
  events: readonly OtlpOperationEvent[],
  configuration: OtlpExportConfiguration,
): object {
  const worker = events[0]?.worker;
  if (worker === undefined) return { resourceLogs: [] };
  return {
    resourceLogs: [
      {
        resource: resource(worker, configuration),
        scopeLogs: [
          {
            scope: scope(),
            logRecords: events.map((event) => ({
              timeUnixNano: timestampNanoseconds(event.endedAt),
              severityNumber: event.outcome === "success" ? 9 : 17,
              severityText: event.outcome === "success" ? "INFO" : "ERROR",
              body: {
                stringValue:
                  event.outcome === "success"
                    ? "worker operation completed"
                    : "worker operation failed",
              },
              attributes: attributes(event),
            })),
          },
        ],
      },
    ],
  };
}

function clientSpanAttributes(span: ClientSpanRecord): readonly OtlpAttribute[] {
  return Object.entries(span.attributes).map(([key, value]) => ({
    key,
    value:
      typeof value === "string"
        ? { stringValue: value }
        : typeof value === "number"
          ? { intValue: String(Math.trunc(value)) }
          : { stringValue: String(value) },
  }));
}

function tracesPayload(
  events: readonly OtlpOperationEvent[],
  randomBytes: (length: number) => Uint8Array,
  configuration: OtlpExportConfiguration,
  maxClientSpans: number = Number.POSITIVE_INFINITY,
): object {
  const worker = events[0]?.worker;
  if (worker === undefined) return { resourceSpans: [] };
  return {
    resourceSpans: [
      {
        resource: resource(worker, configuration),
        scopeSpans: [
          {
            scope: scope(),
            spans: events.flatMap((event) => {
              const traceId = event.trace?.traceId ?? hexadecimal(randomBytes(16));
              const spanId = event.trace?.spanId ?? hexadecimal(randomBytes(8));
              return [
                {
                  traceId,
                  spanId,
                  name: event.operation,
                  kind: event.operation === "fetch" ? "SPAN_KIND_SERVER" : "SPAN_KIND_INTERNAL",
                  startTimeUnixNano: timestampNanoseconds(event.startedAt),
                  endTimeUnixNano: timestampNanoseconds(event.endedAt),
                  attributes: attributes(event),
                  status: {
                    code: event.outcome === "success" ? "STATUS_CODE_OK" : "STATUS_CODE_ERROR",
                  },
                },
                ...(event.trace?.clientSpans ?? []).slice(0, maxClientSpans).map((span) => ({
                  traceId,
                  spanId: span.spanId,
                  parentSpanId: spanId,
                  name: span.name,
                  kind: "SPAN_KIND_CLIENT",
                  startTimeUnixNano: timestampNanoseconds(new Date(span.startMs)),
                  endTimeUnixNano: timestampNanoseconds(new Date(span.endMs)),
                  attributes: clientSpanAttributes(span),
                  status:
                    span.error === undefined
                      ? { code: "STATUS_CODE_OK" }
                      : { code: "STATUS_CODE_ERROR", message: span.error },
                })),
              ];
            }),
          },
        ],
      },
    ],
  };
}

function metricsPayload(
  events: readonly OtlpOperationEvent[],
  configuration: OtlpExportConfiguration,
): object {
  const worker = events[0]?.worker;
  if (worker === undefined) return { resourceMetrics: [] };
  const groups = metricGroups(events);
  return {
    resourceMetrics: [
      {
        resource: resource(worker, configuration),
        scopeMetrics: [
          {
            scope: scope(),
            metrics: [
              {
                name: OTLP_METRIC_OPERATION_COUNT,
                unit: SEMCONV_METRICS.dmarcWorkerOperations.unit,
                sum: {
                  dataPoints: groups.map((group) => ({
                    attributes: group.attributes,
                    startTimeUnixNano: timestampNanoseconds(earliestStart(group.events)),
                    timeUnixNano: timestampNanoseconds(latestEnd(group.events)),
                    asInt: String(group.events.length),
                  })),
                  aggregationTemporality: 2,
                  isMonotonic: true,
                },
              },
              {
                name: OTLP_METRIC_OPERATION_DURATION,
                unit: SEMCONV_METRICS.dmarcWorkerOperationDuration.unit,
                gauge: {
                  dataPoints: events.map((event) => ({
                    attributes: metricAttributes(event),
                    timeUnixNano: timestampNanoseconds(event.endedAt),
                    asDouble: Math.max(0, event.endedAt.getTime() - event.startedAt.getTime()),
                  })),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

async function post(
  fetcher: OtlpFetcher,
  url: string,
  authorization: string,
  body: string,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = fetcher(url, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
      },
      body,
      signal: controller.signal,
    });
    // Keep a rejection handler attached if the timeout wins the race first.
    void request.catch(() => undefined);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new DOMException("OTLP export timed out", "TimeoutError");
        controller.abort(reason);
        reject(reason);
      }, OTLP_EXPORT_TIMEOUT_MS);
    });
    await Promise.race([request, timeout]);
  } catch {
    // Direct export is optional telemetry. A collector outage or timeout is
    // never a request-path error, and logging here would recursively emit.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createDirectOtlpExporter(
  environment: OtlpExportEnvironment,
  options: DirectOtlpExporterOptions = {},
): DirectOtlpExporter {
  const configuration = configuredExporter(environment);
  if (configuration === undefined) {
    return { enabled: false, schedule: () => undefined };
  }

  // The exporter must never trace itself, so it bypasses the traced fetch.
  const fetcher = options.fetcher ?? untracedFetch;
  const sample = options.sample ?? defaultSample;
  const randomBytes = options.randomBytes ?? defaultRandomBytes;

  return {
    enabled: true,
    schedule(context, input): void {
      try {
        const events = selectedEvents(input);
        if (events.length === 0) return;
        const sampled = events.filter(() => sample());
        const logs = boundedJson(sampled, (batch) => logsPayload(batch, configuration));
        const traces = boundedTraces(sampled, (batch, maxClientSpans) =>
          tracesPayload(batch, randomBytes, configuration, maxClientSpans),
        );
        const metrics = boundedJson(events, (batch) => metricsPayload(batch, configuration));
        const exportWork = (async (): Promise<void> => {
          const authorization = await resolveAuthorization(configuration);
          if (authorization === undefined) return;
          await Promise.all([
            ...(logs === undefined
              ? []
              : [post(fetcher, configuration.logsUrl, authorization, logs)]),
            ...(traces === undefined
              ? []
              : [post(fetcher, configuration.tracesUrl, authorization, traces)]),
            ...(metrics === undefined
              ? []
              : [post(fetcher, configuration.metricsUrl, authorization, metrics)]),
          ]);
        })();
        context.waitUntil(exportWork);
      } catch {
        // Payload construction, a non-standard execution context, and export
        // registration are all optional telemetry work. None may turn into an
        // application-path error.
      }
    },
  };
}

export async function observeDirectOtlp<E extends OtlpExportEnvironment, T>(
  input: Omit<OtlpOperationEvent, "outcome" | "startedAt" | "endedAt" | "trace"> & {
    readonly environment: E;
    readonly context: OtlpWaitUntilContext;
    readonly now?: () => Date;
    readonly exporterOptions?: DirectOtlpExporterOptions;
  },
  /**
   * Receives the Worker environment to use for the operation. When export is
   * enabled it is a view whose D1, KV and Durable Object bindings record
   * CLIENT spans, and outbound `defaultFetch` calls record them too.
   */
  operation: (environment: E) => T | Promise<T>,
): Promise<T> {
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  const exporter = createDirectOtlpExporter(input.environment, input.exporterOptions);
  const { context, environment, exporterOptions, now: _now, ...event } = input;
  void _now;
  const tracer = exporter.enabled
    ? new RequestTracer(exporterOptions?.randomBytes ?? defaultRandomBytes)
    : undefined;
  const finish = (outcome: OtlpOutcome, result?: unknown): void => {
    const snapshot = tracer?.snapshot();
    exporter.schedule(context, [
      {
        ...event,
        startedAt,
        endedAt: now(),
        outcome,
        ...(event.httpStatus === undefined && result instanceof Response
          ? { httpStatus: result.status }
          : {}),
        ...(snapshot === undefined
          ? {}
          : {
              trace: {
                traceId: snapshot.traceId,
                spanId: snapshot.rootSpanId,
                clientSpans: snapshot.clientSpans,
              },
            }),
      },
    ]);
  };
  try {
    const result =
      tracer === undefined
        ? await operation(environment)
        : await runWithTracer(tracer, () => operation(instrumentEnvironment(environment, tracer)));
    finish("success", result);
    return result;
  } catch (error) {
    finish("error");
    throw error;
  }
}
