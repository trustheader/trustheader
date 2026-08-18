import { expect, it, vi } from 'vitest';

import type { RollupPoint } from '../../src/storage/analytics';
import {
  createRollupBudget,
  writeReportRollups,
} from '../../src/storage/report-rollup';

it('writes every point when an invocation reaches the 250 point limit', () => {
  const analytics = { writeDataPoint: vi.fn() };
  const points = Array.from({ length: 250 }, (_, index) => rollupPoint(index));

  const result = writeReportRollups(analytics, points, createRollupBudget());

  expect(result).toEqual({
    attempted: 250,
    written: 250,
    failed: 0,
    overflow: 0,
  });
  expect(analytics.writeDataPoint).toHaveBeenCalledTimes(250);
});

it('returns an explicit overflow count instead of silently truncating point 251', () => {
  const analytics = { writeDataPoint: vi.fn() };
  const result = writeReportRollups(
    analytics,
    Array.from({ length: 251 }, (_, index) => rollupPoint(index)),
    createRollupBudget(),
  );

  expect(result).toEqual({
    attempted: 251,
    written: 250,
    failed: 0,
    overflow: 1,
  });
  expect(analytics.writeDataPoint).toHaveBeenCalledTimes(250);
});

it('isolates a rejected analytics write from the durable report outcome', () => {
  const analytics = {
    writeDataPoint(): void {
      throw new Error('analytics unavailable');
    },
  };

  expect(() =>
    writeReportRollups(analytics, [rollupPoint(0)], createRollupBudget()),
  ).not.toThrow();
  expect(
    writeReportRollups(analytics, [rollupPoint(1)], createRollupBudget()),
  ).toEqual({ attempted: 1, written: 0, failed: 1, overflow: 0 });
});

function rollupPoint(index: number): RollupPoint {
  return {
    tenantId: 'default',
    reportType: 'dmarc-aggregate',
    policyDomain: 'example.invalid',
    sourceIp: `192.0.2.${String(index % 255)}`,
    disposition: 'none',
    dkimEvaluated: 'pass',
    spfEvaluated: 'pass',
    reporterOrg: 'Synthetic Reporter',
    providerKey: '',
    messageCount: 1,
  };
}
