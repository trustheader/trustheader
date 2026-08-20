import type { RolloutAssessment } from '../features/rollout';
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiAccessErrorResponse, apiError, apiSuccess } from './http';

export const ROLLOUT_PATH = '/api/v1/rollout';

export interface RolloutRepository {
  load(tenantId: string): Promise<readonly RolloutAssessment[]>;
}

export interface RolloutHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly rollout?: RolloutRepository;
}

export async function handleRolloutRequest(
  request: Request,
  dependencies: RolloutHandlerDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== 'GET') {
    return apiError(405, 'method-not-allowed', 'Method not allowed', {
      allow: 'GET',
    });
  }
  if (
    request.body !== null ||
    [...new URL(request.url).searchParams].length !== 0
  ) {
    return apiError(400, 'invalid-request', 'Request is invalid');
  }
  if (dependencies.rollout === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  try {
    const assessments = await dependencies.rollout.load(
      requiredTenant(dependencies.tenantId),
    );
    return apiSuccess({ assessments });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === '') throw new Error('rollout tenant ID is required');
  return tenantId;
}
