import type { ReportType } from '../shared/types';

/**
 * Analytics Engine retains data for three months, so rollups are never the
 * system of record; permanent raw objects remain replayable source material.
 */

export interface AnalyticsWriter {
  writeDataPoint(point: {
    indexes: string[];
    blobs: string[];
    doubles: number[];
  }): void;
}

export interface RollupPoint {
  tenantId: string;
  reportType: ReportType;
  policyDomain: string;
  sourceIp: string;
  disposition: string;
  dkimEvaluated: string;
  spfEvaluated: string;
  reporterOrg: string;
  providerKey: string;
  messageCount: number;
}

export function writeRollup(
  analytics: AnalyticsWriter,
  point: RollupPoint,
): void {
  analytics.writeDataPoint({
    indexes: [`${point.tenantId}:${point.policyDomain}`],
    blobs: [
      point.reportType,
      point.policyDomain,
      point.sourceIp,
      point.disposition,
      point.dkimEvaluated,
      point.spfEvaluated,
      point.reporterOrg,
      point.providerKey,
    ],
    doubles: [point.messageCount],
  });
}

export interface SampledCount {
  _sample_interval: number;
}

export interface SampledMessageCount extends SampledCount {
  messageCount: number;
}

/** SQL expression for an exact sampled-event count. */
export const weightedCountSql = 'SUM(_sample_interval)';

/** SQL expression for the first double field, which is message_count by contract. */
export const weightedMessageSumSql = 'SUM(_sample_interval * double1)';

export function weightedCount(rows: readonly SampledCount[]): number {
  return rows.reduce((total, row) => total + row._sample_interval, 0);
}

export function weightedMessageSum(
  rows: readonly SampledMessageCount[],
): number {
  return rows.reduce(
    (total, row) => total + row._sample_interval * row.messageCount,
    0,
  );
}
