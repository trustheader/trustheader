import { describe, expect, it } from 'vitest';

import type { TenantDatabase } from '../../src/data/tenant';
import {
  createApiReportRepository,
  createD1TenantReportStore,
} from '../../src/api/repository';

interface CapturedQuery {
  sql: string;
  bindings: unknown[];
}

function database(
  rows: readonly Record<string, unknown>[],
  captures: CapturedQuery[],
): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function reportRow(tenantId: string, id: number): Record<string, unknown> {
  return {
    id,
    tenant_id: tenantId,
    report_type: 'dmarc-aggregate',
    policy_domain: 'example.invalid',
    period_start: 1_787_011_200,
    period_end: 1_787_097_600,
    received_at: '2026-08-18T00:00:00.000Z',
    record_count: 3,
  };
}

describe('tenant-scoped API repository', () => {
  it('requires tenantId at both repository and storage query boundaries', async () => {
    const captures: CapturedQuery[] = [];
    const store = createD1TenantReportStore(
      database([reportRow('tenant-a', 41)], captures),
    );
    const repository = createApiReportRepository(store);

    const reports = await repository.listReports('tenant-a', {
      policyDomain: 'example.invalid',
      limit: 25,
    });

    expect(reports).toHaveLength(1);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toMatch(/WHERE\s+tenant_id\s*=\s*\?/iu);
    expect(captures[0]?.sql).not.toContain('tenant-a');
    expect(captures[0]?.bindings).toEqual(['tenant-a', 'example.invalid', 25]);
  });

  it('fails closed if a storage result crosses the requested tenant', async () => {
    const store = createD1TenantReportStore(
      database([reportRow('tenant-b', 41)], []),
    );
    const repository = createApiReportRepository(store);

    await expect(repository.findReport('tenant-a', 41)).rejects.toThrow(
      'tenant boundary',
    );
  });

  it('rejects an empty tenant before preparing a query', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createApiReportRepository(
      createD1TenantReportStore(database([], captures)),
    );

    await expect(
      repository.listReports('   ', {
        policyDomain: 'example.invalid',
        limit: 25,
      }),
    ).rejects.toThrow('tenantId');
    expect(captures).toHaveLength(0);
  });
});
