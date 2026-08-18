import { expect, it, vi } from 'vitest';

import {
  captureJsonDohEvidence,
  requestWireformatEdeProbe,
} from '../../../src/assessment/spikes/extended-dns-error';
import { parseWireMessage } from '../../../src/assessment/checks/dnssec/wire';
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

it('preserves the measured array-shaped Cloudflare JSON DoH Comment', () => {
  const comment = [
    'EDE(9): DNSKEY Missing no SEP matching the DS found for dnssec-failed.org.',
  ];
  const evidence = captureJsonDohEvidence({ Status: 2, Comment: comment });

  expect(evidence).toEqual({
    status: 2,
    comment,
    topLevelFields: ['Comment', 'Status'],
  });
  expect(evidence.comment).not.toBe(comment);
  expect(Object.isFrozen(evidence.comment)).toBe(true);
});

it.each([
  ['null', { Comment: null }],
  ['absent', {}],
  ['malformed scalar', { Comment: 9 }],
  ['malformed array', { Comment: ['EDE(9)', 9] }],
] as const)('keeps %s Comment evidence as null', (_label, payload) => {
  expect(captureJsonDohEvidence(payload).comment).toBeNull();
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

it('extracts an EDE option from a wire-format OPT pseudo-record', () => {
  const parsed = parseWireMessage(
    new Uint8Array([
      // Header: response, authenticated data, one question, one additional RR.
      0x00, 0x00, 0x80, 0x20, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
      // Question: example.invalid A IN.
      0x07, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x07, 0x69, 0x6e, 0x76,
      0x61, 0x6c, 0x69, 0x64, 0x00, 0x00, 0x01, 0x00, 0x01,
      // OPT RR: root name, type 41, payload size 4096, EDE option 6.
      0x00, 0x00, 0x29, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x00,
      0x0f, 0x00, 0x0e, 0x00, 0x06, 0x64, 0x6e, 0x73, 0x73, 0x65, 0x63, 0x20,
      0x62, 0x6f, 0x67, 0x75, 0x73,
    ]).buffer,
  );

  expect(parsed.authenticatedData).toBe(true);
  expect(parsed.records).toEqual([]);
  expect(parsed.extendedDnsErrors).toEqual(['EDE 6: dnssec bogus']);
});
