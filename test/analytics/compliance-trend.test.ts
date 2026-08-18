import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildComplianceTrend } from '../../src/analytics/compliance-trend';
// @ts-expect-error The client component is intentionally authored as JSX.
import ComplianceTrend from '../../src/client/compliance-trend.jsx';

describe('compliance trend projection', () => {
  it('weights policy-evaluated aligned passes by messages and sample interval', () => {
    const points = buildComplianceTrend(
      [
        row('2026-08-18', 'pass', 'fail', 1, 1),
        row('2026-08-18', 'fail', 'fail', 9, 1),
        row('2026-08-18', 'fail', 'pass', 2, 4),
      ],
      { rangeDays: 7, endDate: '2026-08-18' },
    );

    expect(points.at(-1)).toEqual({
      date: '2026-08-18',
      gap: false,
      alignedPassMessages: 9,
      totalMessages: 18,
      alignedPassRate: 50,
    });
  });

  it('emits explicit null gap points for missing reporting days', () => {
    const points = buildComplianceTrend(
      [row('2026-08-12', 'pass', 'fail', 4, 1)],
      { rangeDays: 7, endDate: '2026-08-18' },
    );

    expect(points).toHaveLength(7);
    expect(points.map(({ date }) => date)).toEqual([
      '2026-08-12',
      '2026-08-13',
      '2026-08-14',
      '2026-08-15',
      '2026-08-16',
      '2026-08-17',
      '2026-08-18',
    ]);
    expect(points[1]).toEqual({
      date: '2026-08-13',
      gap: true,
      alignedPassMessages: null,
      totalMessages: null,
      alignedPassRate: null,
    });
  });

  it('renders accessible range, shape, and text cues without a fixed theme palette', () => {
    const points = buildComplianceTrend(
      [
        row('2026-08-12', 'pass', 'fail', 4, 1),
        row('2026-08-13', 'fail', 'fail', 4, 1),
        row('2026-08-17', 'pass', 'fail', 4, 1),
        row('2026-08-18', 'fail', 'fail', 4, 1),
      ],
      { rangeDays: 7, endDate: '2026-08-18' },
    );
    const markup = renderToStaticMarkup(
      createElement(ComplianceTrend, {
        points,
        rangeDays: 7,
        onRangeChange: () => undefined,
      }),
    );

    expect(markup).toContain('<select');
    expect(markup).toContain('aria-label="Compliance trend chart"');
    expect(markup).toContain('data-state="gap"');
    expect(markup).toContain('No reports');
    expect(markup).toContain('<table');
    expect(markup).toContain('currentColor');
    expect(markup).not.toMatch(/#[0-9a-f]{3,8}|rgb\(/i);

    const pathData = Array.from(
      markup.matchAll(/<path[^>]*\sd="([^"]+)"/g),
      (match) => match[1],
    );
    expect(pathData).toHaveLength(2);
  });
});

function row(
  bucketDate: string,
  policyEvaluatedDkim: 'pass' | 'fail',
  policyEvaluatedSpf: 'pass' | 'fail',
  messageCount: number,
  sampleInterval: number,
) {
  return {
    bucketDate,
    policyEvaluatedDkim,
    policyEvaluatedSpf,
    messageCount,
    sampleInterval,
  };
}
