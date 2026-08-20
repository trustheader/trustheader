import type { JWTPayload } from 'jose';

import type { ReportEvidenceRepository } from '../features/reports/models';
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import type { IngestMessage } from '../shared/types';
import type { ReportType } from '../shared/types';
import { decodeArchiveMetadata, type ArchiveBucket } from '../storage/archive';
import { apiAccessErrorResponse, apiError, apiSuccess } from './http';

export const REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN =
  /^\/api\/v1\/reports\/([^/]+)\/authenticity-override$/u;

export interface ReportAuthenticityOverrideMutation {
  readonly tenantId: string;
  readonly reportId: number;
  readonly overrideId: string;
  readonly decision: 'include' | 'exclude' | 'clear';
  readonly reason: string;
  readonly actor: string;
  readonly at: string;
}

export type ReportAuthenticityOverrideMutationResult =
  | { readonly status: 'not-found' | 'unavailable' | 'conflict' }
  | {
      readonly status: 'applied';
      readonly replayReference: {
        readonly tenantId: string;
        readonly r2Key: string;
        readonly reportType: ReportType;
      } | null;
    };

export interface ReportAuthenticityOverrideStore {
  apply(
    mutation: ReportAuthenticityOverrideMutation,
  ): Promise<ReportAuthenticityOverrideMutationResult>;
}

export interface ReportAuthenticityDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly overrides: ReportAuthenticityOverrideStore;
  readonly evidence: ReportEvidenceRepository;
  readonly enqueueReplay: (reference: {
    readonly tenantId: string;
    readonly r2Key: string;
    readonly reportType: ReportType;
  }) => Promise<unknown>;
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
}

export async function handleReportAuthenticityRequest(
  request: Request,
  dependencies: ReportAuthenticityDependencies,
): Promise<Response> {
  let payload: JWTPayload;
  try {
    payload = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error: unknown) {
    return apiAccessErrorResponse(error);
  }
  const actor = accessIdentity(payload);
  const tenantId = dependencies.tenantId.trim();
  if (actor === null || tenantId === '') return invalidRequest();
  const url = new URL(request.url);
  const match = REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN.exec(url.pathname);
  const reportId = pathReportId(match?.[1]);
  if (
    reportId === null ||
    [...url.searchParams].length !== 0 ||
    (request.method !== 'PUT' && request.method !== 'DELETE')
  ) {
    return request.method === 'PUT' || request.method === 'DELETE'
      ? invalidRequest()
      : apiError(405, 'method-not-allowed', 'Method not allowed', {
          allow: 'PUT, DELETE',
        });
  }

  const decision = await decisionFromRequest(request);
  if (decision === null) return invalidRequest();
  const now = dependencies.now?.() ?? new Date();
  if (!Number.isFinite(now.getTime())) return internalError();
  const at = now.toISOString();
  let result: ReportAuthenticityOverrideMutationResult;
  try {
    result = await dependencies.overrides.apply({
      tenantId,
      reportId,
      overrideId: dependencies.idGenerator?.() ?? crypto.randomUUID(),
      decision: decision.decision,
      reason: decision.reason,
      actor,
      at,
    });
  } catch {
    return internalError();
  }
  switch (result.status) {
    case 'not-found':
      return apiError(404, 'resource-not-found', 'Report not found');
    case 'unavailable':
      return invalidRequest();
    case 'conflict':
      return apiError(
        409,
        'invalid-request',
        'Report disposition changed; retry the override',
      );
    case 'applied':
      if (result.replayReference !== null) {
        try {
          await dependencies.enqueueReplay(result.replayReference);
        } catch {
          // The pending outbox row is already durable. A later retry can enqueue it.
        }
      }
      break;
  }
  try {
    const evidence = await dependencies.evidence.findReportEvidence(
      tenantId,
      reportId,
    );
    return evidence === null ? internalError() : apiSuccess({ evidence });
  } catch {
    return internalError();
  }
}

export function createArchivedReplayEnqueuer(options: {
  readonly archive: ArchiveBucket;
  readonly queue: { send(message: IngestMessage): Promise<unknown> };
}): ReportAuthenticityDependencies['enqueueReplay'] {
  return async (reference): Promise<unknown> => {
    const archived = await options.archive.get(reference.r2Key);
    const metadata = decodeArchiveMetadata(archived?.customMetadata);
    if (archived === null || metadata === null) {
      throw new Error('Archived replay metadata is unavailable.');
    }
    return options.queue.send({
      tenantId: reference.tenantId,
      r2Key: reference.r2Key,
      reportTypeHint: reference.reportType,
      ...metadata,
    });
  };
}

async function decisionFromRequest(request: Request): Promise<{
  decision: 'include' | 'exclude' | 'clear';
  reason: string;
} | null> {
  if (request.method === 'DELETE') {
    return request.body === null
      ? {
          decision: 'clear',
          reason: 'Operator cleared the active authenticity override.',
        }
      : null;
  }
  if (
    request.headers
      .get('content-type')
      ?.toLowerCase()
      .startsWith('application/json') !== true
  ) {
    return null;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return null;
  }
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join(',') !== 'decision,reason'
  ) {
    return null;
  }
  const record = body as Record<string, unknown>;
  const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
  if (
    (record.decision !== 'include' && record.decision !== 'exclude') ||
    reason === '' ||
    reason.length > 1000
  ) {
    return null;
  }
  return { decision: record.decision, reason };
}

function accessIdentity(payload: JWTPayload): string | null {
  for (const key of ['email', 'common_name', 'sub']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function pathReportId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const reportId = Number(value);
  return Number.isSafeInteger(reportId) ? reportId : null;
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request is invalid');
}

function internalError(): Response {
  return apiError(500, 'internal-error', 'Internal server error');
}
