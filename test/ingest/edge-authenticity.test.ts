import { describe, expect, it } from 'vitest';

import { assessReportAuthenticity } from '../../src/ingest/authenticity';

describe('report authenticity assessment', () => {
  it('flags and excludes a report whose sender authentication failed', () => {
    const assessment = assessReportAuthenticity({
      senderAuthentication: 'fail',
      reporterDomainMatch: 'supporting',
      reporterIdentityConsistency: 'supporting',
      reportPeriodPlausibility: 'supporting',
      reportVolumePlausibility: 'supporting',
    });

    expect(assessment).toMatchObject({
      confidenceScore: 60,
      flagged: true,
      excludeFromAnalyticsByDefault: true,
    });
    expect(assessment.reasons).toContainEqual(
      expect.objectContaining({ code: 'sender-authentication-failed' }),
    );
  });

  it('combines independent identity, history, period and volume signals', () => {
    const assessment = assessReportAuthenticity({
      senderAuthentication: 'pass',
      reporterDomainMatch: 'concerning',
      reporterIdentityConsistency: 'concerning',
      reportPeriodPlausibility: 'concerning',
      reportVolumePlausibility: 'concerning',
    });

    expect(assessment).toMatchObject({
      confidenceScore: 40,
      flagged: true,
      excludeFromAnalyticsByDefault: false,
    });
    expect(assessment.reasons.map((reason) => reason.code)).toEqual([
      'sender-authentication-passed',
      'reporter-domain-mismatch',
      'reporter-identity-inconsistent',
      'report-period-implausible',
      'report-volume-implausible',
    ]);
  });
});
