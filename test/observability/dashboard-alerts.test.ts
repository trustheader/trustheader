import { describe, expect, it } from "vitest";

import {
  createNoReportAlert,
  DLQ_SPIKE_ALERT,
  DURABLE_INBOX_CAPACITY_SHED_ALERT,
  DURABLE_INBOX_CAPACITY_SHED_EVENT,
  GRAFANA_DATASOURCE_REFS,
  INGEST_ALERT_DEFINITIONS,
  INGEST_DIAGNOSTICS_DASHBOARD,
  INGEST_METRICS,
  LOKI_STREAM_SELECTORS,
  NO_REPORT_ALERT_TEMPLATE,
  OBSERVABILITY_STACK,
  opaqueSubjectKey,
  PRE_RESOLUTION_RETENTION_BACKLOG_ALERT,
  PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
  REPORT_DETAIL_RETENTION_BACKLOG_ALERT,
  REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
  TEMPO_WORKER_QUERIES,
  TERMINAL_DLQ_FAILURE_ALERT,
  UNKNOWN_SPIKE_ALERT,
} from "../../src/observability";

const TEST_SUBJECT_KEY_SECRET = "fictional-test-only-subject-key-secret";

describe("m7kni diagnostics dashboard source", () => {
  it("targets m7kni and references every emitted metric name", () => {
    expect(INGEST_DIAGNOSTICS_DASHBOARD.stack).toBe(OBSERVABILITY_STACK);
    expect(INGEST_DIAGNOSTICS_DASHBOARD.stack).toBe("m7kni");
    expect(INGEST_DIAGNOSTICS_DASHBOARD.folderUid).toBeNull();
    expect(GRAFANA_DATASOURCE_REFS).toEqual({
      logs: "grafanacloud-logs",
      traces: "grafanacloud-traces",
    });
    const dashboardText = JSON.stringify(INGEST_DIAGNOSTICS_DASHBOARD);
    expect(LOKI_STREAM_SELECTORS).toEqual({
      ingest: '{service_name="dmarc-reporties-ingest"}',
      processor: '{service_name="dmarc-reporties-processor"}',
      app: '{service_name="dmarc-reporties-app"}',
      public: '{service_name="dmarc-reporties-public"}',
    });
    expect(TEMPO_WORKER_QUERIES).toEqual({
      ingest: '{ resource.service.name = "dmarc-reporties-ingest" }',
      processor: '{ resource.service.name = "dmarc-reporties-processor" }',
      app: '{ resource.service.name = "dmarc-reporties-app" }',
      public: '{ resource.service.name = "dmarc-reporties-public" }',
    });
    expect(dashboardText).not.toContain('{service_name="dmarc-reporties"}');
    expect(dashboardText).not.toContain("count_over_time({}");
    for (const definition of Object.values(INGEST_METRICS)) {
      expect(dashboardText).toContain(definition.name);
    }
    const tracePanel = INGEST_DIAGNOSTICS_DASHBOARD.panels.find(
      (panel) => panel.datasource === "traces",
    );
    expect(tracePanel?.query).not.toContain("ingest.correlation_id");
    expect(tracePanel?.description).toContain("not a receipt-to-storage trace");
    expect(dashboardText).toContain("reporter_key");
    expect(dashboardText).toContain("domain_key");
  });
});

describe("m7kni ingest alerts", () => {
  it("covers unknown and dead-letter conditions without including retired product alerts", () => {
    expect(INGEST_ALERT_DEFINITIONS).toEqual([
      UNKNOWN_SPIKE_ALERT,
      DLQ_SPIKE_ALERT,
      TERMINAL_DLQ_FAILURE_ALERT,
      DURABLE_INBOX_CAPACITY_SHED_ALERT,
      expect.objectContaining({
        uid: "dmarc-ingest-smtp-admission",
        queries: [
          expect.objectContaining({
            query: expect.stringContaining(
              '{service_name="prd-trustheader-ingest"} | json event | event="smtp-admission-exhausted"',
            ),
          }),
        ],
        condition: { refId: "exhausted", operator: "gt", threshold: 0, unit: "count" },
      }),
      REPORT_DETAIL_RETENTION_BACKLOG_ALERT,
      PRE_RESOLUTION_RETENTION_BACKLOG_ALERT,
      expect.objectContaining({ uid: "dmarc-ops-five-minute-cron-missed" }),
      expect.objectContaining({ uid: "dmarc-ops-daily-cron-incomplete" }),
      expect.objectContaining({
        uid: "dmarc-ops-ingest-queue-age",
        condition: { refId: "signal", operator: "gt", threshold: 900, unit: "seconds" },
      }),
      expect.objectContaining({ uid: "dmarc-ops-assessment-completion-stale" }),
      expect.objectContaining({
        uid: "dmarc-ops-worker-exception-rate",
        condition: { refId: "signal", operator: "gt", threshold: 0.1, unit: "ratio" },
      }),
    ]);
    const alertText = JSON.stringify(INGEST_ALERT_DEFINITIONS);
    expect(alertText).toContain(INGEST_METRICS.received.name);
    expect(alertText).toContain(INGEST_METRICS.unknown.name);
    expect(alertText).toContain(INGEST_METRICS.failed.name);
    expect(alertText).not.toContain("${domain_key}");
    expect(alertText).not.toContain("${established_interval}");
    const retiredTemplate = JSON.stringify(NO_REPORT_ALERT_TEMPLATE);
    expect(retiredTemplate).toContain("${domain_key}");
    expect(retiredTemplate).toContain("${established_interval}");
    expect(TERMINAL_DLQ_FAILURE_ALERT.queries[0]?.query).toContain(
      'event="dead-letter-recording-terminal-failure"',
    );
    expect(TERMINAL_DLQ_FAILURE_ALERT.condition).toEqual({
      refId: "failures",
      operator: "gt",
      threshold: 0,
      unit: "count",
    });
    expect(DURABLE_INBOX_CAPACITY_SHED_ALERT.queries[0]?.query).toContain(
      `event=${JSON.stringify(DURABLE_INBOX_CAPACITY_SHED_EVENT)}`,
    );
    expect(DURABLE_INBOX_CAPACITY_SHED_ALERT.condition).toEqual({
      refId: "shed",
      operator: "gt",
      threshold: 0,
      unit: "count",
    });
    for (const [definition, kind, completed] of [
      [
        REPORT_DETAIL_RETENTION_BACKLOG_ALERT,
        REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
        "report-detail-retention-completed",
      ],
      [
        PRE_RESOLUTION_RETENTION_BACKLOG_ALERT,
        PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
        "pre-resolution-retention-completed",
      ],
    ] as const) {
      expect(definition.labels.alert_kind).toBe(kind);
      expect(definition.queries[0]?.query).toContain(`event=${JSON.stringify(completed)}`);
      expect(definition.for).toBe("0m");
      expect(definition.noDataState).toBe("KeepLast");
      expect(definition.condition).toEqual({
        refId: "backlog",
        operator: "gt",
        threshold: 0,
        unit: "count",
      });
      expect(definition.annotations.runbook).toContain("oldestEligibleAt");
    }
  });

  it("renders a per-domain no-report rule only from an opaque key", async () => {
    const domainKey = await opaqueSubjectKey(
      "domain",
      "domain.example.invalid",
      TEST_SUBJECT_KEY_SECRET,
    );
    const alert = createNoReportAlert({
      domainKey,
      intervalSeconds: 3 * 86_400,
    });
    expect(alert.uid).toBe(`dmarc-ingest-no-report-${domainKey}`);
    expect(alert.requiresRuntimeDomainKey).toBe(false);
    expect(JSON.stringify(alert)).toContain(domainKey);
    expect(JSON.stringify(alert)).not.toContain("domain.example.invalid");
    expect(alert.queries[0]?.query).toContain("[3d]");
    expect(() =>
      createNoReportAlert({
        domainKey: "domain.example.invalid",
        intervalSeconds: 3 * 86_400,
      }),
    ).toThrow("opaque domain key");
  });
});
