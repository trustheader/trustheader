import { expect, it } from 'vitest';

import { cacheDnsAnswer, cacheIpEnrichment } from '../../src/storage/cache';

it('applies the documented TTL for each permitted cache class', async () => {
  const writes: { key: string; value: string; expirationTtl: number }[] = [];
  const cache = {
    put(
      key: string,
      value: string,
      options: { expirationTtl: number },
    ): Promise<void> {
      writes.push({ key, value, expirationTtl: options.expirationTtl });
      return Promise.resolve();
    },
  };

  await cacheDnsAnswer(cache, 'example.invalid:TXT', { present: true });
  await cacheDnsAnswer(cache, 'missing.invalid:TXT', { present: false });
  await cacheIpEnrichment(cache, '2001:db8::1', { asn: 64500 });

  expect(writes).toEqual([
    {
      key: 'dns/positive/example.invalid:TXT',
      value: JSON.stringify({ present: true }),
      expirationTtl: 3600,
    },
    {
      key: 'dns/negative/missing.invalid:TXT',
      value: JSON.stringify({ present: false }),
      expirationTtl: 300,
    },
    {
      key: 'enrichment/2001:db8::1',
      value: JSON.stringify({ asn: 64500 }),
      expirationTtl: 604800,
    },
  ]);
});
