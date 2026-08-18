import { describe, expect, it } from 'vitest';
import {
  ConcurrentAssessmentRunError,
  createAssessmentOrchestrator,
  type AssessmentRunResult,
} from '../../src/assessment/orchestrator';
import {
  createCheckRegistry,
  defineCheck,
} from '../../src/assessment/registry';
import type { CheckRegistry } from '../../src/assessment/registry';
import type { Finding } from '../../src/shared/types';

describe('assessment run orchestration', () => {
  it('returns a complete on-demand run containing every registry finding', async () => {
    const registry = registryWith([
      finding('spf-record', 'pass'),
      finding('dmarc-policy', 'warn'),
    ]);
    const times = [1_000, 1_025];
    const orchestrator = createAssessmentOrchestrator(registry, {
      clock: () => times.shift() ?? 1_025,
    });

    const result = await orchestrator.runOnDemand(context('mail.example'));

    expect(result).toMatchObject<Partial<AssessmentRunResult>>({
      domain: 'mail.example',
      trigger: 'on-demand',
      completeness: 'complete',
      startedAt: 1_000,
      finishedAt: 1_025,
      durationMs: 25,
      missingCheckIds: [],
      duplicateCheckIds: [],
      unexpectedCheckIds: [],
      errorCheckIds: [],
      skippedCheckIds: [],
    });
    expect(result.findings.map(({ checkId }) => checkId)).toEqual([
      'dmarc-policy',
      'spf-record',
    ]);
  });

  it('passes only the narrowed assessment context to the registry', async () => {
    const base = registryWith([finding('spf-record', 'pass')]);
    let receivedContext: unknown;
    const registry: CheckRegistry = {
      checks: base.checks,
      plugins: base.plugins,
      run: (received) => {
        receivedContext = received;
        return Promise.resolve([finding('spf-record', 'pass')]);
      },
    };
    const resolver = {
      query: () => Promise.reject(new Error('DNS is not used by this test.')),
    };
    const rawContext = {
      domain: 'Mail.Example.',
      resolver,
      untrustedExtra: 'must not reach checks',
    };

    await createAssessmentOrchestrator(registry).runOnDemand(rawContext);

    expect(receivedContext).toEqual({
      domain: 'Mail.Example.',
      resolver,
    });
    expect(receivedContext).not.toBe(rawContext);
  });

  it('rejects an overlapping run for the same canonical domain', async () => {
    let releaseFirst: (() => void) | undefined;
    let announceFirst: (() => void) | undefined;
    let invocation = 0;
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    const waitForRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const registry = createCheckRegistry({
      check: {
        default: defineCheck({
          id: 'spf-record',
          category: 'spf',
          severity: 'warn',
          title: 'SPF record',
          rationale: 'A valid record is required.',
          remediation: 'Publish a valid record.',
          async run() {
            invocation += 1;
            if (invocation === 1) {
              announceFirst?.();
              await waitForRelease;
            }
            return finding('spf-record', 'pass');
          },
        }),
      },
    });
    const orchestrator = createAssessmentOrchestrator(registry);
    const first = orchestrator.runOnDemand(context('Mail.Example.'));
    await firstStarted;

    try {
      await expect(
        orchestrator.runScheduled(context('mail.example')),
      ).rejects.toBeInstanceOf(ConcurrentAssessmentRunError);
    } finally {
      releaseFirst?.();
      await first;
    }
  });

  it('classifies a structurally incomplete finding set as partial', async () => {
    const base = registryWith([finding('spf-record', 'pass')]);
    const registry: CheckRegistry = {
      checks: base.checks,
      plugins: base.plugins,
      run: () =>
        Promise.resolve([
          finding('spf-record', 'pass'),
          finding('spf-record', 'pass'),
        ]),
    };

    const result = await createAssessmentOrchestrator(registry).runScheduled(
      context('mail.example'),
    );

    expect(result.completeness).toBe('partial');
    expect(result.duplicateCheckIds).toEqual(['spf-record']);
    expect(result.trigger).toBe('scheduled');
  });

  it('classifies an execution error as partial', async () => {
    const result = await createAssessmentOrchestrator(
      registryWith([
        finding('spf-record', 'pass'),
        finding('dmarc-policy', 'error'),
      ]),
    ).runOnDemand(context('mail.example'));

    expect(result.completeness).toBe('partial');
    expect(result.errorCheckIds).toEqual(['dmarc-policy']);
  });

  it('retains skipped findings without calling the complete run partial', async () => {
    const result = await createAssessmentOrchestrator(
      registryWith([
        finding('spf-record', 'pass'),
        finding('dmarc-policy', 'skipped'),
      ]),
    ).runOnDemand(context('mail.example'));

    expect(result.completeness).toBe('complete');
    expect(result.skippedCheckIds).toEqual(['dmarc-policy']);
    expect(result.findings).toHaveLength(2);
  });
});

function registryWith(findings: readonly Finding[]) {
  return createCheckRegistry(
    Object.fromEntries(
      findings.map((result) => [
        result.checkId,
        {
          default: defineCheck({
            id: result.checkId,
            category: result.checkId.split('-', 1)[0] as 'spf' | 'dmarc',
            severity: 'warn',
            title: `${result.checkId} title`,
            rationale: `${result.checkId} rationale`,
            remediation: `${result.checkId} remediation`,
            run: () => Promise.resolve(result),
          }),
        },
      ]),
    ),
  );
}

function finding(checkId: string, status: Finding['status']): Finding {
  return {
    checkId,
    status,
    observed: null,
    expected: null,
    detail: null,
  };
}

function context(domain: string) {
  return {
    domain,
    resolver: {
      query: () => Promise.reject(new Error('DNS is not used by this test.')),
    },
  };
}
