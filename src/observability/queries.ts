import {
  INGEST_METRIC_EVENT,
  INGEST_METRICS,
  TELEMETRY_SERVICE_NAME,
  type IngestMetricName,
  type IngestOutcome,
  type IngestStage,
} from './telemetry';

/** Loki requires at least one positive stream-label matcher. */
export const LOKI_STREAM_SELECTOR = `{service_name=${JSON.stringify(
  TELEMETRY_SERVICE_NAME,
)}}` as const;

export type QueryRange =
  | '$__interval'
  | '$__range'
  | '${established_interval}'
  | `${number}s`
  | `${number}m`
  | `${number}h`
  | `${number}d`;

export interface MetricQueryFilters {
  readonly stage?: IngestStage;
  readonly outcome?: IngestOutcome;
  readonly domainKey?: string;
  readonly reporterKey?: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function filterParts(filters: MetricQueryFilters): readonly string[] {
  return [
    ...(filters.stage === undefined ? [] : [`stage=${quoted(filters.stage)}`]),
    ...(filters.outcome === undefined
      ? []
      : [`outcome=${quoted(filters.outcome)}`]),
    ...(filters.domainKey === undefined
      ? []
      : [`domain_key=${quoted(filters.domainKey)}`]),
    ...(filters.reporterKey === undefined
      ? []
      : [`reporter_key=${quoted(filters.reporterKey)}`]),
  ];
}

export function metricLogPipeline(
  metricName: IngestMetricName,
  filters: MetricQueryFilters = {},
): string {
  const filtersText = filterParts(filters)
    .map((filter) => ` | ${filter}`)
    .join('');
  return `${LOKI_STREAM_SELECTOR} | json | service_name=${quoted(TELEMETRY_SERVICE_NAME)} | event=${quoted(INGEST_METRIC_EVENT)} | metric_name=${quoted(metricName)}${filtersText}`;
}

export function metricNamesLogPipeline(
  metricNames: readonly IngestMetricName[],
): string {
  if (metricNames.length === 0) {
    throw new Error('metric log pipeline requires at least one metric name');
  }
  const names = [...new Set(metricNames)];
  const pattern = names
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('|');
  return `${LOKI_STREAM_SELECTOR} | json | service_name=${quoted(TELEMETRY_SERVICE_NAME)} | event=${quoted(INGEST_METRIC_EVENT)} | metric_name=~${quoted(`^(?:${pattern})$`)}`;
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
  groupBy: 'domain_key' | 'reporter_key' | 'stage' | 'outcome',
  range: QueryRange,
  filters: MetricQueryFilters = {},
): string {
  return `sum by (${groupBy}) (count_over_time(${metricLogPipeline(metricName, filters)} [${range}]))`;
}

export function allIngestMetricNames(): readonly IngestMetricName[] {
  return Object.values(INGEST_METRICS).map((definition) => definition.name);
}
