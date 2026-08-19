import { describe, expect, it } from 'vitest';

import {
  loadSourceDrilldown,
  loadSourceInventory,
  loadSourceObservationPage,
  saveSourceLabel,
  type SourceDatabase,
  type SourceQuery,
} from '../../../src/features/sources/repository';

type CapturedQuery = SourceQuery;

describe('tenant-first source drilldown repository', () => {
  it('lists a tenant inventory with retained message volume and tenant first', async () => {
    const captures: CapturedQuery[] = [];
    const database: SourceDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve(null);
      },
      all<T>(query: SourceQuery): Promise<readonly T[]> {
        captures.push(query);
        return rows<T>([
          {
            tenant_id: 'tenant-a',
            ip: '192.0.2.45',
            ptr: null,
            fcrdns_ok: null,
            asn: 64_500,
            as_org: 'Example Network',
            provider_key: null,
            classification: null,
            first_seen: '2026-08-01T00:00:00.000Z',
            last_seen: '2026-08-18T00:00:00.000Z',
            message_count: 125,
          },
        ]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };

    await expect(loadSourceInventory(database, 'tenant-a')).resolves.toEqual({
      sources: [
        {
          ip: '192.0.2.45',
          ptr: null,
          fcrdnsOk: null,
          asn: 64_500,
          networkOperator: 'Example Network',
          providerKey: null,
          automaticClassification: null,
          firstSeen: '2026-08-01T00:00:00.000Z',
          lastSeen: '2026-08-18T00:00:00.000Z',
          messageCount: 125,
        },
      ],
      truncated: false,
    });
    expect(captures[0]?.params).toEqual(['tenant-a']);
    expect(captures[0]?.sql).toContain('source.tenant_id = ?');
    expect(captures[0]?.sql).toContain('SUM(row.count)');
  });

  it('bounds the tenant inventory at 100 sources and reports truncation', async () => {
    const captures: CapturedQuery[] = [];
    const database = inventoryDatabase(
      Array.from({ length: 101 }, (_, index) =>
        inventoryRow('tenant-a', index),
      ),
      captures,
    );

    const result = await loadSourceInventory(database, 'tenant-a');

    expect(result.sources).toHaveLength(100);
    expect(result.truncated).toBe(true);
    expect(captures[0]?.sql).toContain('LIMIT 101');
  });

  it('validates the inventory sentinel before applying the response bound', async () => {
    const returnedRows = Array.from({ length: 101 }, (_, index) =>
      inventoryRow(index === 100 ? 'tenant-b' : 'tenant-a', index),
    );

    await expect(
      loadSourceInventory(inventoryDatabase(returnedRows, []), 'tenant-a'),
    ).rejects.toThrow('cross-tenant');
  });

  it('loads retained history and repeatable auth children without flattening them', async () => {
    const captures: CapturedQuery[] = [];
    const result = await loadSourceDrilldown(
      fixtureDatabase('tenant-a', captures),
      'tenant-a',
      '192.0.2.45',
    );

    expect(result?.data.source).toMatchObject({
      ip: '192.0.2.45',
      asn: 64_500,
      networkOperator: 'Example Network',
    });
    expect(result?.data.historyScope).toBe('retained-detail-window');
    expect(result?.data.detailTruncated).toBe(false);
    expect(result?.data.history[0]).toMatchObject({
      rowId: 11,
      policyDomain: 'example.invalid',
      messageCount: 40,
      dkimEvaluated: 'pass',
      spfEvaluated: 'fail',
      dkimAuthResults: [
        {
          domain: 'example.invalid',
          selector: 'selector-a',
          result: 'pass',
        },
      ],
      spfAuthResults: [
        { domain: 'bounce.invalid', scope: 'mfrom', result: 'pass' },
      ],
      overrideReasons: [
        { value: 'arc', recognised: false, name: 'Unrecognised override: arc' },
      ],
    });
    expect(result?.data.selectors).toEqual([
      {
        domain: 'example.invalid',
        selector: 'selector-a',
        firstSeen: 1_787_011_200,
        lastSeen: 1_787_097_600,
        results: ['pass'],
      },
    ]);
    expect(result?.data.labels).toEqual([
      {
        label: 'transactional',
        note: 'Expected sender',
        isApproved: true,
        createdAt: '2026-08-17T00:00:00.000Z',
        updatedAt: '2026-08-18T00:00:00.000Z',
      },
    ]);

    expect(captures).toHaveLength(6);
    for (const query of captures) {
      expect(query.sql).toMatch(/tenant_id\s*=\s*\?/u);
      expect(query.params).toEqual(['tenant-a', '192.0.2.45']);
    }
  });

  it('bounds a large source drilldown and reports truncation', async () => {
    const database = fixtureDatabase('tenant-a', []);
    const originalAll = database.all.bind(database);
    database.all = <T>(query: SourceQuery): Promise<readonly T[]> => {
      if (!query.sql.includes('row.count AS message_count')) {
        return originalAll<T>(query);
      }
      return rows<T>(
        Array.from({ length: 101 }, (_, index) => ({
          tenant_id: 'tenant-a',
          row_id: index + 1,
          report_id: index + 1,
          policy_domain: 'example.invalid',
          period_start: 1_787_011_200,
          period_end: 1_787_097_600 - index,
          message_count: 1,
          disposition: 'none',
          dkim_evaluated: 'pass',
          spf_evaluated: 'pass',
        })),
      );
    };

    const result = await loadSourceDrilldown(
      database,
      'tenant-a',
      '192.0.2.45',
    );

    expect(result?.data.history).toHaveLength(100);
    expect(result?.data.detailTruncated).toBe(true);
  });

  it('keyset-pages observations by period end and row id with tenant-first child reads', async () => {
    const captures: CapturedQuery[] = [];
    const database: SourceDatabase = {
      first<T>(query: SourceQuery): Promise<T | null> {
        captures.push(query);
        return Promise.resolve({ tenant_id: 'tenant-a' } as T);
      },
      all<T>(query: SourceQuery): Promise<readonly T[]> {
        captures.push(query);
        if (query.sql.includes('row.count AS message_count')) {
          return rows<T>([
            {
              tenant_id: 'tenant-a',
              row_id: 11,
              report_id: 7,
              policy_domain: 'example.invalid',
              period_start: 1_787_011_200,
              period_end: 1_787_097_600,
              message_count: 40,
              disposition: 'none',
              dkim_evaluated: 'pass',
              spf_evaluated: 'fail',
            },
          ]);
        }
        return Promise.resolve([]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };

    const page = await loadSourceObservationPage(
      database,
      'tenant-a',
      '192.0.2.45',
      { limit: 2, after: { periodEnd: 1_787_184_000, rowId: 20 } },
    );

    expect(page?.observations).toHaveLength(1);
    expect(page?.next).toBeNull();
    expect(captures[1]?.sql).toContain('report.period_end < ?');
    expect(captures[1]?.sql).toContain('row.id < ?');
    expect(captures[1]?.params).toEqual([
      'tenant-a',
      '192.0.2.45',
      1_787_184_000,
      1_787_184_000,
      20,
      3,
    ]);
    for (const query of captures.slice(2)) {
      expect(query.params.slice(0, 2)).toEqual(['tenant-a', '192.0.2.45']);
    }
  });

  it('chunks a 100-row observation page under the D1 bound-parameter limit', async () => {
    const captures: CapturedQuery[] = [];
    const database: SourceDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({ tenant_id: 'tenant-a' } as T);
      },
      all<T>(query: SourceQuery): Promise<readonly T[]> {
        captures.push(query);
        if (query.sql.includes('row.count AS message_count')) {
          return rows<T>(
            Array.from({ length: 100 }, (_, index) => ({
              tenant_id: 'tenant-a',
              row_id: index + 1,
              report_id: index + 1,
              policy_domain: 'example.invalid',
              period_start: 1_787_011_200 - index,
              period_end: 1_787_097_600 - index,
              message_count: 1,
              disposition: 'none',
              dkim_evaluated: 'pass',
              spf_evaluated: 'pass',
            })),
          );
        }
        return Promise.resolve([]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };

    const page = await loadSourceObservationPage(
      database,
      'tenant-a',
      '192.0.2.45',
      { limit: 100 },
    );

    expect(page?.observations).toHaveLength(100);
    const childQueries = captures.filter((query) =>
      query.sql.includes('row.id IN'),
    );
    expect(childQueries).toHaveLength(6);
    expect(childQueries.every((query) => query.params.length <= 100)).toBe(
      true,
    );
  });

  it.each([
    [
      'history',
      'row.count AS message_count',
      {
        row_id: 11,
        report_id: 7,
        policy_domain: 'example.invalid',
        period_start: 1_787_011_200,
        period_end: 1_787_097_600,
        message_count: 1,
        disposition: 'none',
        dkim_evaluated: 'pass',
        spf_evaluated: 'pass',
      },
    ],
    [
      'DKIM authentication',
      'FROM dmarc_auth_dkim',
      {
        row_id: 11,
        domain: 'example.invalid',
        selector: 'selector-a',
        result: 'pass',
        human_result: null,
        period_start: 1_787_011_200,
        period_end: 1_787_097_600,
      },
    ],
    [
      'SPF authentication',
      'FROM dmarc_auth_spf',
      {
        row_id: 11,
        domain: 'bounce.invalid',
        scope: 'mfrom',
        result: 'pass',
      },
    ],
    [
      'override',
      'FROM dmarc_override',
      {
        row_id: 11,
        reason_type: 'forwarded',
        comment: null,
      },
    ],
    [
      'label',
      'FROM source_label',
      {
        label: 'transactional',
        note: null,
        is_approved: 1,
        created_at: '2026-08-17T00:00:00.000Z',
        updated_at: '2026-08-18T00:00:00.000Z',
      },
    ],
  ])(
    'validates all returned %s rows before applying the response bound',
    async (_collection, marker, template) => {
      const database = fixtureDatabase('tenant-a', []);
      const originalAll = database.all.bind(database);
      database.all = <T>(query: SourceQuery): Promise<readonly T[]> => {
        if (!query.sql.includes(marker)) return originalAll<T>(query);
        return rows<T>(
          Array.from({ length: 101 }, (_, index) => ({
            ...template,
            tenant_id: index === 100 ? 'tenant-b' : 'tenant-a',
          })),
        );
      };

      await expect(
        loadSourceDrilldown(database, 'tenant-a', '192.0.2.45'),
      ).rejects.toThrow('cross-tenant');
    },
  );

  it('fails closed when any returned child crosses the tenant boundary', async () => {
    await expect(
      loadSourceDrilldown(
        fixtureDatabase('tenant-b', []),
        'tenant-a',
        '192.0.2.45',
      ),
    ).rejects.toThrow('cross-tenant');
  });

  it('rejects an empty scope before preparing storage work', async () => {
    const captures: CapturedQuery[] = [];
    await expect(
      loadSourceDrilldown(
        fixtureDatabase('tenant-a', captures),
        ' ',
        '192.0.2.45',
      ),
    ).rejects.toThrow('tenantId');
    expect(captures).toHaveLength(0);
  });

  it('upserts only the generic label fields supported by the applied schema', async () => {
    const captures: CapturedQuery[] = [];
    const database = fixtureDatabase('tenant-a', captures);

    await saveSourceLabel(database, {
      tenantId: 'tenant-a',
      sourceIp: '192.0.2.45',
      label: ' transactional ',
      note: 'Expected sender',
      isApproved: true,
      updatedAt: '2026-08-18T12:00:00.000Z',
    });

    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toContain(
      'ON CONFLICT (tenant_id, source_ip, label)',
    );
    expect(captures[0]?.params).toEqual([
      'tenant-a',
      '192.0.2.45',
      'transactional',
      'Expected sender',
      1,
      '2026-08-18T12:00:00.000Z',
      '2026-08-18T12:00:00.000Z',
    ]);
  });
});

function fixtureDatabase(
  childTenantId: string,
  captures: CapturedQuery[],
): SourceDatabase {
  return {
    first<T>(query: SourceQuery): Promise<T | null> {
      captures.push(query);
      return Promise.resolve({
        tenant_id: 'tenant-a',
        ip: '192.0.2.45',
        ptr: 'mail.example.invalid',
        fcrdns_ok: 1,
        asn: 64_500,
        as_org: 'Example Network',
        provider_key: null,
        classification: null,
        first_seen: '2026-08-01T00:00:00.000Z',
        last_seen: '2026-08-18T00:00:00.000Z',
      } as T);
    },
    all<T>(query: SourceQuery): Promise<readonly T[]> {
      captures.push(query);
      if (query.sql.includes('row.count AS message_count')) {
        return rows<T>([
          {
            tenant_id: childTenantId,
            row_id: 11,
            report_id: 7,
            policy_domain: 'example.invalid',
            period_start: 1_787_011_200,
            period_end: 1_787_097_600,
            message_count: 40,
            disposition: 'none',
            dkim_evaluated: 'pass',
            spf_evaluated: 'fail',
          },
        ]);
      }
      if (query.sql.includes('FROM dmarc_auth_dkim')) {
        return rows<T>([
          {
            tenant_id: childTenantId,
            row_id: 11,
            domain: 'example.invalid',
            selector: ' Selector-A ',
            result: 'pass',
            human_result: null,
            period_start: 1_787_011_200,
            period_end: 1_787_097_600,
          },
        ]);
      }
      if (query.sql.includes('FROM dmarc_auth_spf')) {
        return rows<T>([
          {
            tenant_id: childTenantId,
            row_id: 11,
            domain: 'bounce.invalid',
            scope: 'mfrom',
            result: 'pass',
          },
        ]);
      }
      if (query.sql.includes('FROM dmarc_override')) {
        return rows<T>([
          {
            tenant_id: childTenantId,
            row_id: 11,
            reason_type: 'arc',
            comment: 'receiver-specific',
          },
        ]);
      }
      return rows<T>([
        {
          tenant_id: childTenantId,
          label: 'transactional',
          note: 'Expected sender',
          is_approved: 1,
          created_at: '2026-08-17T00:00:00.000Z',
          updated_at: '2026-08-18T00:00:00.000Z',
        },
      ]);
    },
    run(query: SourceQuery): Promise<void> {
      captures.push(query);
      return Promise.resolve();
    },
  };
}

function inventoryDatabase(
  returnedRows: readonly object[],
  captures: CapturedQuery[],
): SourceDatabase {
  return {
    first<T>(): Promise<T | null> {
      return Promise.resolve(null);
    },
    all<T>(query: SourceQuery): Promise<readonly T[]> {
      captures.push(query);
      return rows<T>(returnedRows);
    },
    run(): Promise<void> {
      return Promise.resolve();
    },
  };
}

function inventoryRow(
  tenantId: string,
  index: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    ip: `192.0.2.${String(index + 1)}`,
    ptr: null,
    fcrdns_ok: null,
    asn: 64_500,
    as_org: 'Example Network',
    provider_key: null,
    classification: null,
    first_seen: '2026-08-01T00:00:00.000Z',
    last_seen: '2026-08-18T00:00:00.000Z',
    message_count: index + 1,
  };
}

function rows<T>(values: readonly object[]): Promise<readonly T[]> {
  return Promise.resolve(values as readonly T[]);
}
