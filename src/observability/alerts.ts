import { TERMINAL_DLQ_FAILURE_EVENT } from "./dead-letter";
import { LOKI_STREAM_SELECTORS, metricCountQuery } from "./queries";
import {
  INGEST_METRICS,
  type IngestOutcome,
  type IngestStage,
  isOpaqueSubjectKey,
  OBSERVABILITY_STACK,
} from "./telemetry";

export const DEFAULT_UNKNOWN_SPIKE_THRESHOLD = 0.05;
export const DEFAULT_DLQ_SPIKE_THRESHOLD = 0.01;
export const SPIKE_EVALUATION_RANGE = "5m" as const;
export const SPIKE_FOR_DURATION = "15m" as const;
export const DURABLE_INBOX_CAPACITY_SHED_EVENT = "durable-inbox-capacity-shed" as const;
export const REPORT_DETAIL_RETENTION_BACKLOG_EVENT = "report-detail-retention-backlog" as const;
export const PRE_RESOLUTION_RETENTION_BACKLOG_EVENT = "pre-resolution-retention-backlog" as const;
export const RETENTION_BACKLOG_EVALUATION_RANGE = "48h" as const;
export const DOMAIN_KEY_TEMPLATE = "${domain_key}" as const;
export const NO_REPORT_RANGE_TEMPLATE = "${established_interval}" as const;
export interface AlertQuery {
  readonly refId: string;
  readonly datasource: "logs" | "expression";
  readonly query?: string;
  readonly expression?: string;
}

export interface AlertCondition {
  readonly refId: string;
  readonly operator: "lt" | "gt";
  readonly threshold: number;
  readonly unit: "count" | "ratio";
}

export interface IngestAlertDefinition {
  readonly stack: typeof OBSERVABILITY_STACK;
  readonly uid: string;
  readonly title: string;
  readonly severity: "warning" | "critical";
  readonly for: string;
  readonly noDataState: "Alerting" | "OK";
  readonly errorState: "Error";
  readonly queries: readonly AlertQuery[];
  readonly condition: AlertCondition;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly requiresRuntimeDomainKey?: boolean;
}

function ratioQueries(
  numeratorMetric: (typeof INGEST_METRICS)[keyof typeof INGEST_METRICS]["name"],
  numeratorFilters: {
    readonly stage?: IngestStage;
    readonly outcome?: IngestOutcome;
  },
): readonly AlertQuery[] {
  return [
    {
      refId: "numerator",
      datasource: "logs",
      query: `${metricCountQuery(numeratorMetric, SPIKE_EVALUATION_RANGE, numeratorFilters)} or vector(0)`,
    },
    {
      refId: "received",
      datasource: "logs",
      query: `${metricCountQuery(INGEST_METRICS.received.name, SPIKE_EVALUATION_RANGE, { stage: "email" })} or vector(0)`,
    },
    {
      refId: "ratio",
      datasource: "expression",
      // Counts are non-negative integers. Grafana Math has no scalar max function.
      expression: "$numerator / ($received + ($received == 0))",
    },
  ];
}

/** @deprecated Retired. This template must not be provisioned; D1 owns per-domain no-report. */
export const NO_REPORT_ALERT_TEMPLATE: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-no-report",
  title: "No report for monitored domain",
  severity: "warning",
  for: "0m",
  noDataState: "Alerting",
  errorState: "Error",
  queries: [
    {
      refId: "received",
      datasource: "logs",
      query: metricCountQuery(INGEST_METRICS.received.name, NO_REPORT_RANGE_TEMPLATE, {
        stage: "email",
        domainKey: DOMAIN_KEY_TEMPLATE,
      }),
    },
  ],
  condition: { refId: "received", operator: "lt", threshold: 1, unit: "count" },
  labels: { alert_family: "ingest", alert_kind: "no-report" },
  annotations: {
    summary: "No report arrived for the monitored domain in its established interval.",
    runbook: "Inspect the email receipt, queue and storage spans for the same domain key.",
  },
  requiresRuntimeDomainKey: true,
};

export const UNKNOWN_SPIKE_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-unknown-spike",
  title: "Unknown ingest rate spike",
  severity: "warning",
  for: SPIKE_FOR_DURATION,
  noDataState: "OK",
  errorState: "Error",
  queries: ratioQueries(INGEST_METRICS.unknown.name, {
    stage: "parse",
    outcome: "unknown",
  }),
  condition: {
    refId: "ratio",
    operator: "gt",
    threshold: DEFAULT_UNKNOWN_SPIKE_THRESHOLD,
    unit: "ratio",
  },
  labels: { alert_family: "ingest", alert_kind: "unknown-spike" },
  annotations: {
    summary: "Unknown-format reports exceed the configured share of received reports.",
    runbook: "Inspect parser stage logs and traces; payload content is intentionally absent.",
  },
};

export const DLQ_SPIKE_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-dlq-spike",
  title: "Ingest dead-letter rate spike",
  severity: "critical",
  for: SPIKE_FOR_DURATION,
  noDataState: "OK",
  errorState: "Error",
  queries: ratioQueries(INGEST_METRICS.failed.name, {
    stage: "dlq",
    outcome: "dead-letter",
  }),
  condition: {
    refId: "ratio",
    operator: "gt",
    threshold: DEFAULT_DLQ_SPIKE_THRESHOLD,
    unit: "ratio",
  },
  labels: { alert_family: "ingest", alert_kind: "dlq-spike" },
  annotations: {
    summary: "Dead-letter messages exceed the configured share of received reports.",
    runbook: "Inspect the dead-letter consumer and the correlation-linked processor trace.",
  },
};

export const TERMINAL_DLQ_FAILURE_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-dlq-terminal-record-fail",
  title: "Ingest dead-letter recording terminal failure",
  severity: "critical",
  for: "0m",
  noDataState: "OK",
  errorState: "Error",
  queries: [
    {
      refId: "failures",
      datasource: "logs",
      query: `sum(count_over_time(${LOKI_STREAM_SELECTORS.processor} | json | event=${JSON.stringify(TERMINAL_DLQ_FAILURE_EVENT)} [${SPIKE_EVALUATION_RANGE}]))`,
    },
  ],
  condition: { refId: "failures", operator: "gt", threshold: 0, unit: "count" },
  labels: { alert_family: "ingest", alert_kind: "dlq-recording-terminal-failure" },
  annotations: {
    summary: "A dead-letter payload reached its final recording attempt without a durable D1 row.",
    runbook:
      "Locate the surviving raw archive object from the structured failure event and inspect D1 availability.",
  },
};

export const DURABLE_INBOX_CAPACITY_SHED_ALERT: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-inbox-capacity-shed",
  title: "Durable inbox capacity shed",
  severity: "critical",
  for: "0m",
  noDataState: "OK",
  errorState: "Error",
  queries: [
    {
      refId: "shed",
      datasource: "logs",
      query: `sum(count_over_time(${LOKI_STREAM_SELECTORS.ingest} | json | event=${JSON.stringify(DURABLE_INBOX_CAPACITY_SHED_EVENT)} [${SPIKE_EVALUATION_RANGE}]))`,
    },
  ],
  condition: { refId: "shed", operator: "gt", threshold: 0, unit: "count" },
  labels: { alert_family: "ingest", alert_kind: "durable-inbox-capacity-shed" },
  annotations: {
    summary: "The bounded durable inbox rejected an SMTP report at a configured capacity ceiling.",
    runbook:
      "Inspect the structured shed reason and durable inbox occupancy before changing a capacity limit.",
  },
};

function retentionBacklogAlert(input: {
  readonly uid: string;
  readonly title: string;
  readonly event: string;
  readonly runbook: string;
}): IngestAlertDefinition {
  return {
    stack: OBSERVABILITY_STACK,
    uid: input.uid,
    title: input.title,
    severity: "critical",
    for: "15m",
    noDataState: "OK",
    errorState: "Error",
    queries: [
      {
        refId: "backlog",
        datasource: "logs",
        query: `sum(count_over_time(${LOKI_STREAM_SELECTORS.processor} | json | event=${JSON.stringify(input.event)} [${RETENTION_BACKLOG_EVALUATION_RANGE}]))`,
      },
    ],
    condition: { refId: "backlog", operator: "gt", threshold: 0, unit: "count" },
    labels: { alert_family: "retention", alert_kind: input.event },
    annotations: {
      summary: `${input.title} remained after a bounded scheduled maintenance cycle.`,
      runbook: input.runbook,
    },
  };
}

export const REPORT_DETAIL_RETENTION_BACKLOG_ALERT = retentionBacklogAlert({
  uid: "dmarc-retention-report-detail-backlog",
  title: "Report-detail retention backlog",
  event: REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
  runbook:
    "Inspect eligibleBefore, eligibleAfter, oldestEligibleAt, deleted counts, batches and hasMore; compare the daily eligible and delete rates before changing a bound.",
});

export const PRE_RESOLUTION_RETENTION_BACKLOG_ALERT = retentionBacklogAlert({
  uid: "dmarc-retention-pre-resolution-backlog",
  title: "Pre-resolution retention backlog",
  event: PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
  runbook:
    "Inspect eligibleBefore, eligibleAfter, oldestEligibleAt, rawDeleted, lifecycleDeleted, batches and hasMore; confirm report and processing-lease vetoes before changing a bound.",
});

/** Operational rules provisioned in Grafana. Product alerts do not belong here. */
export const INGEST_ALERT_DEFINITIONS = Object.freeze([
  UNKNOWN_SPIKE_ALERT,
  DLQ_SPIKE_ALERT,
  TERMINAL_DLQ_FAILURE_ALERT,
  DURABLE_INBOX_CAPACITY_SHED_ALERT,
  REPORT_DETAIL_RETENTION_BACKLOG_ALERT,
  PRE_RESOLUTION_RETENTION_BACKLOG_ALERT,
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
      "established report interval must be a whole number of seconds from 1 through 31536000",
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

/** @deprecated Retired along with the no-report template. Do not provision the result. */
export function createNoReportAlert(input: {
  readonly domainKey: string;
  readonly intervalSeconds: number;
}): IngestAlertDefinition {
  if (!isOpaqueSubjectKey(input.domainKey)) {
    throw new Error("no-report alerts require an opaque domain key");
  }
  const range = durationForLokiRange(input.intervalSeconds);
  return {
    ...NO_REPORT_ALERT_TEMPLATE,
    uid: `${NO_REPORT_ALERT_TEMPLATE.uid}-${input.domainKey}`,
    queries: [
      {
        refId: "received",
        datasource: "logs",
        query: metricCountQuery(INGEST_METRICS.received.name, range, {
          stage: "email",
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
