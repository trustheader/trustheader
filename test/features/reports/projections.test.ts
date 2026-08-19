import { describe, expect, it } from 'vitest';

import {
  buildAlignmentBreakdown,
  filterReportBrowser,
  rankSourceVolumes,
} from '../../../src/features/reports/projections';
import type {
  AlignmentObservation,
  ReportBrowserItem,
  SourceObservation,
} from '../../../src/features/reports/models';

function source(
  sourceIp: string,
  count: number,
  dkimEvaluated: string,
  spfEvaluated: string,
): SourceObservation {
  return {
    sourceIp,
    providerName: null,
    count,
    dkimEvaluated,
    spfEvaluated,
  };
}

function alignment(
  id: number,
  count: number,
  dkimEvaluated: string,
  spfEvaluated: string,
  rawDkimResult = 'fail',
  rawSpfResult = 'fail',
): AlignmentObservation {
  return {
    id,
    sourceIp: `192.0.2.${String(id)}`,
    count,
    headerFrom: 'example.invalid',
    dkimEvaluated,
    spfEvaluated,
    rawDkim: [
      {
        domain: 'signing.example.invalid',
        selector: 'selector',
        result: rawDkimResult,
        humanResult: null,
      },
    ],
    rawSpf: [
      {
        domain: 'bounce.example.invalid',
        scope: 'mfrom',
        result: rawSpfResult,
      },
    ],
  };
}

describe('source-volume projection', () => {
  it('ranks by count-weighted volume and segments aligned pass from fail', () => {
    const projection = rankSourceVolumes(
      [
        source('192.0.2.10', 2, 'fail', 'fail'),
        source('192.0.2.20', 70, 'pass', 'fail'),
        source('192.0.2.10', 30, 'fail', 'pass'),
        source('192.0.2.30', 8, 'fail', 'fail'),
      ],
      { maxRows: 2, sourceHref: (sourceIp) => `/sources/${sourceIp}` },
    );

    expect(projection.rows).toEqual([
      {
        sourceIp: '192.0.2.20',
        providerName: null,
        totalMessages: 70,
        passMessages: 70,
        failMessages: 0,
        unknownMessages: 0,
        alignedPassRate: 100,
        sourceHref: '/sources/192.0.2.20',
      },
      {
        sourceIp: '192.0.2.10',
        providerName: null,
        totalMessages: 32,
        passMessages: 30,
        failMessages: 2,
        unknownMessages: 0,
        alignedPassRate: 93.75,
        sourceHref: '/sources/192.0.2.10',
      },
    ]);
    expect(projection.longTail).toEqual({
      sourceCount: 1,
      totalMessages: 8,
      passMessages: 0,
      failMessages: 8,
      unknownMessages: 0,
    });
  });

  it('keeps unknown evaluated values out of both pass and fail counts', () => {
    const projection = rankSourceVolumes(
      [
        source('192.0.2.40', 6, 'temperror', 'fail'),
        source('192.0.2.40', 4, 'pass', 'unknown'),
      ],
      { maxRows: 1 },
    );

    expect(projection.rows[0]).toMatchObject({
      totalMessages: 10,
      passMessages: 4,
      failMessages: 0,
      unknownMessages: 6,
      alignedPassRate: 100,
    });
  });
});

describe('authentication and alignment projection', () => {
  it('uses count-weighted OR logic for all four alignment buckets', () => {
    const projection = buildAlignmentBreakdown([
      alignment(1, 11, 'pass', 'pass', 'pass', 'pass'),
      alignment(2, 7, 'pass', 'fail', 'pass', 'pass'),
      alignment(3, 5, 'fail', 'pass', 'fail', 'pass'),
      alignment(4, 3, 'fail', 'fail', 'pass', 'pass'),
    ]);

    expect(projection.totalMessages).toBe(26);
    expect(projection.compliantMessages).toBe(23);
    expect(
      projection.buckets.map(({ key, messageCount }) => [key, messageCount]),
    ).toEqual([
      ['both', 11],
      ['dkim-only', 7],
      ['spf-only', 5],
      ['neither', 3],
    ]);
    expect(projection.details[1]?.explanation).toContain(
      'common after forwarding',
    );
    expect(projection.details[2]?.explanation).toContain('fragile');
    expect(projection.details[3]?.explanation).toContain(
      'authenticated, but its identifier did not align',
    );
  });

  it('places unknown evaluated values in an explicit excluded bucket', () => {
    const projection = buildAlignmentBreakdown([
      alignment(5, 7, 'unknown', 'fail'),
      alignment(6, 3, 'pass', 'unknown', 'pass', 'neutral'),
    ]);

    expect(projection.totalMessages).toBe(10);
    expect(projection.compliantMessages).toBe(3);
    expect(projection.unknownMessages).toBe(7);
    expect(projection.alignedPassRate).toBe(100);
    expect(projection.buckets).toContainEqual({
      key: 'unknown',
      label: 'Unknown',
      messageCount: 7,
      percentage: 70,
      compliant: null,
    });
    expect(projection.details[0]).toMatchObject({
      bucket: 'unknown',
      compliant: null,
    });
    expect(projection.details[0]?.explanation).not.toContain('DMARC fails');
  });
});

function report(
  id: number,
  overrides: Partial<ReportBrowserItem> = {},
): ReportBrowserItem {
  return {
    id,
    reportType: 'dmarc-aggregate',
    policyDomain: 'example.invalid',
    reporterName: 'Example receiver',
    periodStart: 1_787_011_200,
    periodEnd: 1_787_097_600,
    receivedAt: '2026-08-18T00:00:00.000Z',
    recordCount: 4,
    warnings: { state: 'none', items: [] },
    authenticity: {
      state: 'unknown',
      label: 'Not recorded',
      detail: 'No persisted authenticity result is available.',
    },
    archive: {
      state: 'unavailable',
      objectKey: null,
      downloadHref: null,
      detail: 'No authenticated download route is mounted.',
    },
    ...overrides,
  };
}

describe('report-browser projection', () => {
  it('filters by domain, reporter, type and overlapping period', () => {
    const reports = [
      report(1),
      report(2, {
        reportType: 'tlsrpt',
        policyDomain: 'second.invalid',
        reporterName: 'Another receiver',
        periodStart: 1_787_097_601,
        periodEnd: 1_787_184_000,
      }),
    ];

    expect(
      filterReportBrowser(reports, {
        policyDomain: 'EXAMPLE.INVALID',
        reporter: 'example',
        reportType: 'dmarc-aggregate',
        periodStart: 1_787_000_000,
        periodEnd: 1_787_050_000,
      }).map(({ id }) => id),
    ).toEqual([1]);
  });
});
