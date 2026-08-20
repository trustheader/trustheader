import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ReportsPage, { RawDownloadLink } from '../../src/client/reports.jsx';

const emptyAlignment = {
  totalMessages: 0,
  compliantMessages: 0,
  failedMessages: 0,
  unknownMessages: 0,
  alignedPassRate: null,
  buckets: [],
  details: [],
};

const failureReportPrivacy = {
  retained: 'Authentication and domain fields are retained.',
  discarded: 'Local-parts and message content are discarded.',
  rawArchive: 'Raw failure reports expire with derived data.',
};

afterEach(() => vi.useRealTimers());

describe('TrustHeader reports screen', () => {
  it('renders the TrustHeader header, live stats, named tabs, and queued import acceptance', () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: 'example.com',
        filters: { policyDomain: 'example.com' },
        reports: [],
        failureReports: [],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [
          {
            id: 'one',
            fileName: 'report.xml',
            state: 'complete',
            outcome: {
              source: 'operator-upload',
              objectKey:
                'raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml',
              detectedFormat: 'dmarc-aggregate',
              rawSize: 42,
              sha256: 'a'.repeat(64),
              queued: true,
              rejectedReason: null,
            },
          },
        ],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain('<h1>Reports</h1>');
    expect(markup).toContain(
      'Ingested reports, count-weighted alignment, and anything still waiting on triage, for example.com.',
    );
    expect(markup).toContain('Reports shown');
    expect(markup).toContain('Records processed');
    expect(markup).toContain('Unresolved payloads');
    expect(markup).toContain('Failure reports shown');
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('Ingested reports');
    expect(markup).toContain('Alignment &amp; volume');
    expect(markup).toContain('Needs triage');
    expect(markup).toContain('Queued for parsing');
    expect(markup).not.toContain('Successfully parsed');
    expect(markup).toContain('id="reports-panel"');
    expect(markup).toContain('aria-labelledby="reports-tab"');
    expect(markup).toContain('data-panel="report-import"');
    expect(markup).toContain('data-panel="ingested-reports"');
    expect(markup).toContain('data-panel="triage-items"');
  });

  it('derives every stat from the supplied report and triage data', () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: 'example.com',
        filters: { policyDomain: 'example.com' },
        reports: [
          reportForStats('dmarc-aggregate', 12, 1),
          reportForStats('dmarc-failure', 3, 2),
        ],
        failureReports: [failureReportForStats()],
        failureReportPrivacy,
        triageItems: [{ id: 1 }, { id: 2 }],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain('data-stat="ingested"');
    expect(markup).toContain('data-stat="records"');
    expect(markup).toContain('data-stat="unresolved"');
    expect(markup).toContain('data-stat="failures"');
    expect(markup.match(/class="stat-card-value">2<\/p>/gu)).toHaveLength(2);
    expect(markup).toContain('class="stat-card-value">15</p>');
    expect(markup).toContain('class="stat-card-value">1</p>');
    expect(markup).not.toContain('187');
    expect(markup).not.toContain('28,109');
  });

  it('counts every report in the visible filtered page', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: 'example.com',
        filters: { policyDomain: 'example.com' },
        reports: [
          reportForStats('dmarc-aggregate', 12, 1, '2026-08-19T12:00:00.000Z'),
          reportForStats('dmarc-aggregate', 20, 2, '2026-07-01T12:00:00.000Z'),
        ],
        failureReports: [
          failureReportForStats('2026-08-19T12:00:00.000Z'),
          failureReportForStats('2026-07-01T12:00:00.000Z'),
        ],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toMatch(
      /data-stat="ingested"[^]*?class="stat-card-value">2<\/p>/u,
    );
    expect(markup).toMatch(
      /data-stat="failures"[^]*?class="stat-card-value">2<\/p>/u,
    );
  });

  it('builds raw download links from the tenant-scoped report ID route', () => {
    const markup = renderToStaticMarkup(
      createElement(RawDownloadLink, { reportId: 12 }),
    );

    expect(markup).toContain('href="/api/v1/reports/12/raw"');
    expect(markup).not.toContain('raw/dmarc-aggregate');
  });
});

function reportForStats(
  reportType,
  recordCount,
  id,
  receivedAt = '2026-08-19T12:00:00.000Z',
) {
  return {
    id,
    reportType,
    policyDomain: 'example.com',
    reporterName: 'Example receiver',
    periodStart: 1_700_000_000,
    periodEnd: 1_700_086_400,
    receivedAt,
    recordCount,
    warnings: { state: 'none', items: [] },
    authenticity: {
      state: 'high',
      label: 'High',
      detail: 'Authenticated report',
    },
    archive: {
      state: 'unavailable',
      objectKey: null,
      downloadHref: null,
      detail: 'Archive unavailable',
    },
  };
}

function failureReportForStats(receivedAt = '2026-08-19T12:00:00.000Z') {
  const discarded = {
    state: 'redacted',
    retainedValue: null,
    reason: 'Discarded on receipt.',
  };
  return {
    id: 1,
    title: '192.0.2.3',
    receivedAt,
    authFailure: ['dmarc'],
    originalMailFrom: discarded,
    originalRecipient: discarded,
    messageBody: discarded,
    subject: discarded,
    unnamedHeaders: discarded,
    aggregateCorrelation: {
      state: 'not-found',
      detail: 'No aggregate correlation was found.',
    },
  };
}
