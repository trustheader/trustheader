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

// Native processor console logs use the deployed service name. Do not mix staging or direct OTLP
// operation records into the scheduled-job and queue populations.
const PROCESSOR_LOGS = '{service_name="prd-trustheader-processor"}';
const RETENTION_CYCLE_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
  readonly unit: "count" | "ratio" | "seconds";
}

export interface IngestAlertDefinition {
  readonly stack: typeof OBSERVABILITY_STACK;
  readonly uid: string;
  readonly title: string;
  readonly severity: "warning" | "critical";
  readonly for: string;
  readonly noDataState: "Alerting" | "OK" | "KeepLast";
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

const smtpAdmissionAlert: IngestAlertDefinition = {
  stack: OBSERVABILITY_STACK,
  uid: "dmarc-ingest-smtp-admission",
  title: "SMTP admission budget exhausted",
  severity: "warning",
  for: "0m",
  noDataState: "OK",
  errorState: "Error",
  queries: [
    {
      refId: "exhausted",
      datasource: "logs",
      query: `sum(count_over_time({service_name="prd-trustheader-ingest"} | json event | event="smtp-admission-exhausted" [${SPIKE_EVALUATION_RANGE}]))`,
    },
  ],
  condition: { refId: "exhausted", operator: "gt", threshold: 0, unit: "count" },
  labels: { alert_family: "ingest", alert_kind: "smtp-admission-exhausted" },
  annotations: {
    summary: "SMTP admission rejected mail at a sender or recipient limit.",
    runbook:
      "Check receipt and rejection rates against the configured SMTP budget before changing limits.",
  },
};

function retentionBacklogQuery(completionEvent: string): string {
  // Only the daily cron attaches scheduledTime. Keep each slot's observations within its
  // own day so a late replay cannot outlive a later observed drain in the lookback.
  const event = JSON.stringify(completionEvent);
  const observations = [
    PROCESSOR_LOGS,
    `|= ${event} | json event, retention_cycle="scheduledTime", eligible_after="eligibleAfter", has_more="hasMore"`,
    `| event=${event} | retention_cycle=~"[1-9][0-9]{0,14}"`,
    '| eligible_after=~"0|[1-9][0-9]{0,15}" | eligible_after <= 9007199254740991',
    '| has_more=~"true|false" | (eligible_after > 0 or has_more="false")',
    "| label_format cycle_age=`{{ sub (unixEpochMillis __timestamp__) .retention_cycle }}`",
    `| cycle_age >= 0 and cycle_age < ${RETENTION_CYCLE_INTERVAL_MS}`,
    // Encode time and state as one exact integer. The low bit gives an explicit drain
    // precedence over busy repeats of the same cycle, whichever log arrived last.
    '| label_format cycle_score=`{{ if eq .eligible_after "0" }}{{ add (mul .retention_cycle 2) 1 }}{{ else }}{{ mul .retention_cycle 2 }}{{ end }}`',
  ].join(" ");
  const cycles = `max_over_time(${observations} | unwrap cycle_score | __error__="" [${RETENTION_BACKLOG_EVALUATION_RANGE}]) by (retention_cycle)`;
  const latest = `max(${cycles})`;
  const adjacentScoreGap = 2 * RETENTION_CYCLE_INTERVAL_MS;
  // Use the newest two distinct slots. With only one slot the gap is zero. A drain
  // in the previous slot changes the gap; a latest drain wins the left-biased `or`.
  const drained = `0 * ((${latest} % 2) == 1)`;
  const sustained = `((${latest} - min(topk(2, ${cycles}))) == ${adjacentScoreGap}) / ${adjacentScoreGap}`;
  return `(${drained}) or (${sustained})`;
}

function retentionBacklogAlert(input: {
  readonly uid: string;
  readonly title: string;
  readonly event: string;
  readonly completionEvent: string;
  readonly runbook: string;
}): IngestAlertDefinition {
  return {
    stack: OBSERVABILITY_STACK,
    uid: input.uid,
    title: input.title,
    severity: "critical",
    for: "0m",
    noDataState: "KeepLast",
    errorState: "Error",
    queries: [
      { refId: "backlog", datasource: "logs", query: retentionBacklogQuery(input.completionEvent) },
    ],
    condition: { refId: "backlog", operator: "gt", threshold: 0, unit: "count" },
    labels: { alert_family: "retention", alert_kind: input.event },
    annotations: {
      summary: `${input.title} remained after two consecutive daily retention cycles.`,
      runbook: `${input.runbook} If a cycle is missing, check daily maintenance failures and log export. Do not assume the backlog drained.`,
    },
  };
}

export const REPORT_DETAIL_RETENTION_BACKLOG_ALERT = retentionBacklogAlert({
  uid: "dmarc-retention-report-detail-backlog",
  title: "Report-detail retention backlog",
  event: REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
  completionEvent: "report-detail-retention-completed",
  runbook:
    "Inspect eligibleBefore, eligibleAfter, oldestEligibleAt, deleted counts, batches and hasMore; compare the daily eligible and delete rates before changing a bound.",
});

export const PRE_RESOLUTION_RETENTION_BACKLOG_ALERT = retentionBacklogAlert({
  uid: "dmarc-retention-pre-resolution-backlog",
  title: "Pre-resolution retention backlog",
  event: PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
  completionEvent: "pre-resolution-retention-completed",
  runbook:
    "Inspect eligibleBefore, eligibleAfter, oldestEligibleAt, rawDeleted, lifecycleDeleted, batches and hasMore; confirm report and processing-lease vetoes before changing a bound.",
});

const LIVENESS_RUNBOOK =
  "https://github.com/trustheader/trustheader/blob/main/docs/runbooks/operational-liveness.md";

function livenessAlert(input: {
  readonly kind: string;
  readonly title: string;
  readonly query: string;
  readonly condition: Omit<AlertCondition, "refId">;
  readonly summary: string;
  readonly noDataState: IngestAlertDefinition["noDataState"];
  readonly hold?: string;
}): IngestAlertDefinition {
  return {
    stack: OBSERVABILITY_STACK,
    uid: `dmarc-ops-${input.kind}`,
    title: input.title,
    severity: "warning",
    for: input.hold ?? "0m",
    noDataState: input.noDataState,
    errorState: "Error",
    queries: [{ refId: "signal", datasource: "logs", query: input.query }],
    condition: { ...input.condition, refId: "signal" },
    labels: { alert_family: "liveness", alert_kind: input.kind },
    annotations: { summary: input.summary, runbook_url: `${LIVENESS_RUNBOOK}#${input.kind}` },
  };
}

function processorSilence(input: {
  readonly kind: string;
  readonly title: string;
  readonly filter: string;
  readonly window: "10m" | "26h" | "36h";
  readonly summary: string;
}): IngestAlertDefinition {
  return livenessAlert({
    ...input,
    query: `sum(count_over_time(${PROCESSOR_LOGS} ${input.filter} | __error__="" [${input.window}])) or vector(0)`,
    condition: { operator: "lt", threshold: 1, unit: "count" },
    noDataState: "Alerting",
  });
}

const FIVE_MINUTE_CRON_ALERT = processorSilence({
  kind: "five-minute-cron-missed",
  title: "Processor five-minute cron missed",
  filter:
    '|= "inbound-evidence-retention-" | json event | event=~"inbound-evidence-retention-(completed|failed)"',
  window: "10m",
  summary: "Neither a completion nor a failure marked the five-minute cron in 10 minutes.",
});

const DAILY_CRON_ALERT = processorSilence({
  kind: "daily-cron-incomplete",
  title: "Processor daily maintenance did not complete",
  filter:
    '|= "processor-daily-completed" | json event, cron | event="processor-daily-completed" | cron="0 12 * * *"',
  window: "26h",
  summary: "No successful daily cycle in 26 hours (24 hours plus two hours of grace).",
});

// Match the producer's whole-second age and non-negative safe integer count. A zero count must
// have zero age; a positive count can also have zero age before the first second has elapsed.
const QUEUE_OBSERVATIONS = [
  PROCESSOR_LOGS,
  '|= "ingest-queue-backlog-observed"',
  '| json event, cron, queue_count="backlogCount", queue_age_seconds="oldestAgeSeconds"',
  '| event="ingest-queue-backlog-observed" | cron="*/5 * * * *"',
  '| queue_count=~"0|[1-9][0-9]{0,15}" | queue_count <= 9007199254740991',
  '| queue_age_seconds=~"0|[1-9][0-9]{0,12}" | queue_age_seconds <= 8640000000000',
  '| (queue_count!="0" or queue_age_seconds="0")',
].join(" ");
// 20 minutes is four polls: with 10, one late or lost log line left the window empty and alerted.
const INGEST_QUEUE_AGE_ALERT = livenessAlert({
  kind: "ingest-queue-age",
  title: "Ingest queue age over limit or unavailable",
  query: `last_over_time(${QUEUE_OBSERVATIONS} | unwrap queue_age_seconds | __error__="" [20m]) by ()`,
  condition: { operator: "gt", threshold: 900, unit: "seconds" },
  noDataState: "Alerting",
  summary:
    "The last valid poll in 20 minutes reports an age over 15 minutes, or no valid poll is available.",
});

const ASSESSMENT_COMPLETION_ALERT = processorSilence({
  kind: "assessment-completion-stale",
  title: "No recent assessment completion",
  filter:
    '|= "assessment-chunk-timing" | json event, completed | event="assessment-chunk-timing" | completed="true"',
  window: "36h",
  summary: "No assessment result was committed in the last 36 hours.",
});

// Select only the configured production direct-export services: ingest and processor have
// explicit names, the other exporters use their fallback names. Never join native invocation
// logs or count HTTP statuses as exceptions. Loki normalises dots in OTLP names to underscores.
const DIRECT_OPERATION_LOGS =
  '{service_namespace="dmarc-reporties", deployment_environment_name="production", service_name=~"prd-trustheader-(ingest|processor)|dmarc-reporties-(app|public|mcp|report-authorization-dns|smtp-probe)"} | telemetry_export_mode="direct"';
const WORKER_OPERATIONS = `sum by (service_name) (count_over_time(${DIRECT_OPERATION_LOGS} | dmarc_outcome=~"success|error" [1h]))`;
const WORKER_EXCEPTIONS = `sum by (service_name) (count_over_time(${DIRECT_OPERATION_LOGS} | dmarc_outcome="error" [1h]))`;
const WORKER_EXCEPTION_MIN_SAMPLES = 2;
const WORKER_EXCEPTION_RATE_ALERT = livenessAlert({
  kind: "worker-exception-rate",
  title: "Sampled Worker operation exception rate above 10 percent",
  // Zero-fill Workers with a denominator and require at least two sampled exceptions so a single
  // sampled throw on a low-volume Worker cannot breach the rate threshold.
  query: `((${WORKER_EXCEPTIONS} >= ${WORKER_EXCEPTION_MIN_SAMPLES}) or (0 * ${WORKER_OPERATIONS})) / ${WORKER_OPERATIONS}`,
  condition: { operator: "gt", threshold: 0.1, unit: "ratio" },
  noDataState: "OK",
  hold: "10m",
  summary:
    "More than 10 percent of the last hour's sampled operations threw on one Worker (at least two sampled exceptions), for 10 minutes.",
});

/** Operational rules for confirmed Grafana provisioning. Product alerts do not belong here. */
export const INGEST_ALERT_DEFINITIONS = Object.freeze([
  UNKNOWN_SPIKE_ALERT,
  DLQ_SPIKE_ALERT,
  TERMINAL_DLQ_FAILURE_ALERT,
  DURABLE_INBOX_CAPACITY_SHED_ALERT,
  smtpAdmissionAlert,
  REPORT_DETAIL_RETENTION_BACKLOG_ALERT,
  PRE_RESOLUTION_RETENTION_BACKLOG_ALERT,
  FIVE_MINUTE_CRON_ALERT,
  DAILY_CRON_ALERT,
  INGEST_QUEUE_AGE_ALERT,
  ASSESSMENT_COMPLETION_ALERT,
  WORKER_EXCEPTION_RATE_ALERT,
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
