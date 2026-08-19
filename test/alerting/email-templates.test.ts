import { describe, expect, it } from 'vitest';

import {
  renderAlertEmail,
  type AlertEmailInput,
} from '../../src/alerting/email-templates';

const links = {
  surfaceHref: 'https://app.example.invalid/explaining-surface',
  settingsHref: 'https://app.example.invalid/alerts',
};

const inputs: readonly AlertEmailInput[] = [
  {
    kind: 'compliance-regression',
    policyDomain: 'example.com',
    previousAlignedPercent: 96.1,
    currentAlignedPercent: 81.9,
    responsibleSources: ['192.0.2.10', '192.0.2.11'],
    ...links,
  },
  {
    kind: 'new-sender',
    policyDomain: 'example.com',
    sourceIp: '192.0.2.12',
    messageCount: 340,
    observationHours: 24,
    previouslyObserved: false,
    ...links,
  },
  {
    kind: 'policy-downgrade',
    policyDomain: 'example.com',
    previousPolicy: 'p=reject',
    currentPolicy: 'p=none',
    previousRecord: 'v=DMARC1; p=reject',
    currentRecord: 'v=DMARC1; p=none',
    trustheaderInitiated: false,
    ...links,
  },
  {
    kind: 'failure-spike',
    policyDomain: 'example.com',
    mechanism: 'SPF',
    multiplier: 3.4,
    currentFailurePercent: 11.2,
    baselineFailurePercent: 3.3,
    baselineDays: 14,
    responsibleSources: ['192.0.2.13'],
    ...links,
  },
  {
    kind: 'tls-delivery',
    policyDomain: 'example.com',
    resultType: 'certificate-expired',
    mxHost: 'mx1.example.com',
    failedSessions: 17,
    reportingSenders: 2,
    ...links,
  },
  {
    kind: 'daily-digest',
    channelId: 'primary-email',
    periodStart: '2026-08-18T00:00:00.000Z',
    periodEnd: '2026-08-19T00:00:00.000Z',
    domains: [
      {
        policyDomain: 'example.com',
        state: 'healthy',
        summary: 'Verified and current',
        surfaceHref: 'https://app.example.invalid/domains/example.com',
      },
    ],
    findings: [
      {
        title: 'New sender needs review',
        detail: 'Observed in the digest period.',
        surfaceHref: 'https://app.example.invalid/sources/192.0.2.12',
      },
    ],
    ...links,
  },
];

describe('TrustHeader email templates', () => {
  it.each(inputs)(
    'renders $kind as table HTML and equivalent text',
    (input) => {
      const rendered = renderAlertEmail(input);

      expect(rendered.subject).toBeTruthy();
      expect(rendered.html).toContain('TrustHeader');
      expect(rendered.html).toContain('role="presentation"');
      expect(rendered.html).toContain('width="600"');
      expect(rendered.html).toContain(links.surfaceHref);
      expect(rendered.html).toContain(links.settingsHref);
      expect(rendered.text).toContain('TrustHeader');
      expect(rendered.text).toContain(links.surfaceHref);
      expect(rendered.text).toContain(links.settingsHref);
      expect(rendered.html).not.toContain('trustheader.io');
    },
  );

  it('marks unavailable evidence instead of turning it into zero', () => {
    const rendered = renderAlertEmail({
      kind: 'tls-delivery',
      policyDomain: 'example.com',
      resultType: 'certificate-expired',
      mxHost: null,
      failedSessions: null,
      reportingSenders: null,
      ...links,
    });

    expect(rendered.html).toContain('Unavailable');
    expect(rendered.text).toContain('Failed sessions: Unavailable');
    expect(rendered.text).not.toContain('Failed sessions: 0');
  });

  it('uses singular TLS sender copy and includes the new-sender period in HTML', () => {
    const tls = renderAlertEmail({
      kind: 'tls-delivery',
      policyDomain: 'example.com',
      resultType: 'certificate-expired',
      mxHost: 'mx1.example.com',
      failedSessions: 1,
      reportingSenders: 1,
      ...links,
    });
    expect(tls.html).toContain('1 reporting sender submitted');
    expect(tls.html).not.toContain('1 reporting senders');

    const sender = renderAlertEmail({
      kind: 'new-sender',
      policyDomain: 'example.com',
      sourceIp: '192.0.2.20',
      messageCount: 12,
      observationHours: 24,
      previouslyObserved: false,
      ...links,
    });
    expect(sender.html).toContain('Last 24 hours');
    expect(sender.text).toContain('Period: Last 24 hours');
  });

  it('renders the digest as daily with half-open boundaries and snapshotted links', () => {
    const input = inputs.at(-1);
    if (input?.kind !== 'daily-digest')
      throw new Error('digest fixture missing');
    const rendered = renderAlertEmail(input);

    expect(rendered.subject).toContain('daily');
    expect(rendered.html).toContain('Daily digest');
    expect(rendered.html).not.toContain('Weekly');
    expect(rendered.text).toContain(
      'Period: [2026-08-18T00:00:00.000Z, 2026-08-19T00:00:00.000Z)',
    );
    expect(rendered.text).toContain(
      'https://app.example.invalid/sources/192.0.2.12',
    );
  });

  it('escapes hostile persisted values in HTML', () => {
    const rendered = renderAlertEmail({
      kind: 'new-sender',
      policyDomain: '<script>alert(1)</script>.example',
      sourceIp: '192.0.2.14&x',
      messageCount: null,
      observationHours: null,
      previouslyObserved: null,
      ...links,
    });

    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
    expect(rendered.html).toContain('192.0.2.14&amp;x');
  });
});
