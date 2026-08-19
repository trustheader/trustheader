import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import {
  assessForwarding,
  presentOverrideReason,
} from '../../../src/features/sources/model';
import SourceDrilldown from '../../../src/features/sources/source-drilldown.jsx';
import SourceInventory from '../../../src/features/sources/source-inventory.jsx';

describe('source inventory component', () => {
  it('provides a real ASN control and renders only the selected network', () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [
          source('192.0.2.1', 64_500, 'Example Network', 20),
          source('2001:db8::1', 64_501, 'Second Network', 10),
        ],
        selectedAsn: 64_501,
        onAsnChange: vi.fn(),
      }),
    );

    expect(markup).toContain('Filter sources by ASN');
    expect(markup).toContain('AS64501 · Second Network');
    expect(markup).toContain('2001:db8::1');
    expect(markup).not.toContain('href="/sources/192.0.2.1"');
  });

  it('renders an explicit notice when the inventory is truncated', () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [source('192.0.2.1', 64_500, 'Example Network', 20)],
        truncated: true,
        selectedAsn: 'all',
        onAsnChange: vi.fn(),
      }),
    );

    expect(markup).toContain('Showing the first 100 sources');
    expect(markup).toContain('inventory is truncated');
  });
});

describe('source drilldown component', () => {
  it('renders selectors, raw auth, unknown overrides, heuristic limits, and operator actions', () => {
    const history = [
      {
        rowId: 11,
        reportId: 7,
        policyDomain: 'example.invalid',
        periodStart: 1_787_011_200,
        periodEnd: 1_787_097_600,
        messageCount: 40,
        disposition: 'none',
        dkimEvaluated: 'pass',
        spfEvaluated: 'fail',
        dkimAuthResults: [
          {
            domain: 'example.invalid',
            selector: 'selector-a',
            scope: null,
            result: 'pass',
            humanResult: null,
          },
        ],
        spfAuthResults: [],
        overrideReasons: [presentOverrideReason('arc', 'receiver-specific')],
      },
    ];
    const markup = renderToStaticMarkup(
      createElement(SourceDrilldown, {
        data: {
          source: source('192.0.2.1', 64_500, 'Example Network', 40),
          history,
          selectors: [
            {
              domain: 'example.invalid',
              selector: 'selector-a',
              firstSeen: 1_787_011_200,
              lastSeen: 1_787_097_600,
              results: ['pass'],
            },
          ],
          labels: [
            {
              label: 'transactional',
              note: 'Expected sender',
              isApproved: true,
              createdAt: '2026-08-17T00:00:00.000Z',
              updatedAt: '2026-08-18T00:00:00.000Z',
            },
          ],
          historyScope: 'retained-detail-window',
          detailTruncated: false,
        },
        forwarding: assessForwarding(history),
        onApprove: vi.fn(),
        onTag: vi.fn(),
        onMarkThirdParty: vi.fn(),
        onForwardingDecision: vi.fn(),
        historyHasMore: true,
        historyError: 'temporary failure',
        onLoadMoreHistory: vi.fn(),
      }),
    );

    expect(markup).toContain('Full retained detail history');
    expect(markup).toContain('DKIM selectors seen from this source');
    expect(markup).toContain('selector-a');
    expect(markup).toContain('DKIM selector-a.example.invalid: pass');
    expect(markup).toContain('Unrecognised override: arc');
    expect(markup).toContain('receiver-specific');
    expect(markup).toContain('Heuristic, not certainty');
    expect(markup).toContain('Most failure traffic is forwarding, not attack');
    expect(markup).toContain('Confirm classification');
    expect(markup).toContain('Reject classification');
    expect(markup).toContain('Approve source');
    expect(markup).toContain('Mark third-party');
    expect(markup).toContain('Load older observations');
    expect(markup).toContain('Use the button to retry');
  });
});

function source(ip, asn, networkOperator, messageCount) {
  return {
    ip,
    ptr: null,
    fcrdnsOk: null,
    asn,
    networkOperator,
    providerKey: null,
    automaticClassification: null,
    firstSeen: '2026-08-01T00:00:00.000Z',
    lastSeen: '2026-08-18T00:00:00.000Z',
    messageCount,
  };
}
