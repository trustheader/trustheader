import {
  INGEST_METRICS,
  OBSERVABILITY_STACK,
  isOpaqueSubjectKey,
  type IngestOutcome,
  type IngestStage,
} from './telemetry';
import { metricCountQuery } from './queries';

export const DEFAULT_UNKNOWN_SPIKE_THRESHOLD = 0.05;
export const DEFAULT_DLQ_SPIKE_THRESHOLD = 0.01;
export const SPIKE_EVALUATION_RANGE = '5m' as const;
export const SPIKE_FOR_DURATION = '15m' as const;
export const DOMAIN_KEY_TEMPLATE = '${domain_key}' as const;
export const NO_REPORT_RANGE_TEMPLATE = '${established_interval}' as const;

export interface AlertQuery {
  readonly refId: string;
  readonly datasource: 'logs' | 'expression';
  readonly query?: string;
  readonly expression?: string;
}

export interface AlertCondition {
  readonly refId: string;
  readonly operator: 'lt' | 'gt';
  readonly threshold: number;
  readonly unit: 'count' | 'ratio';
}

export interface IngestAlertDefinition {
  readonly stack: typeof OBSERVABILITY_STACK;
  readonly uid: string;
  readonly title: string;
  readonly severity: 'warning' | 'critical';
  readonly for: string;
  readonly noDataState: 'Alerting' | 'OK';
  readonly errorState: 'Error';
  readonly queries: readonly AlertQuery[];
  readonly condition: AlertCondition;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly requiresRuntimeDomainKey?: boolean;
}

function ratioQueries(
  numeratorMetric: (typeof INGEST_METRICS)[keyof typeof INGEST_METRICS]['name'],
  numeratorFilters: {
    readonly stage?: IngestStage;
    readonly outcome?: IngestOutcome;
  },
): readonly AlertQuery[] {
  return [
    {
      refId: 'numerator',
      datasource: 'logs',
      query: metricCountQuery(
        numeratorMetric,
        SPIKE_EVALUATION_RANGE,
        numeratorFilters,
      ),
    },
    {
      refId: 'received',
      datasource: 'logs',
      query: metricCountQuery(
        INGEST_METRICS.received.name,
        SPIKE_EVALUATION_RANGE,
        { stage: 'email' },
      ),
    },
    {
      refId: 'ratio',
      datasource: 'expression',
      expression: '$numerator / max($received, 1)',
    },
  ];
}

export const NO_REPORT_ALERT_TEMPLATE: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: 'dmarc-ingest-no-report',
  title: 'No report for monitored domain',
  severity: 'warning',
  for: '0m',
  noDataState: 'Alerting',
  errorState: 'Error',
  queries: [
    {
      refId: 'received',
      datasource: 'logs',
      query: metricCountQuery(
        INGEST_METRICS.received.name,
        NO_REPORT_RANGE_TEMPLATE,
        { stage: 'email', domainKey: DOMAIN_KEY_TEMPLATE },
      ),
    },
  ],
  condition: { refId: 'received', operator: 'lt', threshold: 1, unit: 'count' },
  labels: { alert_family: 'ingest', alert_kind: 'no-report' },
  annotations: {
    summary:
      'No report arrived for the monitored domain in its established interval.',
    runbook:
      'Inspect the email receipt, queue and storage spans for the same domain key.',
  },
  requiresRuntimeDomainKey: true,
};

export const UNKNOWN_SPIKE_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: 'dmarc-ingest-unknown-spike',
  title: 'Unknown ingest rate spike',
  severity: 'warning',
  for: SPIKE_FOR_DURATION,
  noDataState: 'OK',
  errorState: 'Error',
  queries: ratioQueries(INGEST_METRICS.unknown.name, {
    stage: 'parse',
    outcome: 'unknown',
  }),
  condition: {
    refId: 'ratio',
    operator: 'gt',
    threshold: DEFAULT_UNKNOWN_SPIKE_THRESHOLD,
    unit: 'ratio',
  },
  labels: { alert_family: 'ingest', alert_kind: 'unknown-spike' },
  annotations: {
    summary:
      'Unknown-format reports exceed the configured share of received reports.',
    runbook:
      'Inspect parser stage logs and traces; payload content is intentionally absent.',
  },
};

export const DLQ_SPIKE_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: 'dmarc-ingest-dlq-spike',
  title: 'Ingest dead-letter rate spike',
  severity: 'critical',
  for: SPIKE_FOR_DURATION,
  noDataState: 'OK',
  errorState: 'Error',
  queries: ratioQueries(INGEST_METRICS.failed.name, {
    stage: 'dlq',
    outcome: 'dead-letter',
  }),
  condition: {
    refId: 'ratio',
    operator: 'gt',
    threshold: DEFAULT_DLQ_SPIKE_THRESHOLD,
    unit: 'ratio',
  },
  labels: { alert_family: 'ingest', alert_kind: 'dlq-spike' },
  annotations: {
    summary:
      'Dead-letter messages exceed the configured share of received reports.',
    runbook:
      'Inspect the dead-letter consumer and the correlation-linked processor trace.',
  },
};

export const INGEST_ALERT_DEFINITIONS = Object.freeze([
  NO_REPORT_ALERT_TEMPLATE,
  UNKNOWN_SPIKE_ALERT,
  DLQ_SPIKE_ALERT,
] as const);

function durationForLokiRange(
  intervalSeconds: number,
): `${number}s` | `${number}m` | `${number}h` | `${number}d` {
  if (
    !Number.isSafeInteger(intervalSeconds) ||
    intervalSeconds < 1 ||
    intervalSeconds > 31_536_000
  ) {
    throw new Error(
      'established report interval must be a whole number of seconds from 1 through 31536000',
    );
  }
  if (intervalSeconds % 86_400 === 0) {
    const days = String(intervalSeconds / 86_400) as `${number}`;
    return `${days}d`;
  }
  if (intervalSeconds % 3_600 === 0) {
    const hours = String(intervalSeconds / 3_600) as `${number}`;
    return `${hours}h`;
  }
  if (intervalSeconds % 60 === 0) {
    const minutes = String(intervalSeconds / 60) as `${number}`;
    return `${minutes}m`;
  }
  const seconds = String(intervalSeconds) as `${number}`;
  return `${seconds}s`;
}

export function createNoReportAlert(input: {
  readonly domainKey: string;
  readonly intervalSeconds: number;
}): IngestAlertDefinition {
  if (!isOpaqueSubjectKey(input.domainKey)) {
    throw new Error('no-report alerts require an opaque domain key');
  }
  const range = durationForLokiRange(input.intervalSeconds);
  return {
    ...NO_REPORT_ALERT_TEMPLATE,
    uid: `${NO_REPORT_ALERT_TEMPLATE.uid}-${input.domainKey}`,
    queries: [
      {
        refId: 'received',
        datasource: 'logs',
        query: metricCountQuery(INGEST_METRICS.received.name, range, {
          stage: 'email',
          domainKey: input.domainKey,
        }),
      },
    ],
    labels: {
      ...NO_REPORT_ALERT_TEMPLATE.labels,
      domain_key: input.domainKey,
    },
    annotations: {
      ...NO_REPORT_ALERT_TEMPLATE.annotations,
      summary: `No report arrived for domain key ${input.domainKey} in its established interval.`,
    },
    requiresRuntimeDomainKey: false,
  };
}
