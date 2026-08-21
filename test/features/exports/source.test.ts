import { describe, expect, it } from 'vitest';

import type { TenantDatabase } from '../../../src/data/tenant';
import { createD1ScheduledExportDataSource } from '../../../src/features/exports/source';

const period = {
  key: '2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z',
  start: '2026-08-01T00:00:00.000Z',
  end: '2026-08-02T00:00:00.000Z',
} as const;

describe('scheduled export D1 snapshot source', () => {
  it('keeps skipped checks out of the checked-domain total', async () => {
    const source = createD1ScheduledExportDataSource(
      fixtureDatabase((sql) => {
        if (sql.includes('FROM monitored_domain')) {
          return [
            { tenant_id: 'tenant-a', domain: 'example.invalid' },
            { tenant_id: 'tenant-a', domain: 'unchecked.example.invalid' },
          ];
        }
        if (sql.includes('FROM dmarc_row')) {
          return [
            {
              tenant_id: 'tenant-a',
              policy_domain: 'example.invalid',
              message_count: 10,
              aligned_message_count: 8,
              report_count: 2,
            },
            {
              tenant_id: 'tenant-a',
              policy_domain: 'inactive.example.invalid',
              message_count: 100,
              aligned_message_count: 100,
              report_count: 4,
            },
          ];
        }
        if (sql.includes('FROM assessment_finding')) {
          return [
            {
              tenant_id: 'tenant-a',
              domain: 'example.invalid',
              check_id: 'dns-availability',
              status: 'skipped',
              severity: 'warn',
              detail: 'Resolver was unavailable.',
            },
          ];
        }
        if (sql.includes('FROM assessment_run')) {
          return [
            {
              tenant_id: 'tenant-a',
              id: 7,
              domain: 'example.invalid',
              score: 80,
              grade: 'B',
              outcome: 'partial',
              finished_at: '2026-08-01T12:00:00.000Z',
            },
          ];
        }
        if (sql.includes('FROM alert_event')) return [];
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );

    await expect(
      source.loadSnapshot('tenant-a', { kind: 'all-domains' }, period),
    ).resolves.toMatchObject({
      totals: {
        messageCount: 10,
        alignedMessageCount: 8,
        failedMessageCount: 2,
        reportCount: 2,
        domainsTotal: 2,
        domainsChecked: 0,
      },
      domains: [
        {
          policyDomain: 'example.invalid',
          posture: 'could-not-check',
          alignedPassRate: 0.8,
          criticalFindings: 0,
          warningFindings: 1,
        },
        {
          policyDomain: 'unchecked.example.invalid',
          posture: 'unchecked',
          messageCount: null,
          alignedPassRate: null,
        },
      ],
      findings: [
        {
          policyDomain: 'example.invalid',
          title: 'dns-availability',
          status: 'skipped',
          severity: 'warn',
        },
      ],
    });
  });
});

function fixtureDatabase(
  rows: (sql: string) => Record<string, unknown>[],
): TenantDatabase {
  return {
    prepare(sql) {
      const statement = {
        bind() {
          return statement;
        },
        all() {
          return Promise.resolve({ results: rows(sql) });
        },
        first() {
          return Promise.resolve(rows(sql)[0] ?? null);
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}
