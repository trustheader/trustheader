import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import AssessmentSurface from '../../../src/features/assessments/assessment-surface.jsx';
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
} from '../../../src/features/assessments/projection';

describe('assessment product surface', () => {
  it('renders skipped checks, remediation, history, selector limits, and missing DNS prominently', () => {
    const run = {
      id: 2,
      policyDomain: 'example.invalid',
      startedAt: '2026-08-18T00:00:00Z',
      finishedAt: '2026-08-18T00:00:01Z',
      score: 0,
      grade: 'F',
      outcome: 'partial',
      errorCode: null,
      findings: [
        {
          checkId: 'dkim-record',
          status: 'skipped',
          severity: 'critical',
          observed: null,
          expected: 'v=DKIM1; p=...',
          detail: 'DNS lookup timed out.',
        },
      ],
    };
    const catalogue = [
      {
        id: 'dkim-record',
        category: 'dkim',
        title: 'DKIM record',
        severity: 'critical',
        whatItInspects: 'DKIM record',
        rationale: 'Mail needs a verifiable key.',
        severityJustification: 'Mail needs a verifiable key.',
        remediation: 'Publish the exact DKIM key after validating it.',
        prerequisites: [],
      },
    ];
    const selectorHealth = projectSelectorHealth(
      'example.invalid',
      [
        {
          tenantId: 'tenant-a',
          selector: 'active',
          sourceIp: '192.0.2.1',
          bucketDate: '2026-08-18',
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_184_000,
          passMessages: 0,
          totalMessages: 10,
        },
      ],
      [
        {
          domain: 'example.invalid',
          selector: 'active',
          sourceIps: ['192.0.2.1'],
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_184_000,
          dnsName: 'active._domainkey.example.invalid',
          posture: 'missing',
          record: null,
          key: null,
          stale: false,
          detail: 'No record.',
          remediation: 'Publish and overlap a replacement.',
        },
      ],
    );
    const complianceTrend = projectComplianceTrend(
      'example.invalid',
      [
        {
          bucketDate: '2026-08-18',
          policyEvaluatedDkim: 'pass',
          policyEvaluatedSpf: 'fail',
          messageCount: 10,
          sampleInterval: 1,
        },
      ],
      { rangeDays: 7, endDate: '2026-08-18' },
    );

    const markup = renderToStaticMarkup(
      createElement(AssessmentSurface, {
        history: projectAssessmentHistory([run]),
        detail: projectAssessmentDetail(run, catalogue),
        selectorHealth,
        complianceTrend,
        onRunSelect: () => undefined,
        onRangeChange: () => undefined,
      }),
    );

    expect(markup).toContain('Assessment history');
    expect(markup).toContain(
      'href="/assessments?policyDomain=example.invalid&amp;runId=2"',
    );
    expect(markup).toContain('data-status="skipped"');
    expect(markup).toContain('Skipped — not a pass.');
    expect(markup).toContain('DNS lookup timed out.');
    expect(markup).toContain('Remediation');
    expect(markup).toContain('Target or record to publish:');
    expect(markup).toContain('href="#check-catalogue-dkim-record"');
    expect(markup).toContain('id="check-catalogue-dkim-record"');
    expect(markup).toContain('data-best-effort="true"');
    expect(markup).toContain('data-complete="false"');
    expect(markup).toContain('Best-effort, incomplete selector catalogue.');
    expect(markup).toContain(
      'DNS record missing — mail using this selector fails DKIM',
    );
    expect(markup).toContain('aria-label="Compliance trend chart"');
  });
});
