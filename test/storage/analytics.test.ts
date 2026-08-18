import { expect, it } from 'vitest';

import {
  analyticsIndex,
  weightedCount,
  weightedMessageSum,
  writeRollup,
} from '../../src/storage/analytics';

it('writes every rollup field at its frozen Analytics Engine position', async () => {
  const points: unknown[] = [];
  const analytics = {
    writeDataPoint(point: unknown): void {
      points.push(point);
    },
  };

  await writeRollup(analytics, {
    tenantId: 'default',
    reportType: 'dmarc-aggregate',
    policyDomain: 'example.invalid',
    sourceIp: '192.0.2.1',
    disposition: 'reject',
    dkimEvaluated: 'pass',
    spfEvaluated: 'fail',
    reporterOrg: 'Reporter',
    providerKey: 'provider',
    messageCount: 12,
  });

  expect(points).toEqual([
    {
      indexes: ['default:example.invalid'],
      blobs: [
        'dmarc-aggregate',
        'example.invalid',
        '192.0.2.1',
        'reject',
        'pass',
        'fail',
        'Reporter',
        'provider',
      ],
      doubles: [12],
    },
  ]);
});

it('preserves legacy indexes through the 96-byte boundary', async () => {
  const policyDomain = 'a'.repeat(94);

  await expect(analyticsIndex('t', policyDomain)).resolves.toBe(
    `t:${policyDomain}`,
  );
});

it('uses a bounded versioned digest above 96 UTF-8 bytes', async () => {
  const first = await analyticsIndex('tenant', 'é'.repeat(46));
  const repeated = await analyticsIndex('tenant', 'é'.repeat(46));
  const distinct = await analyticsIndex('tenan', `t${'é'.repeat(46)}`);

  expect(first).toMatch(/^sha256-v1:[0-9a-f]{64}$/);
  expect(new TextEncoder().encode(first)).toHaveLength(74);
  expect(repeated).toBe(first);
  expect(distinct).not.toBe(first);
});

it('weights sampled aggregate counts and message totals by _sample_interval', () => {
  const rows = [
    { _sample_interval: 4, messageCount: 2 },
    { _sample_interval: 1, messageCount: 3 },
  ];

  expect(weightedCount(rows)).toBe(5);
  expect(weightedMessageSum(rows)).toBe(11);
});
