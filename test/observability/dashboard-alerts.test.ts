import { describe, expect, it } from 'vitest';

import {
  createNoReportAlert,
  DLQ_SPIKE_ALERT,
  GRAFANA_DATASOURCE_REFS,
  INGEST_ALERT_DEFINITIONS,
  INGEST_DIAGNOSTICS_DASHBOARD,
  INGEST_METRICS,
  LOKI_STREAM_SELECTOR,
  NO_REPORT_ALERT_TEMPLATE,
  OBSERVABILITY_STACK,
  opaqueSubjectKey,
  UNKNOWN_SPIKE_ALERT,
} from '../../src/observability';

const TEST_SUBJECT_KEY_SECRET = 'fictional-test-only-subject-key-secret';

describe('m7kni diagnostics dashboard source', () => {
  it('targets m7kni and references every emitted metric name', () => {
    expect(INGEST_DIAGNOSTICS_DASHBOARD.stack).toBe(OBSERVABILITY_STACK);
    expect(INGEST_DIAGNOSTICS_DASHBOARD.stack).toBe('m7kni');
    expect(INGEST_DIAGNOSTICS_DASHBOARD.folderUid).toBeNull();
    expect(GRAFANA_DATASOURCE_REFS).toEqual({
      logs: 'grafanacloud-logs',
      traces: 'grafanacloud-traces',
    });
    const dashboardText = JSON.stringify(INGEST_DIAGNOSTICS_DASHBOARD);
    expect(LOKI_STREAM_SELECTOR).toBe('{service_name="dmarc-reporties"}');
    expect(dashboardText).not.toContain('count_over_time({}');
    for (const definition of Object.values(INGEST_METRICS)) {
      expect(dashboardText).toContain(definition.name);
    }
    expect(dashboardText).toContain('ingest.correlation_id');
    expect(dashboardText).toContain('reporter_key');
    expect(dashboardText).toContain('domain_key');
  });
});

describe('m7kni ingest alerts', () => {
  it('covers no-report, unknown and dead-letter conditions with real metric names', () => {
    expect(INGEST_ALERT_DEFINITIONS).toEqual([
      NO_REPORT_ALERT_TEMPLATE,
      UNKNOWN_SPIKE_ALERT,
      DLQ_SPIKE_ALERT,
    ]);
    const alertText = JSON.stringify(INGEST_ALERT_DEFINITIONS);
    expect(alertText).toContain(INGEST_METRICS.received.name);
    expect(alertText).toContain(INGEST_METRICS.unknown.name);
    expect(alertText).toContain(INGEST_METRICS.failed.name);
    expect(alertText).toContain('${domain_key}');
    expect(alertText).toContain('${established_interval}');
  });

  it('renders a per-domain no-report rule only from an opaque key', async () => {
    const domainKey = await opaqueSubjectKey(
      'domain',
      'domain.example.invalid',
      TEST_SUBJECT_KEY_SECRET,
    );
    const alert = createNoReportAlert({
      domainKey,
      intervalSeconds: 3 * 86_400,
    });
    expect(alert.uid).toBe(`dmarc-ingest-no-report-${domainKey}`);
    expect(alert.requiresRuntimeDomainKey).toBe(false);
    expect(JSON.stringify(alert)).toContain(domainKey);
    expect(JSON.stringify(alert)).not.toContain('domain.example.invalid');
    expect(alert.queries[0]?.query).toContain('[3d]');
    expect(() =>
      createNoReportAlert({
        domainKey: 'domain.example.invalid',
        intervalSeconds: 3 * 86_400,
      }),
    ).toThrow('opaque domain key');
  });
});
