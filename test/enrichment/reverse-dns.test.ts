import { describe, expect, it, vi } from 'vitest';

import {
  classifyHostnameShape,
  resolveReverseDns,
  type SendingPlatformShape,
} from '../../src/enrichment/reverse-dns';
import type { DohJsonMessage, Resolver } from '../../src/shared/resolver';

describe('reverse DNS enrichment', () => {
  it('confirms an IPv4 PTR through the matching forward A record', async () => {
    const { resolver, query } = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'smtp-out-17.mail.example.invalid.'),
      ]),
      'smtp-out-17.mail.example.invalid|A': message([answer(1, '192.0.2.45')]),
    });

    await expect(resolveReverseDns('192.0.2.45', resolver)).resolves.toEqual({
      address: '192.0.2.45',
      state: 'confirmed',
      ptr: 'smtp-out-17.mail.example.invalid',
      forwardAddresses: ['192.0.2.45'],
      platform: 'outbound-relay' satisfies SendingPlatformShape,
      failure: null,
    });
    expect(query.mock.calls).toEqual([
      ['45.2.0.192.in-addr.arpa', 'PTR'],
      ['smtp-out-17.mail.example.invalid', 'A'],
    ]);
  });

  it('confirms compressed IPv6 against an equivalent expanded AAAA record', async () => {
    const reverse =
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa';
    const { resolver, query } = mappedResolver({
      [`${reverse}|PTR`]: message([answer(12, 'mta-4.mail.example.invalid.')]),
      'mta-4.mail.example.invalid|AAAA': message([
        answer(28, '2001:0db8:0:0:0:0:0:1'),
      ]),
    });

    await expect(resolveReverseDns('2001:db8::1', resolver)).resolves.toEqual({
      address: '2001:db8::1',
      state: 'confirmed',
      ptr: 'mta-4.mail.example.invalid',
      forwardAddresses: ['2001:db8::1'],
      platform: 'mail-transfer-agent',
      failure: null,
    });
    expect(query.mock.calls).toEqual([
      [reverse, 'PTR'],
      ['mta-4.mail.example.invalid', 'AAAA'],
    ]);
  });

  it('reports a forward mismatch separately from a missing PTR', async () => {
    const { resolver } = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'smtp.mail.example.invalid.'),
      ]),
      'smtp.mail.example.invalid|A': message([answer(1, '192.0.2.99')]),
    });

    await expect(resolveReverseDns('192.0.2.45', resolver)).resolves.toEqual({
      address: '192.0.2.45',
      state: 'forward-mismatch',
      ptr: 'smtp.mail.example.invalid',
      forwardAddresses: ['192.0.2.99'],
      platform: 'mail-transfer-agent',
      failure: 'PTR hostname did not resolve back to the source address.',
    });
  });

  it('returns a fail-open state when the PTR lookup rejects', async () => {
    const query = vi.fn<Resolver['query']>(() =>
      Promise.reject(new Error('resolver unavailable')),
    );

    await expect(resolveReverseDns('192.0.2.45', { query })).resolves.toEqual({
      address: '192.0.2.45',
      state: 'lookup-failed',
      ptr: null,
      forwardAddresses: [],
      platform: null,
      failure: 'PTR lookup failed.',
    });
  });

  it('distinguishes a failed forward lookup from an address mismatch', async () => {
    const query = vi.fn<Resolver['query']>((name, type) => {
      if (type === 'PTR') {
        return Promise.resolve({
          transport: 'json',
          resolver: 'primary',
          message: message([answer(12, 'smtp.mail.example.invalid.')]),
        });
      }
      return Promise.reject(new Error(`failed ${name}`));
    });

    await expect(resolveReverseDns('192.0.2.45', { query })).resolves.toEqual({
      address: '192.0.2.45',
      state: 'lookup-failed',
      ptr: 'smtp.mail.example.invalid',
      forwardAddresses: [],
      platform: 'mail-transfer-agent',
      failure: 'Forward-confirmation lookup failed.',
    });
  });

  it('checks multiple PTR candidates until one forward-confirms', async () => {
    const { resolver, query } = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([
        answer(12, 'old.mail.example.invalid.'),
        answer(12, 'smtp.mail.example.invalid.'),
      ]),
      'old.mail.example.invalid|A': message([answer(1, '192.0.2.99')]),
      'smtp.mail.example.invalid|A': message([answer(1, '192.0.2.45')]),
    });

    const result = await resolveReverseDns('192.0.2.45', resolver);

    expect(result).toMatchObject({
      state: 'confirmed',
      ptr: 'smtp.mail.example.invalid',
      forwardAddresses: ['192.0.2.45'],
    });
    expect(query.mock.calls).toEqual([
      ['45.2.0.192.in-addr.arpa', 'PTR'],
      ['old.mail.example.invalid', 'A'],
      ['smtp.mail.example.invalid', 'A'],
    ]);
  });

  it('reports an IPv6 forward mismatch without collapsing it into missing PTR', async () => {
    const reverse =
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa';
    const { resolver } = mappedResolver({
      [`${reverse}|PTR`]: message([answer(12, 'mta.mail.example.invalid.')]),
      'mta.mail.example.invalid|AAAA': message([answer(28, '2001:db8::2')]),
    });

    await expect(resolveReverseDns('2001:db8::1', resolver)).resolves.toEqual({
      address: '2001:db8::1',
      state: 'forward-mismatch',
      ptr: 'mta.mail.example.invalid',
      forwardAddresses: ['2001:db8::2'],
      platform: 'mail-transfer-agent',
      failure: 'PTR hostname did not resolve back to the source address.',
    });
  });

  it.each([
    ['smtp-out-17.mail.example.invalid', 'outbound-relay'],
    ['mta42.example.invalid', 'mail-transfer-agent'],
    ['static-192-0-2-45.example.invalid', 'address-derived-host'],
    ['node.example.invalid', 'unclassified'],
  ] satisfies readonly (readonly [string, SendingPlatformShape])[])(
    'classifies the generic hostname shape for %s',
    (hostname, expected) => {
      expect(classifyHostnameShape(hostname)).toBe(expected);
    },
  );

  it('records an invalid source address as a lookup failure without querying DNS', async () => {
    const query = vi.fn<Resolver['query']>();

    await expect(
      resolveReverseDns('not-an-address', { query }),
    ).resolves.toEqual({
      address: 'not-an-address',
      state: 'lookup-failed',
      ptr: null,
      forwardAddresses: [],
      platform: null,
      failure: 'Source address is invalid.',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('records an authoritative empty PTR answer as missing without a forward query', async () => {
    const { resolver, query } = mappedResolver({
      '45.2.0.192.in-addr.arpa|PTR': message([]),
    });

    await expect(resolveReverseDns('192.0.2.45', resolver)).resolves.toEqual({
      address: '192.0.2.45',
      state: 'missing-ptr',
      ptr: null,
      forwardAddresses: [],
      platform: null,
      failure: null,
    });
    expect(query.mock.calls).toEqual([['45.2.0.192.in-addr.arpa', 'PTR']]);
  });
});

function mappedResolver(responses: Readonly<Record<string, DohJsonMessage>>): {
  resolver: Resolver;
  query: ReturnType<typeof vi.fn<Resolver['query']>>;
} {
  const query = vi.fn<Resolver['query']>((name, type) =>
    Promise.resolve({
      transport: 'json',
      resolver: 'primary',
      message: responses[`${name}|${type}`] ?? message([]),
    }),
  );
  return { resolver: { query }, query };
}

function message(
  Answer: readonly { type: number; data: string }[],
): DohJsonMessage {
  return {
    Status: 0,
    Answer: Answer.map((record) => ({
      name: 'example.invalid.',
      TTL: 300,
      ...record,
    })),
  };
}

function answer(type: number, data: string) {
  return { type, data };
}
