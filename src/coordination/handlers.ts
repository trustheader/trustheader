import { createCachedResolver } from '../assessment/cache';
import type { AssessmentExecutionContext } from '../assessment/context';
import { loadPublicSuffixIndex } from '../assessment/checks/dmarc/public-suffix';
import assessmentRegistry from '../assessment/index';
import { createAssessmentOrchestrator } from '../assessment/orchestrator';
import type { CheckRegistry } from '../assessment/registry';
import { scoreFindings } from '../assessment/scoring';
import { createResolver } from '../shared/resolver';
import { createD1MonitoredDomainStore } from '../data/domains';
import { createD1DomainSnapshotStore } from '../data/domain-snapshots';
import { requiresExternalAuthorization } from '../domains/records';
import { captureDomainDnsSnapshot } from '../domains/snapshot';
import { createExternalAuthorizationRecord } from '../ingest/addressing';
import type { ChunkResult, LeaseKind, LeaseKindHandler } from '../shared/types';
import {
  createD1DkimSelectorDatabase,
  listDkimSelectorObservations,
} from '../storage/dkim-selectors';

export type LeaseKindHandlerRegistry = Record<LeaseKind, LeaseKindHandler>;

const ASSESSMENT_PERSISTENCE_BUDGET_MS = 1_000;

export interface LeaseHandlerEnvironment {
  readonly DB: D1Database;
  readonly CACHE: KVNamespace;
  readonly REFERENCE_DATA: R2Bucket;
  readonly DNS_RESOLVER_PRIMARY: string;
  readonly DNS_RESOLVER_SECONDARY: string;
  readonly REPORTING_DOMAIN: string;
}

export function createLeaseKindHandlerRegistry(
  env: LeaseHandlerEnvironment,
): LeaseKindHandlerRegistry {
  return {
    assessment: createAssessmentHandler(env),
    'alert-evaluation': unavailableHandler('alert-evaluation'),
    'index-refresh': unavailableHandler('index-refresh'),
    backfill: unavailableHandler('backfill'),
  };
}

function createAssessmentHandler(
  env: LeaseHandlerEnvironment,
): LeaseKindHandler {
  return {
    kind: 'assessment',
    async runChunk(ctx): Promise<ChunkResult> {
      if (ctx.cursor === null) {
        throw new Error('No assessment subject was dequeued.');
      }

      const deadline = createAssessmentDeadline(ctx.deadlineAt);
      try {
        const fetcher = createDeadlineBoundFetcher(deadline.signal);
        const resolver = createCachedResolver({
          resolver: createResolver({
            primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
            secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
            fetch: fetcher,
          }),
          cache: env.CACHE,
          policy: {
            ttlFloorSeconds: 60 * 60,
            ttlCeilingSeconds: 24 * 60 * 60,
            negativeTtlSeconds: 5 * 60,
          },
        });
        let assessmentInputs: StoredAssessmentInputs = {};
        try {
          assessmentInputs = await settleBeforeAbort(
            loadStoredAssessmentInputs(env, ctx.tenantId, ctx.cursor),
            deadline.signal,
          );
        } catch (error: unknown) {
          if (!deadline.signal.aborted) throw error;
          throw new Error('Assessment execution was aborted.', {
            cause: error,
          });
        }
        const monitoredDomain = await createD1MonitoredDomainStore(env.DB).find(
          ctx.tenantId,
          ctx.cursor,
        );
        if (monitoredDomain !== null) {
          const externalAuthorizationNames =
            monitoredDomain.ingest_mode === 'central' &&
            requiresExternalAuthorization(ctx.cursor, env.REPORTING_DOMAIN)
              ? [
                  createExternalAuthorizationRecord(
                    ctx.cursor,
                    env.REPORTING_DOMAIN,
                  ).name,
                ]
              : [];
          const snapshot = await captureDomainDnsSnapshot({
            tenantId: ctx.tenantId,
            domain: ctx.cursor,
            trigger: 'scheduled',
            observedAt: new Date().toISOString(),
            resolver,
            reportingDomain: env.REPORTING_DOMAIN,
            dkimSelectors: (
              assessmentInputs.dkimSelectorObservations ?? []
            ).map((observation) => observation.selector),
            externalAuthorizationNames,
          });
          if (deadline.signal.aborted) {
            throw new Error('Assessment execution was aborted.');
          }
          await createD1DomainSnapshotStore(env.DB).persist(snapshot);
        }
        const result = await createAssessmentOrchestrator(
          deadlineBoundRegistry(assessmentRegistry, deadline.signal),
        ).runScheduled({
          domain: ctx.cursor,
          resolver,
          fetcher,
          reportingDomain: env.REPORTING_DOMAIN,
          ...assessmentInputs,
        });
        if (deadline.signal.aborted) {
          throw new Error('Assessment execution was aborted.');
        }
        const checksById = new Map(
          assessmentRegistry.checks.map((check) => [check.id, check]),
        );
        const weightedFindings = result.findings.map((finding) => {
          const check = checksById.get(finding.checkId);
          if (check === undefined) {
            throw new Error('Assessment result contains an unknown check.');
          }
          return { finding, severity: check.severity };
        });
        const score = scoreFindings(weightedFindings);
        const outcome = result.completeness;
        const runInsert = env.DB.prepare(
          `INSERT INTO assessment_run
           (tenant_id, domain, started_at, finished_at, score, grade,
            kind, outcome, error_code)
         VALUES (?, ?, ?, ?, ?, ?, 'assessment', ?, NULL)`,
        ).bind(
          ctx.tenantId,
          result.domain,
          new Date(result.startedAt).toISOString(),
          new Date(result.finishedAt).toISOString(),
          score.score,
          score.grade,
          outcome,
        );
        await env.DB.batch([
          runInsert,
          ...weightedFindings.map(({ finding, severity }) =>
            env.DB.prepare(
              `INSERT INTO assessment_finding
                 (tenant_id, assessment_run_id, check_id, status, severity, observed, expected, detail)
               SELECT ?, id, ?, ?, ?, ?, ?, ?
               FROM assessment_run
               WHERE tenant_id = ?
               ORDER BY id DESC
               LIMIT 1`,
            ).bind(
              ctx.tenantId,
              finding.checkId,
              finding.status,
              severity,
              finding.observed,
              finding.expected,
              finding.detail,
              ctx.tenantId,
            ),
          ),
        ]);

        return { outcome, cursor: null, errorCode: null };
      } finally {
        deadline.cancel();
      }
    },
  };
}

type StoredAssessmentInputs = Partial<
  Pick<
    AssessmentExecutionContext,
    'dkimSelectorObservations' | 'publicSuffixIndex'
  >
>;

async function loadStoredAssessmentInputs(
  env: LeaseHandlerEnvironment,
  tenantId: string,
  domain: string,
): Promise<StoredAssessmentInputs> {
  const [dkimSelectorObservations, publicSuffixIndex] = await Promise.all([
    listDkimSelectorObservations(
      createD1DkimSelectorDatabase(env.DB),
      tenantId,
      domain,
    ),
    loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }).catch(
      () => undefined,
    ),
  ]);
  return {
    dkimSelectorObservations,
    ...(publicSuffixIndex === undefined ? {} : { publicSuffixIndex }),
  };
}

function settleBeforeAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Assessment execution was aborted.'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('Assessment execution was aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(
          error instanceof Error
            ? error
            : new Error('Stored assessment input loading failed.'),
        );
      },
    );
  });
}

function deadlineBoundRegistry(
  registry: CheckRegistry,
  signal: AbortSignal,
): CheckRegistry {
  return {
    checks: registry.checks,
    plugins: registry.plugins,
    run: (context) => registry.run(context, { signal }),
  };
}

function createAssessmentDeadline(deadlineAt: number): {
  readonly signal: AbortSignal;
  cancel(): void;
} {
  const controller = new AbortController();
  const delayMs = Math.max(
    0,
    Math.trunc(deadlineAt - Date.now() - ASSESSMENT_PERSISTENCE_BUDGET_MS),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (delayMs === 0) {
    controller.abort();
  } else {
    timer = setTimeout(() => {
      controller.abort();
    }, delayMs);
  }
  return {
    signal: controller.signal,
    cancel(): void {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function createDeadlineBoundFetcher(signal: AbortSignal): typeof fetch {
  return (input, init = {}) =>
    fetch(input, {
      ...init,
      signal:
        init.signal === undefined || init.signal === null
          ? signal
          : AbortSignal.any([signal, init.signal]),
    });
}

function unavailableHandler(
  kind: Exclude<LeaseKind, 'assessment'>,
): LeaseKindHandler {
  return {
    kind,
    runChunk(): Promise<ChunkResult> {
      return Promise.reject(new Error('Lease-kind handler is unavailable.'));
    },
  };
}
