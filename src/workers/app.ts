import { createLogger, createOperationContext } from '../shared/logging';
import {
  isSourceAvailabilityPath,
  sourceAvailabilityResponse,
} from '../legal/source-availability';
import {
  AccessConfigurationError,
  AccessTokenMissingError,
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';

export type { Finding, ReportType } from '../shared/types';

const logger = createLogger('app');

interface AppEnvironment extends AccessEnvironment {
  ASSETS?: Pick<Fetcher, 'fetch'>;
}

export async function handleAppRequest(
  request: Request,
  env: AppEnvironment,
  verification: AccessVerificationOptions = {},
): Promise<Response> {
  const context = createOperationContext(
    request.headers.get('x-correlation-id') ?? undefined,
  );

  try {
    await authenticateAccessRequest(request, env, verification);
  } catch (error) {
    if (error instanceof AccessConfigurationError) {
      logger.error('operation-failed', context, error, {
        outcome: 'rejected',
        httpStatus: 500,
      });
      return new Response('Internal configuration error', {
        status: 500,
        headers: { 'x-correlation-id': context.correlationId },
      });
    }

    const status = error instanceof AccessTokenMissingError ? 401 : 403;
    logger.warn('request-rejected', context, {
      outcome: 'rejected',
      httpStatus: status,
    });
    return new Response('Access denied', {
      status,
      headers: { 'x-correlation-id': context.correlationId },
    });
  }

  const url = new URL(request.url);
  if (isSourceAvailabilityPath(url.pathname)) {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return sourceAvailabilityResponse();
  }

  if (url.pathname === '/api/health') {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return Response.json(
      { status: 'ok' },
      { headers: { 'x-correlation-id': context.correlationId } },
    );
  }

  if (env.ASSETS !== undefined) {
    const response = await env.ASSETS.fetch(request);
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: response.status,
    });
    return response;
  }

  logger.info('request-rejected', context, {
    outcome: 'rejected',
    httpStatus: 404,
  });
  return new Response('Not found', {
    status: 404,
    headers: { 'x-correlation-id': context.correlationId },
  });
}

export default {
  fetch(request, env): Promise<Response> {
    return handleAppRequest(request, env);
  },
} satisfies ExportedHandler<Cloudflare.AppEnv>;
