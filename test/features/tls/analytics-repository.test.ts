import { describe, expect, it } from 'vitest';

import type { TenantDatabase } from '../../../src/data/tenant';
import { createD1TlsRptAnalyticsRepository } from '../../../src/features/tls/analytics-repository';

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

describe('TLS-RPT analytics repository', () => {
  it('projects tenant-scoped trends, failure explanations, MX ranking, and reporter coverage', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1TlsRptAnalyticsRepository(
      database(
        [
          [
            trendRow(
              'tenant-a',
              1_787_011_200,
              1_787_097_600,
              'mx-a.invalid, mx-b.invalid',
              90,
              10,
            ),
            trendRow(
              'tenant-a',
              1_787_097_600,
              1_787_184_000,
              'mx-a.invalid, mx-b.invalid',
              40,
              20,
            ),
            trendRow(
              'tenant-a',
              1_787_011_200,
              1_787_097_600,
              'mx-b.invalid',
              30,
              15,
            ),
          ],
          [
            failureRow('tenant-a', 'certificate-expired', 20),
            failureRow('tenant-a', 'starttls-not-supported', 15),
            failureRow('tenant-a', 'future-registry-value', 10),
          ],
          [
            failingMxRow('tenant-a', 'mx-b.invalid', 32),
            failingMxRow('tenant-a', 'mx-a.invalid', 13),
          ],
          [
            reporterRow(
              'tenant-a',
              'Receiver Alpha',
              2,
              1_787_011_200,
              1_787_184_000,
              130,
              30,
            ),
            reporterRow(
              'tenant-a',
              'Receiver Beta',
              1,
              1_787_011_200,
              1_787_097_600,
              30,
              15,
            ),
          ],
        ],
        captures,
      ),
    );

    const analytics = await repository.getDomainAnalytics('tenant-a', {
      policyDomain: 'Example.Invalid',
      receivedSince: '2026-08-01T00:00:00.000Z',
    });

    expect(analytics.policyDomain).toBe('example.invalid');
    expect(analytics.totals).toEqual({
      successfulSessions: 160,
      failedSessions: 45,
    });
    expect(analytics.timeSeries).toHaveLength(3);
    expect(analytics.timeSeries[0]).toMatchObject({
      policyMxTargets: ['mx-a.invalid', 'mx-b.invalid'],
      successfulSessions: 90,
      failedSessions: 10,
    });
    expect(analytics.failingMxHosts).toEqual([
      {
        rank: 1,
        mxHost: 'mx-b.invalid',
        failedSessions: 32,
      },
      {
        rank: 2,
        mxHost: 'mx-a.invalid',
        failedSessions: 13,
      },
    ]);
    expect(analytics.failureTypes[0]).toEqual({
      resultType: 'certificate-expired',
      failedSessions: 20,
      explanation: 'The presented certificate had expired.',
      registered: true,
    });
    expect(analytics.failureTypes[2]).toEqual({
      resultType: 'future-registry-value',
      failedSessions: 10,
      explanation:
        'The reporting sender supplied a result type this version does not recognise. Review the stored failure detail.',
      registered: false,
    });
    expect(analytics.reporters).toEqual([
      {
        reporter: 'Receiver Alpha',
        reportCount: 2,
        firstPeriodStart: 1_787_011_200,
        lastPeriodEnd: 1_787_184_000,
        successfulSessions: 130,
        failedSessions: 30,
      },
      {
        reporter: 'Receiver Beta',
        reportCount: 1,
        firstPeriodStart: 1_787_011_200,
        lastPeriodEnd: 1_787_097_600,
        successfulSessions: 30,
        failedSessions: 15,
      },
    ]);

    expect(captures).toHaveLength(4);
    for (const capture of captures) {
      expect(capture.sql).toMatch(/WHERE\s+r\.tenant_id\s*=\s*\?/iu);
      expect(capture.sql).toMatch(/r\.report_type\s*=\s*'tlsrpt'/iu);
      expect(capture.bindings).toEqual([
        'tenant-a',
        'example.invalid',
        '2026-08-01T00:00:00.000Z',
      ]);
    }
  });

  it('fails closed when any query row crosses the requested tenant', async () => {
    const repository = createD1TlsRptAnalyticsRepository(
      database([[trendRow('tenant-b', 1, 2, 'mx.invalid', 1, 0)], [], [], []]),
    );

    await expect(
      repository.getDomainAnalytics('tenant-a', {
        policyDomain: 'example.invalid',
        receivedSince: '2026-08-01T00:00:00.000Z',
      }),
    ).rejects.toThrow('tenant boundary');
  });

  it('rejects invalid scope before preparing a query', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1TlsRptAnalyticsRepository(
      database([[], [], [], []], captures),
    );

    await expect(
      repository.getDomainAnalytics(' ', {
        policyDomain: 'example.invalid',
        receivedSince: '2026-08-01T00:00:00.000Z',
      }),
    ).rejects.toThrow('tenantId');
    await expect(
      repository.getDomainAnalytics('tenant-a', {
        policyDomain: ' ',
        receivedSince: '2026-08-01T00:00:00.000Z',
      }),
    ).rejects.toThrow('policyDomain');
    await expect(
      repository.getDomainAnalytics('tenant-a', {
        policyDomain: 'example.invalid',
        receivedSince: 'not-a-date',
      }),
    ).rejects.toThrow('receivedSince');
    expect(captures).toHaveLength(0);
  });
});

function database(
  resultSets: readonly (readonly Record<string, unknown>[])[],
  captures: CapturedQuery[] = [],
): TenantDatabase {
  let queryIndex = 0;
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          queryIndex += 1;
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function trendRow(
  tenantId: string,
  periodStart: number,
  periodEnd: number,
  mxHost: string | null,
  successfulSessions: number,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    period_start: periodStart,
    period_end: periodEnd,
    policy_mx_targets: mxHost,
    successful_sessions: successfulSessions,
    failed_sessions: failedSessions,
  };
}

function failureRow(
  tenantId: string,
  resultType: string,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    result_type: resultType,
    failed_sessions: failedSessions,
  };
}

function failingMxRow(
  tenantId: string,
  mxHost: string,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    receiving_mx_hostname: mxHost,
    failed_sessions: failedSessions,
  };
}

function reporterRow(
  tenantId: string,
  reporter: string,
  reportCount: number,
  firstPeriodStart: number,
  lastPeriodEnd: number,
  successfulSessions: number,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    reporter,
    report_count: reportCount,
    first_period_start: firstPeriodStart,
    last_period_end: lastPeriodEnd,
    successful_sessions: successfulSessions,
    failed_sessions: failedSessions,
  };
}
