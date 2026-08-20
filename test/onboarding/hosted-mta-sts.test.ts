import { describe, expect, it, vi } from 'vitest';

import {
  createHostedMtaStsOnboarding,
  type CnameReadbackResolver,
} from '../../src/onboarding/hosted-mta-sts';

describe('hosted MTA-STS onboarding', () => {
  it('projects exactly three copyable CNAME obligations and verifies them actively', async () => {
    const resolver = cnameResolver({
      '_mta-sts.customer.example':
        '_mta-sts.customer.example.hosted.example.net',
      'mta-sts.customer.example': 'mta-sts.customer.example.hosted.example.net',
      '_acme-challenge.mta-sts.customer.example':
        '_acme-challenge.mta-sts.customer.example.hosted.example.net',
    });

    await expect(
      createHostedMtaStsOnboarding({
        domain: 'customer.example',
        delegationDomain: 'hosted.example.net',
        resolver,
        provisioning: {
          ownership: { status: 'active' },
          certificate: { status: 'active' },
        },
      }),
    ).resolves.toEqual({
      disclosure:
        'These CNAMEs delegate MTA-STS discovery, policy hosting, and certificate-validation renewal for mta-sts.customer.example to the hosted policy service. They do not grant access to the rest of customer.example.',
      records: [
        {
          name: '_mta-sts.customer.example',
          type: 'CNAME',
          target: '_mta-sts.customer.example.hosted.example.net',
          purpose: 'MTA-STS discovery',
          explanation:
            'Lets the hosted policy service publish the MTA-STS discovery record for customer.example.',
        },
        {
          name: 'mta-sts.customer.example',
          type: 'CNAME',
          target: 'mta-sts.customer.example.hosted.example.net',
          purpose: 'Hosted policy endpoint',
          explanation:
            'Routes MTA-STS policy fetches for customer.example to the hosted policy service.',
        },
        {
          name: '_acme-challenge.mta-sts.customer.example',
          type: 'CNAME',
          target: '_acme-challenge.mta-sts.customer.example.hosted.example.net',
          purpose: 'Certificate validation and renewal',
          explanation:
            'Lets the hosted policy service complete and renew the certificate for mta-sts.customer.example.',
        },
      ],
      verification: { status: 'verified', missing: [], unresolved: [] },
      progress: {
        ownership: 'active',
        certificate: 'active',
        ready: true,
        stalled: null,
      },
    });

    expect(resolver.query).toHaveBeenCalledTimes(3);
  });

  it('names only the missing CNAME obligations and stalls at DNS delegation', async () => {
    const resolver: CnameReadbackResolver = {
      query: vi.fn((name: string) => {
        if (name === 'mta-sts.customer.example') {
          return Promise.resolve({ status: 'absent' as const });
        }
        if (name === '_acme-challenge.mta-sts.customer.example') {
          return Promise.resolve({
            status: 'present' as const,
            target: 'wrong-target.hosted.example.net',
          });
        }
        return Promise.resolve({
          status: 'present' as const,
          target: '_mta-sts.customer.example.hosted.example.net',
        });
      }),
    };

    const onboarding = await createHostedMtaStsOnboarding({
      domain: 'customer.example',
      delegationDomain: 'hosted.example.net',
      resolver,
      provisioning: {
        ownership: { status: 'pending' },
        certificate: { status: 'pending' },
      },
    });

    expect(onboarding.verification).toMatchObject({
      status: 'incomplete',
      missing: [
        { name: 'mta-sts.customer.example' },
        { name: '_acme-challenge.mta-sts.customer.example' },
      ],
      unresolved: [],
    });
    expect(onboarding.progress).toEqual({
      ownership: 'pending',
      certificate: 'pending',
      ready: false,
      stalled: {
        step: 'dns-delegation',
        guidance:
          'Publish each named CNAME with its exact target, then verify again.',
      },
    });
  });

  it('keeps unresolved read-back distinct from missing DNS records', async () => {
    const resolver: CnameReadbackResolver = {
      query: vi.fn((name: string) => {
        if (name === '_mta-sts.customer.example') {
          return Promise.resolve({ status: 'unresolved' as const });
        }
        return Promise.resolve({
          status: 'present' as const,
          target: `${name}.hosted.example.net`,
        });
      }),
    };

    const onboarding = await createHostedMtaStsOnboarding({
      domain: 'customer.example',
      delegationDomain: 'hosted.example.net',
      resolver,
      provisioning: {
        ownership: { status: 'active' },
        certificate: { status: 'active' },
      },
    });

    expect(onboarding.verification).toMatchObject({
      status: 'unresolved',
      missing: [],
      unresolved: [{ name: '_mta-sts.customer.example' }],
    });
    expect(onboarding.progress).toEqual({
      ownership: 'active',
      certificate: 'active',
      ready: false,
      stalled: {
        step: 'dns-readback',
        guidance:
          'DNS read-back did not complete. Retry verification before treating the delegation as published.',
      },
    });
  });

  it.each([
    {
      label: 'ownership validation is pending',
      provisioning: {
        ownership: { status: 'pending' as const },
        certificate: { status: 'pending' as const },
      },
      stalled: {
        step: 'ownership-validation',
        guidance:
          'The delegation is visible, but hostname ownership validation is not active yet. Check the provider validation detail before retrying.',
      },
    },
    {
      label: 'certificate issuance is pending after ownership is active',
      provisioning: {
        ownership: { status: 'active' as const },
        certificate: { status: 'pending' as const },
      },
      stalled: {
        step: 'certificate-issuance',
        guidance:
          'Hostname ownership is active, but the certificate for the literal mta-sts hostname is not active yet. Wait for issuance or correct the provider-reported validation error.',
      },
    },
  ])(
    'shows precise progress when $label',
    async ({ provisioning, stalled }) => {
      const onboarding = await createHostedMtaStsOnboarding({
        domain: 'customer.example',
        delegationDomain: 'hosted.example.net',
        resolver: cnameResolver({
          '_mta-sts.customer.example':
            '_mta-sts.customer.example.hosted.example.net',
          'mta-sts.customer.example':
            'mta-sts.customer.example.hosted.example.net',
          '_acme-challenge.mta-sts.customer.example':
            '_acme-challenge.mta-sts.customer.example.hosted.example.net',
        }),
        provisioning,
      });

      expect(onboarding.verification.status).toBe('verified');
      expect(onboarding.progress).toMatchObject({
        ownership: provisioning.ownership.status,
        certificate: provisioning.certificate.status,
        ready: false,
        stalled,
      });
    },
  );
});

function cnameResolver(answers: Record<string, string>): CnameReadbackResolver {
  return {
    query: vi.fn((name: string) => {
      const target = answers[name];
      return Promise.resolve(
        target === undefined
          ? { status: 'absent' as const }
          : { status: 'present' as const, target },
      );
    }),
  };
}
