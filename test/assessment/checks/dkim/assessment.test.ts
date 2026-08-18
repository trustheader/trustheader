import { describe, expect, it } from 'vitest';

import { assessDkimSelectors } from '../../../../src/assessment/checks/dkim/assessment';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';
import type { DkimSelectorObservation } from '../../../../src/storage/dkim-selectors';

describe('DKIM selector assessment', () => {
  it('classifies an observed selector with no DNS record as missing', async () => {
    const resolver = resolverReturning(dnsResponse());

    await expect(
      assessDkimSelectors(observations(), resolver),
    ).resolves.toEqual([
      expect.objectContaining({
        domain: 'example.invalid',
        selector: 'rotating-2026',
        sourceIps: ['192.0.2.10', '2001:db8::10'],
        firstSeen: 1_735_689_600,
        lastSeen: 1_767_225_600,
        dnsName: 'rotating-2026._domainkey.example.invalid',
        posture: 'missing',
      }),
    ]);
    expect(resolver.queries).toEqual([
      'rotating-2026._domainkey.example.invalid',
    ]);
  });

  it('classifies an empty public-key value as revoked', async () => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(dnsResponse('v=DKIM1; p=')),
    );

    expect(result[0]).toMatchObject({
      posture: 'revoked',
      record: { valid: true, revoked: true },
      key: { status: 'revoked', keyType: 'rsa', bits: null },
    });
    expect(result[0]?.detail).toContain('explicitly revoked');
  });

  it('flags a testing-mode key that verifiers cannot enforce', async () => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(
        dnsResponse(
          'v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=; t=y',
        ),
      ),
    );

    expect(result[0]).toMatchObject({
      posture: 'testing',
      record: { tags: { t: ['y'] } },
      key: { status: 'valid', keyType: 'ed25519', bits: 256 },
    });
    expect(result[0]?.detail).toContain('unsigned mail');
  });
});

function observations(): DkimSelectorObservation[] {
  return [
    {
      domain: 'example.invalid',
      selector: 'rotating-2026',
      sourceIp: '192.0.2.10',
      firstSeen: 1_735_689_600,
      lastSeen: 1_767_225_600,
    },
    {
      domain: 'example.invalid',
      selector: 'rotating-2026',
      sourceIp: '2001:db8::10',
      firstSeen: 1_751_328_000,
      lastSeen: 1_767_225_600,
    },
  ];
}

function dnsResponse(...records: string[]): DnsResponse {
  return {
    transport: 'json',
    resolver: 'primary',
    message: {
      Status: 0,
      Answer: records.map((data) => ({
        name: 'rotating-2026._domainkey.example.invalid.',
        type: 16,
        TTL: 300,
        data: `"${data}"`,
      })),
    },
  };
}

function resolverReturning(response: DnsResponse): Resolver & {
  readonly queries: string[];
} {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      return Promise.resolve(response);
    },
  };
}
