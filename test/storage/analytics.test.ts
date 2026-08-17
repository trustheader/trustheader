import { expect, it } from 'vitest';

import {
  weightedCount,
  weightedMessageSum,
  writeRollup,
} from '../../src/storage/analytics';

it('writes every rollup field at its frozen Analytics Engine position', () => {
  const points: unknown[] = [];
  const analytics = {
    writeDataPoint(point: unknown): void {
      points.push(point);
    },
  };

  writeRollup(analytics, {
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

it('weights sampled aggregate counts and message totals by _sample_interval', () => {
  const rows = [
    { _sample_interval: 4, messageCount: 2 },
    { _sample_interval: 1, messageCount: 3 },
  ];

  expect(weightedCount(rows)).toBe(5);
  expect(weightedMessageSum(rows)).toBe(11);
});
