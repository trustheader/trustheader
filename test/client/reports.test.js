import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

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

describe('TrustHeader reports screen', () => {
  it('uses the shared tab system and keeps import acceptance explicitly queued', () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: 'example.com',
        filters: { policyDomain: 'example.com' },
        reports: [],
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

    expect(markup).toContain('Reports for example.com');
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('Alignment &amp; volume');
    expect(markup).toContain('Needs triage');
    expect(markup).toContain('Queued for parsing');
    expect(markup).not.toContain('Successfully parsed');
    expect(markup).toContain('id="reports-panel"');
    expect(markup).toContain('aria-labelledby="reports-tab"');
  });

  it('builds raw download links from the tenant-scoped report ID route', () => {
    const markup = renderToStaticMarkup(
      createElement(RawDownloadLink, { reportId: 12 }),
    );

    expect(markup).toContain('href="/api/v1/reports/12/raw"');
    expect(markup).not.toContain('raw/dmarc-aggregate');
  });
});
