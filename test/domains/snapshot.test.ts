import { describe, expect, it, vi } from 'vitest';

import { captureDomainDnsSnapshot } from '../../src/domains/snapshot';
import type { Resolver } from '../../src/shared/resolver';

function response(
  status: number,
  answers: readonly { type: number; data: string }[],
) {
  return {
    transport: 'json' as const,
    resolver: 'primary' as const,
    message: {
      Status: status,
      Answer: answers.map((answer) => ({
        name: 'ignored',
        TTL: 60,
        ...answer,
      })),
    },
  };
}

describe('domain DNS snapshot capture', () => {
  it('uses a small bounded lookup window instead of serialising the full snapshot', async () => {
    let active = 0;
    let maximumActive = 0;
    const resolver = {
      query: vi.fn(async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return response(0, []);
      }),
    } as unknown as Resolver;

    await captureDomainDnsSnapshot({
      tenantId: 'tenant-a',
      domain: 'example.invalid',
      trigger: 'onboarding',
      observedAt: '2026-08-19T00:00:00.000Z',
      resolver,
      reportingDomain: 'reports.example.invalid',
      dkimSelectors: ['selector-a'],
    });

    expect(maximumActive).toBeGreaterThan(1);
    expect(maximumActive).toBeLessThanOrEqual(4);
  });

  it('records present answers, conclusive absences, and unresolved lookups distinctly', async () => {
    const resolver = {
      query: vi.fn((name: string, type: string) => {
        if (name === '_dmarc.example.invalid') {
          return Promise.resolve(
            response(0, [{ type: 16, data: '"v=DMARC1; p=none"' }]),
          );
        }
        if (name === 'example.invalid' && type === 'MX') {
          return Promise.resolve(response(3, []));
        }
        if (name === '_mta-sts.example.invalid')
          return Promise.reject(new Error('timeout'));
        return Promise.resolve(response(0, []));
      }),
    } as unknown as Resolver;

    const snapshot = await captureDomainDnsSnapshot({
      tenantId: 'tenant-a',
      domain: 'example.invalid',
      trigger: 'onboarding',
      observedAt: '2026-08-19T00:00:00.000Z',
      resolver,
      reportingDomain: 'reports.example.invalid',
      dkimSelectors: ['selector-a'],
    });

    expect(snapshot.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lookupName: '_dmarc.example.invalid',
          state: 'present',
          value: '"v=DMARC1; p=none"',
        }),
        expect.objectContaining({
          lookupName: 'example.invalid',
          recordType: 'MX',
          state: 'absent',
        }),
        expect.objectContaining({
          lookupName: '_mta-sts.example.invalid',
          state: 'unresolved',
          errorCode: 'dns-error',
        }),
      ]),
    );
  });

  it('preserves every answer and the DKIM selector identity', async () => {
    const resolver = {
      query: vi.fn((name: string) =>
        Promise.resolve(
          name === 'selector-a._domainkey.example.invalid'
            ? response(0, [
                { type: 16, data: '"v=DKIM1; p=one"' },
                { type: 16, data: '"v=DKIM1; p=two"' },
              ])
            : response(0, []),
        ),
      ),
    } as unknown as Resolver;

    const snapshot = await captureDomainDnsSnapshot({
      tenantId: 'tenant-a',
      domain: 'example.invalid',
      trigger: 'scheduled',
      observedAt: '2026-08-19T00:00:00.000Z',
      resolver,
      reportingDomain: 'reports.example.invalid',
      dkimSelectors: ['selector-a'],
    });

    expect(
      snapshot.records.filter((record) => record.selectorKey === 'selector-a'),
    ).toMatchObject([
      { answerIndex: 0, state: 'present', value: '"v=DKIM1; p=one"' },
      { answerIndex: 1, state: 'present', value: '"v=DKIM1; p=two"' },
    ]);
  });
});
