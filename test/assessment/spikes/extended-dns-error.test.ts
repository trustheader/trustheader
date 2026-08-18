import { expect, it, vi } from 'vitest';

import {
  captureJsonDohEvidence,
  requestWireformatEdeProbe,
} from '../../../src/assessment/spikes/extended-dns-error';
import type { DnsResponse, Resolver } from '../../../src/shared/resolver';

it('preserves observable JSON fields without inventing an EDE response field', () => {
  expect(
    captureJsonDohEvidence({
      Status: 2,
      Comment: 'validation failed',
      Answer: [],
    }),
  ).toEqual({
    status: 2,
    comment: 'validation failed',
    topLevelFields: ['Answer', 'Comment', 'Status'],
  });
  expect(captureJsonDohEvidence('not-json')).toEqual({
    status: null,
    comment: null,
    topLevelFields: [],
  });
});

it('uses the canonical resolver wireformat path for an OPT-record probe', async () => {
  const response: DnsResponse = {
    transport: 'wire',
    resolver: 'primary',
    message: new ArrayBuffer(0),
  };
  const query = vi.fn<Resolver['query']>(() => Promise.resolve(response));
  const resolver: Resolver = { query };

  await expect(
    requestWireformatEdeProbe(resolver, 'example.invalid'),
  ).resolves.toBe(response);
  expect(query).toHaveBeenCalledWith('example.invalid', 'A', {
    dnssec: true,
    transport: 'wire',
  });
});
