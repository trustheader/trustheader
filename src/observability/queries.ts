import {
  INGEST_METRIC_EVENT,
  INGEST_METRICS,
  WORKER_SCRIPT_NAMES,
  type IngestMetricName,
  type IngestOutcome,
  type IngestStage,
} from "./telemetry";

/** Fallback script selectors for callers that do not supply a deployment scope. */
export const LOKI_STREAM_SELECTORS = Object.freeze({
  ingest: `{service_name=${JSON.stringify(WORKER_SCRIPT_NAMES.ingest)}}`,
  processor: `{service_name=${JSON.stringify(WORKER_SCRIPT_NAMES.processor)}}`,
  app: `{service_name=${JSON.stringify(WORKER_SCRIPT_NAMES.app)}}`,
  public: `{service_name=${JSON.stringify(WORKER_SCRIPT_NAMES.public)}}`,
} as const);

export const TEMPO_WORKER_QUERIES = Object.freeze({
  ingest: `{ resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.ingest)} }`,
  processor: `{ resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.processor)} }`,
  app: `{ resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.app)} }`,
  public: `{ resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.public)} }`,
} as const);

export type QueryRange =
  | "$__interval"
  | "$__range"
  | "${established_interval}"
  | `${number}s`
  | `${number}m`
  | `${number}h`
  | `${number}d`;

export interface MetricQueryFilters {
  readonly stage?: IngestStage;
  readonly outcome?: IngestOutcome;
  readonly domainKey?: string;
  readonly reporterKey?: string;
  readonly worker?: "ingest" | "processor";
  readonly streamSelector?: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function filterParts(filters: MetricQueryFilters): readonly string[] {
  return [
    ...(filters.stage === undefined ? [] : [`stage=${quoted(filters.stage)}`]),
    ...(filters.outcome === undefined ? [] : [`outcome=${quoted(filters.outcome)}`]),
    ...(filters.domainKey === undefined ? [] : [`domain_key=${quoted(filters.domainKey)}`]),
    ...(filters.reporterKey === undefined ? [] : [`reporter_key=${quoted(filters.reporterKey)}`]),
  ];
}

export function metricLogPipeline(
  metricName: IngestMetricName,
  filters: MetricQueryFilters = {},
): string {
  const worker =
    filters.worker ?? (metricName === INGEST_METRICS.received.name ? "ingest" : "processor");
  const filtersText = filterParts(filters)
    .map((filter) => ` | ${filter}`)
    .join("");
  const stream = filters.streamSelector ?? LOKI_STREAM_SELECTORS[worker];
  return `${stream} | json | event=${quoted(INGEST_METRIC_EVENT)} | metric_name=${quoted(metricName)}${filtersText}`;
}

export function metricNamesLogPipeline(
  metricNames: readonly IngestMetricName[],
  worker: "ingest" | "processor" = "processor",
  streamSelector: string = LOKI_STREAM_SELECTORS[worker],
): string {
  if (metricNames.length === 0) {
    throw new Error("metric log pipeline requires at least one metric name");
  }
  const names = [...new Set(metricNames)];
  const pattern = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  return `${streamSelector} | json | event=${quoted(INGEST_METRIC_EVENT)} | metric_name=~${quoted(`^(?:${pattern})$`)}`;
}

export function metricCountQuery(
  metricName: IngestMetricName,
  range: QueryRange,
  filters: MetricQueryFilters = {},
): string {
  return `sum(count_over_time(${metricLogPipeline(metricName, filters)} [${range}]))`;
}

export function groupedMetricCountQuery(
  metricName: IngestMetricName,
  groupBy: "domain_key" | "reporter_key" | "stage" | "outcome",
  range: QueryRange,
  filters: MetricQueryFilters = {},
): string {
  return `sum by (${groupBy}) (count_over_time(${metricLogPipeline(metricName, filters)} [${range}]))`;
}

export function allIngestMetricNames(): readonly IngestMetricName[] {
  return Object.values(INGEST_METRICS).map((definition) => definition.name);
}
