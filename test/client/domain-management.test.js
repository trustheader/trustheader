import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  buildDomainMutationBody,
  canApplyDomainChange,
  DomainChangePreviewPanel,
  DomainHealthIndicator,
} from '../../src/client/domain-management.jsx';

describe('domain health consumer', () => {
  it('renders status, staleness, and observation time accessibly', () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHealthIndicator, {
        health: {
          status: 'incomplete',
          observedAt: '2026-08-18T12:00:00.000Z',
          isStale: true,
          staleAfterHours: 36,
          actionNeededCount: 2,
          uncheckedCount: 1,
        },
      }),
    );

    expect(markup).toContain('Action needed');
    expect(markup).toContain('Stale');
    expect(markup).toContain('2 records need action');
    expect(markup).toContain('1 record could not be checked');
    expect(markup).toMatch(/aria-label="[^"]*Action needed[^"]*2026/);
    expect(markup).toMatch(/[!?✓◇]/);
  });

  it('keeps a never-checked domain distinct from an observed health state', () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHealthIndicator, { health: null }),
    );

    expect(markup).toContain('Not yet checked');
    expect(markup).toContain('aria-label="Health: Not yet checked"');
    expect(markup).toContain('aria-hidden="true">◇</span>');
    expect(markup).not.toContain('Observed');
  });
});

describe('domain mutation consumer contract', () => {
  const current = {
    ingestMode: 'central',
    isActive: true,
  };
  const modeChange = {
    ingestMode: 'per-zone',
    isActive: true,
  };

  it('uses only changed PATCH fields and previews before applying a mode change', () => {
    expect(
      buildDomainMutationBody(current, modeChange, { preview: true }),
    ).toEqual({ ingestMode: 'per-zone', preview: true });
    expect(canApplyDomainChange(current, modeChange, null, false)).toBe(false);
    expect(
      canApplyDomainChange(current, modeChange, { consequence: 'DNS' }, false),
    ).toBe(false);
    expect(
      canApplyDomainChange(current, modeChange, { consequence: 'DNS' }, true),
    ).toBe(true);
    expect(
      buildDomainMutationBody(current, modeChange, {
        acknowledgeAddressChange: true,
      }),
    ).toEqual({
      ingestMode: 'per-zone',
      acknowledgeAddressChange: true,
    });
  });

  it('renders the full preview consequence and DNS record changes', () => {
    const markup = renderToStaticMarkup(
      createElement(DomainChangePreviewPanel, {
        preview: {
          currentIngestMode: 'central',
          requestedIngestMode: 'per-zone',
          currentIsActive: true,
          requestedIsActive: true,
          currentReportAddress: 'reports.example.invalid',
          resultingReportAddress: 'example.invalid',
          effect: 'report-address-changed',
          reportTokenPreserved: true,
          requiredRecordChanges: [
            {
              action: 'update',
              record: {
                kind: 'dmarc-policy',
                name: '_dmarc.example.invalid',
                type: 'TXT',
                value: 'v=DMARC1; rua=mailto:example.invalid',
                publishedBy: 'customer',
                rationale: 'Keep aggregate reporting pointed at this domain.',
              },
              previousValue: 'v=DMARC1; rua=mailto:old.example.invalid',
            },
          ],
          consequence:
            'Receivers will use the new address after the DNS changes propagate.',
        },
        modeChanged: true,
        acknowledged: false,
        busy: false,
        canApply: false,
        onAcknowledge: () => {},
        onApply: () => {},
      }),
    );

    expect(markup).toContain('Receivers will use the new address');
    expect(markup).toContain('reports.example.invalid');
    expect(markup).toContain('example.invalid');
    expect(markup).toContain('Preserved');
    expect(markup).toContain('update');
    expect(markup).toContain('v=DMARC1; rua=mailto:old.example.invalid');
    expect(markup).toContain('requires the DNS changes shown above');
  });
});
