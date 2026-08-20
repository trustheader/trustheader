import { describe, expect, it } from 'vitest';

import {
  renderStakeholderSummary,
  renderTechnicalReport,
} from '../../../src/features/exports/formats';
import type { ExportSnapshot } from '../../../src/features/exports/types';

const snapshot: ExportSnapshot = {
  scope: { kind: 'policy-domain', policyDomain: 'example.invalid' },
  period: {
    key: '2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z',
    start: '2026-08-01T00:00:00.000Z',
    end: '2026-08-02T00:00:00.000Z',
  },
  generatedAt: '2026-08-02T00:01:00.000Z',
  totals: {
    messageCount: 1200,
    alignedMessageCount: 1080,
    failedMessageCount: 120,
    reportCount: 4,
    domainsTotal: 1,
    domainsChecked: 1,
  },
  domains: [
    {
      policyDomain: 'example.invalid',
      posture: 'action-needed',
      messageCount: 1200,
      alignedPassRate: 0.9,
      reportCount: 4,
      assessmentScore: 72,
      assessmentGrade: 'C',
      criticalFindings: 1,
      warningFindings: 2,
      detail: 'A published policy needs operator review.',
    },
  ],
  findings: [
    {
      policyDomain: 'example.invalid',
      title: 'DMARC policy is not enforcing',
      status: 'fail',
      severity: 'critical',
      detail: 'Observed policy: none',
    },
  ],
  changes: [
    {
      policyDomain: 'example.invalid',
      at: '2026-08-01T12:00:00.000Z',
      description: 'Aligned pass rate changed from 96% to 90%.',
    },
  ],
};

describe('scheduled report formats', () => {
  it('renders a detailed technical report with evidence and caveats', () => {
    const report = renderTechnicalReport(snapshot);

    expect(report).toContain('# Technical DMARC report');
    expect(report).toContain('DMARC policy is not enforcing');
    expect(report).toContain('Assessment score: 72 (C)');
    expect(report).toContain('Aligned pass rate: 90%');
    expect(report).toContain(
      'This report does not infer missing data as a pass.',
    );
  });

  it('renders a concise stakeholder summary with a distinct posture answer', () => {
    const summary = renderStakeholderSummary(snapshot);

    expect(summary).toContain('DMARC posture summary');
    expect(summary).toContain('Overall: Action needed');
    expect(summary).toContain('What to do next:');
    expect(summary).not.toContain('Assessment score: 72 (C)');
    expect(summary).not.toContain('Technical DMARC report');
  });

  it('does not turn unavailable checks into a healthy stakeholder result', () => {
    const firstDomain = snapshot.domains.at(0);
    if (firstDomain === undefined)
      throw new Error('test fixture has no domain');
    const report = renderStakeholderSummary({
      ...snapshot,
      domains: [
        {
          ...firstDomain,
          posture: 'could-not-check',
          criticalFindings: 0,
          warningFindings: 0,
        },
      ],
    });

    expect(report).toContain('Overall: Could not check');
    expect(report).toContain(
      'No conclusion is drawn where data was unavailable.',
    );
  });
});
