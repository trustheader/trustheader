import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  AlignmentBreakdownView,
  FailureReportsView,
  ReportBrowserView,
  SourceVolumeView,
} from '../../../src/features/reports/views.js';
import {
  buildAlignmentBreakdown,
  projectFailureReport,
} from '../../../src/features/reports/projections.ts';

describe('reports feature views', () => {
  it('renders a bounded source ranking with pass/fail segmentation and drilldown links', () => {
    const markup = renderToStaticMarkup(
      createElement(SourceVolumeView, {
        projection: {
          rows: [
            {
              sourceIp: '192.0.2.10',
              providerName: 'Example sender',
              totalMessages: 96,
              passMessages: 80,
              failMessages: 10,
              unknownMessages: 6,
              alignedPassRate: 88.888,
              sourceHref: '/sources/192.0.2.10',
            },
          ],
          longTail: {
            sourceCount: 48,
            totalMessages: 14,
            passMessages: 3,
            failMessages: 9,
            unknownMessages: 2,
          },
        },
      }),
    );

    expect(markup).toContain('Top sending sources');
    expect(markup).toContain('href="/sources/192.0.2.10"');
    expect(markup).toContain('80 aligned pass');
    expect(markup).toContain('10 aligned fail');
    expect(markup).toContain('6 unknown');
    expect(markup).toContain('2 unknown');
    expect(markup).toContain('48 additional sources');
  });

  it('puts raw authentication beside evaluated alignment and explains OR logic', () => {
    const projection = buildAlignmentBreakdown([
      {
        id: 7,
        sourceIp: '192.0.2.7',
        count: 15,
        headerFrom: 'example.invalid',
        dkimEvaluated: 'pass',
        spfEvaluated: 'fail',
        rawDkim: [
          {
            domain: 'signing.example.invalid',
            selector: 'selector',
            result: 'pass',
            humanResult: null,
          },
        ],
        rawSpf: [
          {
            domain: 'forwarder.invalid',
            scope: 'mfrom',
            result: 'pass',
          },
        ],
      },
    ]);
    const markup = renderToStaticMarkup(
      createElement(AlignmentBreakdownView, { projection }),
    );

    expect(markup).toContain('Raw authentication results');
    expect(markup).toContain('Evaluated alignment');
    expect(markup).toContain('DMARC still passes');
    expect(markup).toContain('common after forwarding');
    expect(markup).toContain('signing.example.invalid');
  });

  it('renders unknown alignment as excluded rather than failed', () => {
    const projection = buildAlignmentBreakdown([
      {
        id: 8,
        sourceIp: '192.0.2.8',
        count: 9,
        headerFrom: 'example.invalid',
        dkimEvaluated: 'future-value',
        spfEvaluated: 'fail',
        rawDkim: [],
        rawSpf: [],
      },
    ]);
    const markup = renderToStaticMarkup(
      createElement(AlignmentBreakdownView, { projection }),
    );

    expect(markup).toContain('Unknown');
    expect(markup).toContain('Excluded');
    expect(markup).not.toContain('9 messages passed DMARC');
  });

  it('surfaces report warnings, authenticity unknowns, unavailable downloads and triage', () => {
    const markup = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports: [
          {
            id: 12,
            reportType: 'dmarc-aggregate',
            policyDomain: 'example.invalid',
            reporterName: 'Example receiver',
            periodStart: 1_787_011_200,
            periodEnd: 1_787_097_600,
            receivedAt: '2026-08-18T00:00:00.000Z',
            recordCount: 2,
            warnings: {
              state: 'recorded',
              items: [
                {
                  code: 'missing-selector',
                  message: 'A DKIM selector was not supplied.',
                  path: 'auth_results.dkim[0].selector',
                },
              ],
            },
            authenticity: {
              state: 'unknown',
              label: 'Not recorded',
              detail: 'No persisted authenticity result is available.',
            },
            archive: {
              state: 'unavailable',
              downloadHref: null,
              detail: 'No authenticated download route is mounted.',
            },
          },
        ],
        triageItems: [
          {
            id: 4,
            reportTypeHint: 'unknown',
            detectedReportType: null,
            kind: 'unknown',
            receivedAt: '2026-08-18T01:00:00.000Z',
            errorCode: 'unrecognised-format',
            errorDetail: 'No supported report was found.',
            reprocessStatus: 'pending',
          },
        ],
      }),
    );

    expect(markup).toContain('Filter reports');
    expect(markup).toContain('missing-selector');
    expect(markup).toContain('Authenticity confidence: Not recorded');
    expect(markup).toContain('Original download unavailable');
    expect(markup).toContain('Unknown and unparsed payloads');
    expect(markup).toContain('unrecognised-format');
  });

  it('explains low failure-report volume and labels redaction explicitly', () => {
    const emptyMarkup = renderToStaticMarkup(
      createElement(FailureReportsView, { reports: [] }),
    );
    expect(emptyMarkup).toContain('Most major providers do not send');

    const report = projectFailureReport({
      id: 3,
      receivedAt: '2026-08-18T02:00:00.000Z',
      sourceIp: '192.0.2.3',
      authFailure: 'dmarc',
      identityAlignment: ['dkim'],
      originalMailFrom: {
        state: 'redacted',
        reason: 'Address minimised on ingest.',
      },
      originalRecipient: {
        state: 'redacted',
        reason: 'Recipient minimised on ingest.',
      },
      originalHeaders: { state: 'not-present' },
      aggregateCorrelation: {
        state: 'matched',
        reportId: 14,
        sourceIp: '192.0.2.3',
        messageCount: 11,
      },
    });
    const markup = renderToStaticMarkup(
      createElement(FailureReportsView, { reports: [report] }),
    );

    expect(markup).toContain('Redacted');
    expect(markup).toContain('Recipient minimised on ingest');
    expect(markup).toContain('Matched aggregate report 14');
  });
});
