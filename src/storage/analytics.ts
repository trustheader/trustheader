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

const analyticsIndexByteLimit = 96;
const textEncoder = new TextEncoder();

export async function analyticsIndex(
  tenantId: string,
  policyDomain: string,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<string> {
  const legacy = `${tenantId}:${policyDomain}`;
  if (textEncoder.encode(legacy).byteLength <= analyticsIndexByteLimit) {
    return legacy;
  }

  const tenant = textEncoder.encode(tenantId);
  const domain = textEncoder.encode(policyDomain);
  const tenantLength = textEncoder.encode(`${String(tenant.byteLength)}:`);
  const domainLength = textEncoder.encode(`${String(domain.byteLength)}:`);
  const identity = new Uint8Array(
    tenantLength.byteLength +
      tenant.byteLength +
      domainLength.byteLength +
      domain.byteLength,
  );
  let offset = 0;
  for (const part of [tenantLength, tenant, domainLength, domain]) {
    identity.set(part, offset);
    offset += part.byteLength;
  }
  const digest = new Uint8Array(await subtle.digest('SHA-256', identity));
  return `sha256-v1:${hex(digest)}`;
}

export async function writeRollup(
  analytics: AnalyticsWriter,
  point: RollupPoint,
): Promise<void> {
  analytics.writeDataPoint({
    indexes: [await analyticsIndex(point.tenantId, point.policyDomain)],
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

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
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
