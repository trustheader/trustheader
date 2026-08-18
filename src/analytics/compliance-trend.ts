export type ComplianceTrendRangeDays = 7 | 30 | 90;

export interface ComplianceTrendRow {
  readonly bucketDate: string;
  readonly policyEvaluatedDkim: string;
  readonly policyEvaluatedSpf: string;
  readonly messageCount: number;
  readonly sampleInterval: number;
}

export interface ComplianceTrendPoint {
  readonly date: string;
  readonly gap: boolean;
  readonly alignedPassMessages: number | null;
  readonly totalMessages: number | null;
  readonly alignedPassRate: number | null;
}

export interface ComplianceTrendOptions {
  readonly rangeDays: number;
  readonly endDate: string;
}

export function buildComplianceTrend(
  rows: readonly ComplianceTrendRow[],
  options: ComplianceTrendOptions,
): readonly ComplianceTrendPoint[] {
  const end = parseUtcDate(options.endDate);
  if (
    options.rangeDays !== 7 &&
    options.rangeDays !== 30 &&
    options.rangeDays !== 90
  ) {
    throw new Error('Compliance trend range is unsupported.');
  }
  const start = addUtcDays(end, 1 - options.rangeDays);
  const buckets = new Map<
    string,
    { alignedPassMessages: number; totalMessages: number }
  >();

  for (const row of rows) {
    const date = formatUtcDate(parseUtcDate(row.bucketDate));
    if (
      (row.policyEvaluatedDkim !== 'pass' &&
        row.policyEvaluatedDkim !== 'fail') ||
      (row.policyEvaluatedSpf !== 'pass' &&
        row.policyEvaluatedSpf !== 'fail') ||
      !Number.isSafeInteger(row.messageCount) ||
      row.messageCount < 1 ||
      !Number.isSafeInteger(row.sampleInterval) ||
      row.sampleInterval < 1
    ) {
      throw new Error('Compliance trend row is invalid.');
    }
    const timestamp = parseUtcDate(date);
    if (timestamp < start || timestamp > end) continue;
    const weightedMessages = row.messageCount * row.sampleInterval;
    if (!Number.isSafeInteger(weightedMessages)) {
      throw new Error('Compliance trend weight exceeds safe integer range.');
    }
    const bucket = buckets.get(date) ?? {
      alignedPassMessages: 0,
      totalMessages: 0,
    };
    bucket.totalMessages += weightedMessages;
    if (
      row.policyEvaluatedDkim === 'pass' ||
      row.policyEvaluatedSpf === 'pass'
    ) {
      bucket.alignedPassMessages += weightedMessages;
    }
    if (
      !Number.isSafeInteger(bucket.alignedPassMessages) ||
      !Number.isSafeInteger(bucket.totalMessages)
    ) {
      throw new Error('Compliance trend total exceeds safe integer range.');
    }
    buckets.set(date, bucket);
  }

  return Object.freeze(
    Array.from({ length: options.rangeDays }, (_, index) => {
      const date = formatUtcDate(addUtcDays(start, index));
      const bucket = buckets.get(date);
      return bucket === undefined
        ? Object.freeze({
            date,
            gap: true,
            alignedPassMessages: null,
            totalMessages: null,
            alignedPassRate: null,
          })
        : Object.freeze({
            date,
            gap: false,
            alignedPassMessages: bucket.alignedPassMessages,
            totalMessages: bucket.totalMessages,
            alignedPassRate:
              bucket.totalMessages === 0
                ? null
                : (bucket.alignedPassMessages / bucket.totalMessages) * 100,
          });
    }),
  );
}

const DAY_MS = 24 * 60 * 60 * 1_000;

function parseUtcDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) throw new Error('Compliance trend date is invalid.');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timestamp = Date.UTC(year, month - 1, day);
  if (formatUtcDate(timestamp) !== value) {
    throw new Error('Compliance trend date is invalid.');
  }
  return timestamp;
}

function addUtcDays(timestamp: number, days: number): number {
  return timestamp + days * DAY_MS;
}

function formatUtcDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}
