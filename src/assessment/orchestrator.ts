import type { CheckRegistry } from './registry';
import { narrowAssessmentContext } from './context';
import type { AssessmentContext, Finding } from '../shared/types';

export type AssessmentRunTrigger = 'on-demand' | 'scheduled';
export type AssessmentRunCompleteness = 'complete' | 'partial';

export interface AssessmentRunResult {
  readonly domain: string;
  readonly trigger: AssessmentRunTrigger;
  readonly completeness: AssessmentRunCompleteness;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
  readonly findings: readonly Finding[];
  readonly missingCheckIds: readonly string[];
  readonly duplicateCheckIds: readonly string[];
  readonly unexpectedCheckIds: readonly string[];
  readonly errorCheckIds: readonly string[];
  readonly skippedCheckIds: readonly string[];
}

export interface AssessmentOrchestrator {
  runOnDemand(context: AssessmentContext): Promise<AssessmentRunResult>;
  runScheduled(context: AssessmentContext): Promise<AssessmentRunResult>;
}

export interface AssessmentOrchestratorOptions {
  readonly clock?: () => number;
}

export class ConcurrentAssessmentRunError extends Error {
  constructor(readonly domain: string) {
    super(`An assessment is already running for ${domain}.`);
    this.name = 'ConcurrentAssessmentRunError';
  }
}

export function createAssessmentOrchestrator(
  registry: CheckRegistry,
  options: AssessmentOrchestratorOptions = {},
): AssessmentOrchestrator {
  const clock = options.clock ?? Date.now;
  const activeDomains = new Set<string>();

  async function run(
    context: AssessmentContext,
    trigger: AssessmentRunTrigger,
  ): Promise<AssessmentRunResult> {
    const executionContext = narrowAssessmentContext(context);
    const { domain } = executionContext;
    const domainKey = canonicalDomain(domain);
    if (activeDomains.has(domainKey)) {
      throw new ConcurrentAssessmentRunError(domainKey);
    }
    activeDomains.add(domainKey);
    try {
      const startedAt = clock();
      const findings = await registry.run(executionContext);
      const finishedAt = clock();
      const expectedIds = new Set(registry.checks.map(({ id }) => id));
      const findingIds = new Set(findings.map(({ checkId }) => checkId));
      const findingCounts = new Map<string, number>();
      for (const { checkId } of findings) {
        findingCounts.set(checkId, (findingCounts.get(checkId) ?? 0) + 1);
      }
      const missingCheckIds = [...expectedIds]
        .filter((id) => !findingIds.has(id))
        .sort();
      const unexpectedCheckIds = [...findingIds]
        .filter((id) => !expectedIds.has(id))
        .sort();
      const duplicateCheckIds = [...findingCounts]
        .filter(([, count]) => count > 1)
        .map(([id]) => id)
        .sort();
      const errorCheckIds = findings
        .filter(({ status }) => status === 'error')
        .map(({ checkId }) => checkId)
        .sort();
      const skippedCheckIds = findings
        .filter(({ status }) => status === 'skipped')
        .map(({ checkId }) => checkId)
        .sort();

      return Object.freeze({
        domain: domainKey,
        trigger,
        completeness:
          missingCheckIds.length > 0 ||
          duplicateCheckIds.length > 0 ||
          unexpectedCheckIds.length > 0 ||
          errorCheckIds.length > 0
            ? 'partial'
            : 'complete',
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        findings: Object.freeze([...findings]),
        missingCheckIds: Object.freeze(missingCheckIds),
        duplicateCheckIds: Object.freeze(duplicateCheckIds),
        unexpectedCheckIds: Object.freeze(unexpectedCheckIds),
        errorCheckIds: Object.freeze(errorCheckIds),
        skippedCheckIds: Object.freeze(skippedCheckIds),
      });
    } finally {
      activeDomains.delete(domainKey);
    }
  }

  return Object.freeze({
    runOnDemand: (context: AssessmentContext) => run(context, 'on-demand'),
    runScheduled: (context: AssessmentContext) => run(context, 'scheduled'),
  });
}

function canonicalDomain(domain: string): string {
  return domain.toLowerCase().replace(/\.$/, '');
}
