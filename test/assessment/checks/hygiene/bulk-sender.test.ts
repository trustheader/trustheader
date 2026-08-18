import { describe, expect, it, vi } from 'vitest';

import bulkSenderPlugin from '../../../../src/assessment/checks/hygiene/bulk-sender';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';

function txtResponse(...records: string[]): DnsResponse {
  return {
    transport: 'json',
    resolver: 'primary',
    message: {
      Status: 0,
      Answer: records.map((data) => ({
        name: 'example.test.',
        type: 16,
        TTL: 300,
        data: `"${data}"`,
      })),
    },
  };
}

describe('bulk-sender mandate check', () => {
  it('returns a per-domain checklist without passing unavailable evidence', async () => {
    const query = vi.fn<Resolver['query']>((name) =>
      Promise.resolve(
        name.startsWith('_dmarc.')
          ? txtResponse('v=DMARC1; p=none')
          : txtResponse('v=spf1 -all'),
      ),
    );

    const finding = await bulkSenderPlugin.check.run({
      domain: 'example.test',
      resolver: { query },
    });

    expect(finding.status).toBe('skipped');
    expect(finding.observed).toBe('Bulk-sender checklist for example.test');
    expect(finding.detail).toContain('SPF: pass');
    expect(finding.detail).toContain('DKIM: not-assessable');
    expect(finding.detail).toContain('DMARC: pass');
    expect(finding.detail).toContain('From alignment: not-assessable');
    expect(finding.detail).toContain('One-click unsubscribe: not-assessable');
    expect(finding.detail).toContain('PTR: not-assessable');
    expect(finding.detail).toContain('TLS delivery: not-assessable');
    expect(finding.detail).toContain(
      'Spam rate: not-assessable; requires receiver postmaster data',
    );
    expect(finding.detail).toContain(
      'Google requires Postmaster Tools spam rates below 0.30% and recommends staying below 0.10%',
    );
    expect(finding.detail).toContain(
      'Yahoo requires bulk-sender complaint rates below 0.3%',
    );
    expect(finding.detail).toContain(
      'Google scope: more than 5,000 messages/day to personal Gmail accounts',
    );
    expect(finding.detail).toContain(
      'Microsoft scope: more than 5,000 emails/day to Outlook.com consumer addresses at hotmail.com, live.com and outlook.com',
    );
    expect(finding.detail).toContain(
      'this threshold does not describe Exchange Online business recipients',
    );
    expect(finding.detail).toContain(
      'Yahoo scope: its bulk-sender requirements publish no numeric daily-volume threshold',
    );
    expect(finding.detail).toContain(
      'no direct email-authentication mandate is claimed',
    );
    expect(finding.detail).toContain('Domain volume: not-assessable');
  });

  it('assesses DKIM only when observed selectors are supplied', async () => {
    const query = vi.fn<Resolver['query']>((name) => {
      if (name.startsWith('_dmarc.')) {
        return Promise.resolve(txtResponse('v=DMARC1; p=reject'));
      }
      if (name.includes('._domainkey.')) {
        return Promise.resolve(txtResponse('v=DKIM1; k=rsa; p=YWJj'));
      }
      return Promise.resolve(txtResponse('v=spf1 -all'));
    });

    const finding = await bulkSenderPlugin.check.run({
      domain: 'example.test',
      resolver: { query },
      knownDkimSelectors: ['selector'],
    });

    expect(finding.status).toBe('skipped');
    expect(finding.detail).toContain('DKIM: pass; a key is published');
    expect(query).toHaveBeenNthCalledWith(
      2,
      'selector._domainkey.example.test',
      'TXT',
    );
  });

  it('fails when an assessable DNS mandate is missing', async () => {
    const finding = await bulkSenderPlugin.check.run({
      domain: 'example.test',
      resolver: {
        query: (name: string) =>
          Promise.resolve(
            name.startsWith('_dmarc.')
              ? txtResponse('v=DMARC1; p=none')
              : txtResponse(),
          ),
      },
    });

    expect(finding.status).toBe('fail');
    expect(finding.detail).toContain(
      'SPF: fail; one valid record was not found.',
    );
    expect(finding.detail).toContain('DMARC: pass');
  });

  it('does not infer receiver-specific threshold scope from total volume', async () => {
    const finding = await bulkSenderPlugin.check.run({
      domain: 'example.test',
      resolver: {
        query: (name: string) =>
          Promise.resolve(
            name.startsWith('_dmarc.')
              ? txtResponse('v=DMARC1; p=none')
              : txtResponse('v=spf1 -all'),
          ),
      },
      reportVolume: 5_001,
    });

    expect(finding.detail).toContain(
      'Supplied total exceeds 5,000/day; Google and Microsoft applicability remains not-assessable without provider-scoped volume.',
    );
  });

  it('keeps the no-threshold profile potentially applicable below 5,000 per day', async () => {
    const finding = await bulkSenderPlugin.check.run({
      domain: 'example.test',
      resolver: {
        query: (name: string) =>
          Promise.resolve(
            name.startsWith('_dmarc.')
              ? txtResponse('v=DMARC1; p=none')
              : txtResponse('v=spf1 -all'),
          ),
      },
      reportVolume: 5_000,
    });

    expect(finding.detail).toContain(
      'Supplied total does not exceed 5,000/day; Google and Microsoft numeric thresholds are not shown in scope, while Yahoo may still treat the sender as bulk because it publishes no numeric threshold.',
    );
  });
});
