import { describe, expect, it } from 'vitest';

import type { TenantDatabase } from '../../../src/data/tenant';
import { createD1ReportsFeatureRepository } from '../../../src/features/reports/repository';

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

function database(
  resultSets: readonly (readonly Record<string, unknown>[])[],
  captures: CapturedQuery[],
): TenantDatabase {
  let queryIndex = 0;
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

describe('reports feature repository', () => {
  it('returns a bounded, count-weighted source ranking with a long tail', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              source_ip: '192.0.2.10',
              provider_name: 'Example sender',
              total_messages: 70,
              pass_messages: 63,
              fail_messages: 7,
              unknown_messages: 0,
              source_rank: 1,
              source_count: 4,
              all_messages: 100,
              all_pass_messages: 80,
              all_fail_messages: 20,
              all_unknown_messages: 0,
            },
            {
              tenant_id: 'tenant-a',
              source_ip: '192.0.2.20',
              provider_name: null,
              total_messages: 20,
              pass_messages: 12,
              fail_messages: 8,
              unknown_messages: 0,
              source_rank: 2,
              source_count: 4,
              all_messages: 100,
              all_pass_messages: 80,
              all_fail_messages: 20,
              all_unknown_messages: 0,
            },
          ],
        ],
        captures,
      ),
    );

    await expect(
      repository.getSourceVolume('tenant-a', 'example.invalid', 2),
    ).resolves.toEqual({
      rows: [
        {
          sourceIp: '192.0.2.10',
          providerName: 'Example sender',
          totalMessages: 70,
          passMessages: 63,
          failMessages: 7,
          unknownMessages: 0,
          alignedPassRate: 90,
          sourceHref: null,
        },
        {
          sourceIp: '192.0.2.20',
          providerName: null,
          totalMessages: 20,
          passMessages: 12,
          failMessages: 8,
          unknownMessages: 0,
          alignedPassRate: 60,
          sourceHref: null,
        },
      ],
      longTail: {
        sourceCount: 2,
        totalMessages: 10,
        passMessages: 5,
        failMessages: 5,
        unknownMessages: 0,
      },
    });
    expect(captures[0]?.bindings).toEqual([
      'tenant-a',
      'tenant-a',
      'example.invalid',
      2,
    ]);
    expect(captures[0]?.sql).toMatch(/SUM\(d\.count\)/u);
  });

  it('returns unknown source volume outside the pass and fail denominator', async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              source_ip: '192.0.2.30',
              provider_name: null,
              total_messages: 10,
              pass_messages: 4,
              fail_messages: 0,
              unknown_messages: 6,
              source_rank: 1,
              source_count: 1,
              all_messages: 10,
              all_pass_messages: 4,
              all_fail_messages: 0,
              all_unknown_messages: 6,
            },
          ],
        ],
        [],
      ),
    );

    await expect(
      repository.getSourceVolume('tenant-a', 'example.invalid', 1),
    ).resolves.toMatchObject({
      rows: [
        {
          totalMessages: 10,
          passMessages: 4,
          failMessages: 0,
          unknownMessages: 6,
          alignedPassRate: 100,
        },
      ],
    });
  });

  it('loads raw and evaluated authentication side by side without a cartesian join', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              id: 41,
              source_ip: '192.0.2.10',
              count: 9,
              header_from: 'example.invalid',
              dkim_evaluated: 'fail',
              spf_evaluated: 'pass',
            },
          ],
          [
            {
              tenant_id: 'tenant-a',
              dmarc_row_id: 41,
              domain: 'signing.example.invalid',
              selector: 'selector',
              result: 'pass',
              human_result: null,
            },
          ],
          [
            {
              tenant_id: 'tenant-a',
              dmarc_row_id: 41,
              domain: 'example.invalid',
              scope: 'mfrom',
              result: 'pass',
            },
          ],
        ],
        captures,
      ),
    );

    const rows = await repository.listAlignmentObservations(
      'tenant-a',
      'example.invalid',
      10,
    );

    expect(rows[0]).toMatchObject({
      id: 41,
      dkimEvaluated: 'fail',
      spfEvaluated: 'pass',
      rawDkim: [{ result: 'pass' }],
      rawSpf: [{ result: 'pass' }],
    });
    expect(captures).toHaveLength(3);
    expect(captures.every(({ bindings }) => bindings[0] === 'tenant-a')).toBe(
      true,
    );
  });

  it('marks unavailable warning, authenticity and download data honestly', async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              id: 12,
              report_type: 'dmarc-aggregate',
              reporter_org: 'Example receiver',
              policy_domain: 'example.invalid',
              period_start: 1_787_011_200,
              period_end: 1_787_097_600,
              received_at: '2026-08-18T00:00:00.000Z',
              record_count: 2,
              r2_key: 'raw/dmarc-aggregate/2026-08-18/synthetic.xml',
            },
          ],
        ],
        [],
      ),
    );

    const [report] = await repository.listReportBrowserItems('tenant-a', {
      policyDomain: 'example.invalid',
      limit: 25,
    });

    expect(report?.warnings.state).toBe('unavailable');
    expect(report?.authenticity.state).toBe('unknown');
    expect(report?.archive.state).toBe('unavailable');
    expect(report?.archive.objectKey).toBe(
      'raw/dmarc-aggregate/2026-08-18/synthetic.xml',
    );
  });

  it('resolves a raw archive key only through a tenant-scoped report lookup', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              id: 12,
              report_type: 'dmarc-aggregate',
              r2_key: 'raw/dmarc-aggregate/2026-08-18/synthetic.xml',
            },
          ],
        ],
        captures,
      ),
    );

    await expect(
      repository.findReportArchiveReference('tenant-a', 12),
    ).resolves.toEqual({
      reportId: 12,
      reportType: 'dmarc-aggregate',
      r2Key: 'raw/dmarc-aggregate/2026-08-18/synthetic.xml',
    });
    expect(captures[0]?.bindings).toEqual(['tenant-a', 12]);
  });

  it('exposes the retained archive key on tenant-scoped triage items', async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-a',
              id: 4,
              r2_key: 'raw/unknown/2026-08-18/synthetic.eml',
              report_type_hint: 'unknown',
              detected_report_type: null,
              kind: 'unknown',
              received_at: '2026-08-18T00:00:00.000Z',
              error_code: 'unrecognised-format',
              error_detail: 'No supported report was found.',
              reprocess_status: 'pending',
            },
          ],
        ],
        captures,
      ),
    );

    await expect(
      repository.listTriageBrowserItems('tenant-a', 10),
    ).resolves.toEqual([
      {
        id: 4,
        objectKey: 'raw/unknown/2026-08-18/synthetic.eml',
        reportTypeHint: 'unknown',
        detectedReportType: null,
        kind: 'unknown',
        receivedAt: '2026-08-18T00:00:00.000Z',
        errorCode: 'unrecognised-format',
        errorDetail: 'No supported report was found.',
        reprocessStatus: 'pending',
      },
    ]);
    expect(captures[0]?.bindings).toEqual(['tenant-a', 10]);
  });

  it('fails closed when any returned row crosses the tenant boundary', async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: 'tenant-b',
              id: 1,
              report_type_hint: 'unknown',
              detected_report_type: null,
              kind: 'unknown',
              received_at: '2026-08-18T00:00:00.000Z',
              error_code: 'unrecognised-format',
              error_detail: 'No supported report was found.',
              reprocess_status: 'pending',
            },
          ],
        ],
        [],
      ),
    );

    await expect(
      repository.listTriageBrowserItems('tenant-a', 10),
    ).rejects.toThrow('tenant boundary');
  });
});
