import {
  type AnalyticsWriter,
  type RollupPoint,
  writeRollup,
} from './analytics';

export interface RollupBudget {
  remaining: number;
}

export interface RollupWriteResult {
  readonly attempted: number;
  readonly written: number;
  readonly failed: number;
  readonly overflow: number;
}

export function createRollupBudget(): RollupBudget {
  return { remaining: 250 };
}

export async function writeReportRollups(
  analytics: AnalyticsWriter,
  points: readonly RollupPoint[],
  budget: RollupBudget,
): Promise<RollupWriteResult> {
  let written = 0;
  let failed = 0;
  let overflow = 0;
  for (const point of points) {
    if (budget.remaining === 0) {
      overflow += 1;
      continue;
    }
    budget.remaining -= 1;
    try {
      await writeRollup(analytics, point);
      written += 1;
    } catch {
      failed += 1;
    }
  }
  return { attempted: points.length, written, failed, overflow };
}

export { writeRollup };
