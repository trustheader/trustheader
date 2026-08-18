import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_AGE_JUSTIFICATION,
  generateMtastsPolicyPreview,
} from '../../../../src/assessment/checks/mtasts/generation';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';

describe('MTA-STS policy generation', () => {
  it('returns a testing-mode preview with deterministic MX order and CRLF lines', async () => {
    const preview = await generateMtastsPolicyPreview({
      domain: 'EXAMPLE.INVALID.',
      resolver: mxResolver(
        '20 mx-b.example.invalid.',
        '10 mx-a.example.invalid.',
        '10 mx-a.example.invalid.',
      ),
    });

    expect(preview).toMatchObject({
      status: 'preview',
      requiresPublicationConfirmation: true,
      domain: 'example.invalid',
      mode: 'testing',
      mx: ['mx-a.example.invalid', 'mx-b.example.invalid'],
      maxAge: 1_209_600,
      maxAgeJustification: DEFAULT_MAX_AGE_JUSTIFICATION,
      contentType: 'text/plain',
    });
    expect(preview.body).toBe(
      'version: STSv1\r\n' +
        'mode: testing\r\n' +
        'mx: mx-a.example.invalid\r\n' +
        'mx: mx-b.example.invalid\r\n' +
        'max_age: 1209600\r\n',
    );
    expect(preview.body.replaceAll('\r\n', '')).not.toContain('\n');
  });

  it('generates a stable constrained id from the canonical policy', async () => {
    const first = await generateMtastsPolicyPreview({
      domain: 'example.invalid',
      resolver: mxResolver(
        '20 mx-b.example.invalid.',
        '10 mx-a.example.invalid.',
      ),
    });
    const second = await generateMtastsPolicyPreview({
      domain: 'example.invalid',
      resolver: mxResolver(
        '10 mx-a.example.invalid.',
        '20 mx-b.example.invalid.',
      ),
    });

    expect(first.id).toMatch(/^[a-f0-9]{16}$/);
    expect(second.id).toBe(first.id);
    expect(first.dnsRecord).toBe(`v=STSv1; id=${first.id}`);
  });

  it.each(['', 'contains-punctuation', 'a'.repeat(33)])(
    'rejects an invalid explicit policy id %j',
    async (id) => {
      await expect(
        generateMtastsPolicyPreview({
          domain: 'example.invalid',
          resolver: mxResolver('10 mx-a.example.invalid.'),
          id,
        }),
      ).rejects.toThrow('Policy id must be 1 to 32 alphanumeric characters.');
    },
  );

  it.each([-1, 31_557_601, 1.5])(
    'rejects an invalid max_age value %s',
    async (maxAge) => {
      await expect(
        generateMtastsPolicyPreview({
          domain: 'example.invalid',
          resolver: mxResolver('10 mx-a.example.invalid.'),
          maxAge,
        }),
      ).rejects.toThrow(
        'Policy max_age must be an integer from 0 to 31557600 seconds.',
      );
    },
  );

  it('uses enforce mode only after explicit promotion', async () => {
    const preview = await generateMtastsPolicyPreview({
      domain: 'example.invalid',
      resolver: mxResolver('10 mx-a.example.invalid.'),
      promoteToEnforce: true,
    });

    expect(preview).toMatchObject({
      status: 'preview',
      requiresPublicationConfirmation: true,
      mode: 'enforce',
    });
    expect(preview.body).toContain('mode: enforce\r\n');
  });
});

function mxResolver(...records: string[]): Resolver {
  return {
    query(name, type): Promise<DnsResponse> {
      return Promise.resolve({
        transport: 'json',
        resolver: 'primary',
        message: {
          Status: 0,
          Answer: records.map((data) => ({
            name,
            type: type === 'MX' ? 15 : 0,
            TTL: 300,
            data,
          })),
        },
      });
    },
  };
}
