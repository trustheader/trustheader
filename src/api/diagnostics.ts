import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiAccessErrorResponse, apiError, apiSuccess } from './http';

export const DIAGNOSTICS_PATH = '/api/v1/diagnostics';

export interface DiagnosticsHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly now?: () => Date;
}

const WINDOW_DAYS = 30;

export async function handleDiagnosticsRequest(
  request: Request,
  dependencies: DiagnosticsHandlerDependencies,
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

  const to = dependencies.now?.() ?? new Date();
  const from = new Date(to.getTime() - WINDOW_DAYS * 86_400_000);
  return apiSuccess({
    diagnostics: Object.freeze({
      window: Object.freeze({
        days: WINDOW_DAYS,
        from: from.toISOString(),
        to: to.toISOString(),
      }),
      totals: Object.freeze({
        received: null,
        parsed: null,
        parsedRate: null,
        deduped: null,
        failed: null,
        previousFailed: null,
        unknown: null,
      }),
      alerts: Object.freeze([]),
      failureCategories: Object.freeze({
        malformed: null,
        internal: null,
        externalDependency: null,
      }),
      throughput: Object.freeze({
        byReporter: Object.freeze([]),
        byDomain: Object.freeze([]),
      }),
    }),
  });
}
