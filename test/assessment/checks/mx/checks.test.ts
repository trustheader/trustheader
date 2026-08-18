import { describe, expect, it } from 'vitest';

import hygiene from '../../../../src/assessment/checks/mx/hygiene';
import nullMx from '../../../../src/assessment/checks/mx/null';
import type { Resolver } from '../../../../src/shared/resolver';

describe('MX checks', () => {
  it('flags CNAME and address-literal MX targets as structural failures', async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === 'example.invalid' && type === 'MX') {
        return message([
          { name, type: 15, TTL: 60, data: '10 alias.invalid.' },
          { name, type: 15, TTL: 60, data: '20 192.0.2.1.' },
        ]);
      }
      if (name === 'alias.invalid' && type === 'CNAME') {
        return message([{ name, type: 5, TTL: 60, data: 'real.invalid.' }]);
      }
      if (name === 'alias.invalid' && type === 'A') {
        return message([{ name, type: 1, TTL: 60, data: '192.0.2.2' }]);
      }
      return message([]);
    });

    const finding = await hygiene.check.run({
      domain: 'example.invalid',
      resolver,
    });

    expect(finding.status).toBe('fail');
    expect(finding.detail).toContain('RFC 2181 section 10.3');
    expect(finding.detail).toContain('IP literal');
  });

  it('reports fully hardened no-mail posture and skips without report volume', async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === 'example.invalid' && type === 'MX') {
        return message([{ name, type: 15, TTL: 60, data: '0 .' }]);
      }
      if (name === 'example.invalid' && type === 'TXT') {
        return message([{ name, type: 16, TTL: 60, data: 'v=spf1 -all' }]);
      }
      if (name === '_dmarc.example.invalid' && type === 'TXT') {
        return message([
          { name, type: 16, TTL: 60, data: 'v=DMARC1; p=reject' },
        ]);
      }
      return message([]);
    });

    await expect(
      nullMx.check.run({ domain: 'example.invalid', resolver }),
    ).resolves.toMatchObject({ status: 'skipped' });
    await expect(
      nullMx.check.run({
        domain: 'example.invalid',
        resolver,
        reportVolume: 0,
      }),
    ).resolves.toMatchObject({ status: 'pass' });
    await expect(
      nullMx.check.run({
        domain: 'example.invalid',
        resolver,
        reportVolume: 1,
        intentionallyNonSending: true,
      }),
    ).resolves.toMatchObject({ status: 'fail' });
  });

  it('concatenates split TXT character strings for no-mail posture', async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === 'example.invalid' && type === 'MX') {
        return message([{ name, type: 15, TTL: 60, data: '0 .' }]);
      }
      if (name === 'example.invalid' && type === 'TXT') {
        return message([{ name, type: 16, TTL: 60, data: '"v=spf1 " "-all"' }]);
      }
      if (name === '_dmarc.example.invalid' && type === 'TXT') {
        return message([
          {
            name,
            type: 16,
            TTL: 60,
            data: '"v=DMARC1; " "p=reject"',
          },
        ]);
      }
      return message([]);
    });

    await expect(
      nullMx.check.run({
        domain: 'example.invalid',
        resolver,
        reportVolume: 0,
      }),
    ).resolves.toMatchObject({ status: 'pass' });
  });

  it('ends every incomplete no-mail posture warning with a period', async () => {
    const resolver = jsonResolver((name, type) => {
      if (name === 'example.invalid' && type === 'MX') {
        return message([{ name, type: 15, TTL: 60, data: '0 .' }]);
      }
      if (name === 'example.invalid' && type === 'TXT') {
        return message([{ name, type: 16, TTL: 60, data: 'v=spf1 -all' }]);
      }
      return message([]);
    });

    const finding = await nullMx.check.run({
      domain: 'example.invalid',
      resolver,
      reportVolume: 0,
    });

    expect(finding).toMatchObject({ status: 'warn' });
    expect(finding.detail).toBe('No-mail posture needs DMARC p=reject.');
  });

  it('uses a fresh valid random label for each wildcard probe', async () => {
    const queries: string[] = [];
    const resolver = jsonResolver((name, type) => {
      queries.push(`${name}|${type}`);
      if (name === 'example.invalid' && type === 'MX') {
        return message([
          { name, type: 15, TTL: 60, data: '10 mx1.invalid.' },
          { name, type: 15, TTL: 60, data: '20 mx2.invalid.' },
        ]);
      }
      if ((name === 'mx1.invalid' || name === 'mx2.invalid') && type === 'A') {
        return message([{ name, type: 1, TTL: 60, data: '192.0.2.1' }]);
      }
      if (
        (name === 'mx1.invalid' || name === 'mx2.invalid') &&
        type === 'AAAA'
      ) {
        return message([{ name, type: 28, TTL: 60, data: '2001:db8::1' }]);
      }
      return message([]);
    });

    await hygiene.check.run({ domain: 'example.invalid', resolver });
    await hygiene.check.run({ domain: 'example.invalid', resolver });

    const probes = queries
      .filter((query) => query.endsWith('.example.invalid|A'))
      .map((query) => query.slice(0, -2));
    expect(probes).toHaveLength(2);
    expect(new Set(probes)).toHaveLength(2);
    expect(probes).toEqual([
      expect.stringMatching(/^mx-probe-[a-f0-9]{32}\.example\.invalid$/),
      expect.stringMatching(/^mx-probe-[a-f0-9]{32}\.example\.invalid$/),
    ]);
  });
});

function jsonResolver(
  response: (
    name: string,
    type: string,
  ) => {
    Status: number;
    Answer: readonly {
      name: string;
      type: number;
      TTL: number;
      data: string;
    }[];
  },
): Resolver {
  return {
    query(name, type): Promise<never> {
      return Promise.resolve({
        transport: 'json',
        resolver: 'primary',
        message: response(name, type),
      }) as never;
    },
  };
}

function message(
  Answer: readonly { name: string; type: number; TTL: number; data: string }[],
) {
  return { Status: 0, Answer };
}
