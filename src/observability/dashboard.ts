import {
  INGEST_METRIC_EVENT,
  INGEST_METRICS,
  INGEST_SPANS,
  OBSERVABILITY_STACK,
  WORKER_SCRIPT_NAMES,
} from './telemetry';
import {
  groupedMetricCountQuery,
  metricCountQuery,
  metricNamesLogPipeline,
} from './queries';

export const GRAFANA_DATASOURCE_REFS = {
  logs: 'grafanacloud-logs',
  traces: 'grafanacloud-traces',
} as const;

export type DashboardPanelType = 'stat' | 'timeseries' | 'table' | 'logs';

export interface DiagnosticsPanel {
  readonly id: number;
  readonly title: string;
  readonly type: DashboardPanelType;
  readonly datasource: keyof typeof GRAFANA_DATASOURCE_REFS;
  readonly query: string;
  readonly unit?: '{report}' | 'percentunit' | 'none';
  readonly description: string;
}

export interface DiagnosticsDashboardDefinition {
  readonly stack: typeof OBSERVABILITY_STACK;
  readonly uid: 'dmarc-ingest-diagnostics';
  readonly title: 'Ingest diagnostics';
  readonly folderUid: null;
  readonly datasourceRefs: typeof GRAFANA_DATASOURCE_REFS;
  readonly time: { readonly from: 'now-30d'; readonly to: 'now' };
  readonly panels: readonly DiagnosticsPanel[];
}

const telemetryScripts = `${WORKER_SCRIPT_NAMES.ingest}|${WORKER_SCRIPT_NAMES.processor}`;

function pipelineMetricQuery(
  range: '$__interval' | '$__range',
  subject?: 'reporter_key' | 'domain_key',
): string {
  const groups =
    subject === undefined ? 'metric_name' : `metric_name, ${subject}`;
  return `sum by (${groups}) (count_over_time({service_name=~${JSON.stringify(telemetryScripts)}} | json | event=${JSON.stringify(INGEST_METRIC_EVENT)} [${range}]))`;
}

export const INGEST_DIAGNOSTICS_DASHBOARD: DiagnosticsDashboardDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: 'dmarc-ingest-diagnostics',
  title: 'Ingest diagnostics',
  // Folder placement is account state, not frozen by the repository contract.
  // The root integration pass must resolve the m7kni folder before publishing.
  folderUid: null,
  datasourceRefs: GRAFANA_DATASOURCE_REFS,
  time: { from: 'now-30d', to: 'now' },
  panels: [
    {
      id: 1,
      title: 'Reports received',
      type: 'stat',
      datasource: 'logs',
      query: metricCountQuery(INGEST_METRICS.received.name, '$__range'),
      unit: '{report}',
      description: 'All reports accepted at the email receipt boundary.',
    },
    {
      id: 2,
      title: 'Reports parsed',
      type: 'stat',
      datasource: 'logs',
      query: metricCountQuery(INGEST_METRICS.parsed.name, '$__range'),
      unit: '{report}',
      description: 'Reports successfully parsed by the queue consumer.',
    },
    {
      id: 3,
      title: 'Unknown format',
      type: 'stat',
      datasource: 'logs',
      query: metricCountQuery(INGEST_METRICS.unknown.name, '$__range'),
      unit: '{report}',
      description: 'Unknown or unclassified reports; empty is healthy.',
    },
    {
      id: 4,
      title: 'Failed reports',
      type: 'stat',
      datasource: 'logs',
      query: metricCountQuery(INGEST_METRICS.failed.name, '$__range'),
      unit: '{report}',
      description: 'Final processing failures, including dead-letter records.',
    },
    {
      id: 5,
      title: 'Reports deduped',
      type: 'stat',
      datasource: 'logs',
      query: metricCountQuery(INGEST_METRICS.deduped.name, '$__range'),
      unit: '{report}',
      description:
        'Reports already stored and safely acknowledged as duplicates.',
    },
    {
      id: 6,
      title: 'Pipeline throughput',
      type: 'timeseries',
      datasource: 'logs',
      query: pipelineMetricQuery('$__interval'),
      unit: '{report}',
      description: 'The five bounded ingest counters over time.',
    },
    {
      id: 7,
      title: 'Failures by category',
      type: 'timeseries',
      datasource: 'logs',
      query: groupedMetricCountQuery(
        INGEST_METRICS.failed.name,
        'stage',
        '$__interval',
      ),
      unit: '{report}',
      description: 'Final failures split by the bounded processing stage.',
    },
    {
      id: 8,
      title: 'Throughput by reporter key',
      type: 'table',
      datasource: 'logs',
      query: pipelineMetricQuery('$__range', 'reporter_key'),
      unit: '{report}',
      description:
        'All five counters by a stable pseudonymous envelope-sender key; source addresses are never emitted.',
    },
    {
      id: 9,
      title: 'Throughput by domain key',
      type: 'table',
      datasource: 'logs',
      query: pipelineMetricQuery('$__range', 'domain_key'),
      unit: '{report}',
      description:
        'All five counters by the report-recipient key that maps to one monitored-domain ingest identity.',
    },
    {
      id: 10,
      title: 'Receipt-to-storage traces',
      type: 'table',
      datasource: 'traces',
      query: `{ (resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.ingest)} || resource.service.name = ${JSON.stringify(WORKER_SCRIPT_NAMES.processor)}) && span.ingest.correlation_id != nil && (name = ${JSON.stringify(INGEST_SPANS.emailReceipt)} || name = ${JSON.stringify(INGEST_SPANS.queuePublish)} || name = ${JSON.stringify(INGEST_SPANS.queueProcess)}) }`,
      unit: 'none',
      description:
        'TraceQL lookup for the same opaque correlation ID across email receipt, queue publish and queue-consumer spans.',
    },
    {
      id: 11,
      title: 'Recent ingest events',
      type: 'logs',
      datasource: 'logs',
      query: metricNamesLogPipeline([
        INGEST_METRICS.failed.name,
        INGEST_METRICS.unknown.name,
      ]),
      unit: 'none',
      description: 'Recent failed and unknown events with bounded fields only.',
    },
  ],
};
