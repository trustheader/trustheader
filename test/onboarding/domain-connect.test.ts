import { describe, expect, it, vi } from 'vitest';

import {
  applyDomainConnectReadBack,
  createDomainConnectOnboarding,
  type DomainConnectAwaitingVerification,
  type DomainConnectConfiguration,
} from '../../src/onboarding/domain-connect';

const rawRecords = [
  {
    type: 'TXT',
    name: '_dmarc.customer.example.invalid',
    value: 'v=DMARC1; p=none; rua=mailto:reports@reports.example.invalid',
  },
];

function configuration(
  overrides: Partial<DomainConnectConfiguration['template']> = {},
): DomainConnectConfiguration {
  return {
    applyEndpoint:
      'https://provider.example.invalid/v2/domainTemplates/providers/provider/service/apply',
    template: {
      syncBlock: false,
      syncPubKeyDomain: 'keys.reports.example.invalid',
      records: [
        {
          type: 'TXT',
          host: '_dmarc',
          data: 'v=DMARC1; p=none; rua=%rua%',
        },
      ],
      ...overrides,
    },
    signer: { sign: () => 'synthetic-signature' },
  };
}

describe('Domain Connect onboarding', () => {
  it('keeps raw records as the primary flow when Domain Connect is unavailable', async () => {
    await expect(
      createDomainConnectOnboarding({
        rawRecords,
        domain: 'customer.example.invalid',
        rua: 'mailto:reports@reports.example.invalid',
      }),
    ).resolves.toEqual({
      status: 'raw-records',
      rawRecords,
      reason: 'unavailable',
    });
  });

  it('constructs a signed synchronous apply URL with the rua template variable', async () => {
    const sign = vi.fn((unsignedQuery: string) => {
      expect(unsignedQuery).toBe(
        'domain=customer.example.invalid&rua=mailto%3Areports%40reports.example.invalid&Key=keys.reports.example.invalid',
      );
      return 'synthetic-signature';
    });

    const result = await createDomainConnectOnboarding({
      rawRecords: [
        {
          type: 'TXT',
          name: '_dmarc.customer.example.invalid',
          value: 'v=DMARC1; p=none; rua=mailto:reports@reports.example.invalid',
        },
      ],
      domain: 'customer.example.invalid',
      rua: 'mailto:reports@reports.example.invalid',
      configuration: {
        applyEndpoint:
          'https://provider.example.invalid/v2/domainTemplates/providers/provider/service/apply',
        template: {
          syncBlock: false,
          syncPubKeyDomain: 'keys.reports.example.invalid',
          records: [
            {
              type: 'TXT',
              host: '_dmarc',
              data: 'v=DMARC1; p=none; rua=%rua%',
            },
          ],
        },
        signer: { sign },
      },
    });

    expect(result).toMatchObject({
      status: 'awaiting-redirect-verification',
      verification: { status: 'unverified' },
    });
    if (result.status !== 'awaiting-redirect-verification') {
      throw new Error('expected a configured Domain Connect flow');
    }
    expect(result.applyUrl).toBe(
      'https://provider.example.invalid/v2/domainTemplates/providers/provider/service/apply?domain=customer.example.invalid&rua=mailto%3Areports%40reports.example.invalid&Key=keys.reports.example.invalid&signature=synthetic-signature',
    );
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'blocks a synchronous wait',
      template: { syncBlock: true },
      error: 'syncBlock',
    },
    {
      label: 'uses an unsupported APEXCNAME record',
      template: {
        records: [
          { type: 'APEXCNAME', host: '@', data: 'target.example.invalid' },
        ],
      },
      error: 'APEXCNAME',
    },
    {
      label: 'omits the rua template variable',
      template: {
        records: [
          {
            type: 'TXT',
            host: '_dmarc',
            data: 'v=DMARC1; p=none',
          },
        ],
      },
      error: 'rua variable',
    },
  ])('rejects a template that $label', async ({ template, error }) => {
    await expect(
      createDomainConnectOnboarding({
        rawRecords,
        domain: 'customer.example.invalid',
        rua: 'mailto:reports@reports.example.invalid',
        configuration: configuration(template),
      }),
    ).rejects.toThrow(error);
  });

  it('stays unverified after redirect until matching DNS read-back is supplied', async () => {
    const onboarding = await createDomainConnectOnboarding({
      rawRecords,
      domain: 'customer.example.invalid',
      rua: 'mailto:reports@reports.example.invalid',
      configuration: configuration(),
    });
    if (onboarding.status !== 'awaiting-redirect-verification') {
      throw new Error('expected a configured Domain Connect flow');
    }

    const verified = applyDomainConnectReadBack(onboarding, {
      observedAt: '2026-08-20T20:00:00.000Z',
      records: rawRecords,
    });

    expect(verified.verification).toEqual({
      status: 'verified',
      observedAt: '2026-08-20T20:00:00.000Z',
    });
  });

  it('matches record type and owner name using DNS case and trailing-dot rules', async () => {
    const onboarding = await createDomainConnectOnboarding({
      rawRecords,
      domain: 'customer.example.invalid',
      rua: 'mailto:reports@reports.example.invalid',
      configuration: configuration(),
    });
    if (onboarding.status !== 'awaiting-redirect-verification') {
      throw new Error('expected a configured Domain Connect flow');
    }

    expect(
      applyDomainConnectReadBack(onboarding, {
        observedAt: '2026-08-20T20:00:00.000Z',
        records: [
          {
            type: 'txt',
            name: '_DMARC.CUSTOMER.EXAMPLE.INVALID.',
            value: rawRecords[0]?.value ?? '',
          },
        ],
      }).verification,
    ).toEqual({
      status: 'verified',
      observedAt: '2026-08-20T20:00:00.000Z',
    });
  });

  it('keeps redirect completion unverified when DNS read-back differs', async () => {
    const onboarding = await createDomainConnectOnboarding({
      rawRecords,
      domain: 'customer.example.invalid',
      rua: 'mailto:reports@reports.example.invalid',
      configuration: configuration(),
    });
    if (onboarding.status !== 'awaiting-redirect-verification') {
      throw new Error('expected a configured Domain Connect flow');
    }

    expect(
      applyDomainConnectReadBack(onboarding, {
        observedAt: '2026-08-20T20:00:00.000Z',
        records: [],
      }).verification,
    ).toEqual({
      status: 'unverified',
      reason: 'dns-readback-does-not-match-expected-records',
    });
  });

  it('requires the read-back record value to match exactly', async () => {
    const onboarding = await createDomainConnectOnboarding({
      rawRecords,
      domain: 'customer.example.invalid',
      rua: 'mailto:reports@reports.example.invalid',
      configuration: configuration(),
    });
    if (onboarding.status !== 'awaiting-redirect-verification') {
      throw new Error('expected a configured Domain Connect flow');
    }

    expect(
      applyDomainConnectReadBack(onboarding, {
        observedAt: '2026-08-20T20:00:00.000Z',
        records: [
          {
            type: 'txt',
            name: '_DMARC.CUSTOMER.EXAMPLE.INVALID.',
            value: `${rawRecords[0]?.value ?? ''} `,
          },
        ],
      }).verification,
    ).toEqual({
      status: 'unverified',
      reason: 'dns-readback-does-not-match-expected-records',
    });
  });

  it('keeps read-back unverified when no raw records were expected', () => {
    const onboarding: DomainConnectAwaitingVerification = {
      status: 'awaiting-redirect-verification',
      rawRecords: [],
      applyUrl:
        'https://provider.example.invalid/v2/domainTemplates/providers/provider/service/apply',
      verification: {
        status: 'unverified',
        reason: 'redirect-completed-awaiting-dns-readback',
      },
    };

    expect(
      applyDomainConnectReadBack(onboarding, {
        observedAt: '2026-08-20T20:00:00.000Z',
        records: [],
      }).verification,
    ).toEqual({
      status: 'unverified',
      reason: 'dns-readback-does-not-match-expected-records',
    });
  });

  it('rejects a blank injected signature', async () => {
    const configured = configuration();
    await expect(
      createDomainConnectOnboarding({
        rawRecords,
        domain: 'customer.example.invalid',
        rua: 'mailto:reports@reports.example.invalid',
        configuration: {
          ...configured,
          signer: { sign: () => ' ' },
        },
      }),
    ).rejects.toThrow('signature is required');
  });
});
