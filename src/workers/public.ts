import { createLogger, createOperationContext } from '../shared/logging';

export type { ReportType } from '../shared/types';

const logger = createLogger('public');

const inactivePolicy = 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n';

export function handlePublicRequest(request: Request): Response {
  const context = createOperationContext(
    request.headers.get('x-correlation-id') ?? undefined,
  );
  const url = new URL(request.url);

  if (url.pathname === '/.well-known/mta-sts.txt') {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return new Response(inactivePolicy, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-correlation-id': context.correlationId,
      },
    });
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
  fetch(request): Response {
    return handlePublicRequest(request);
  },
} satisfies ExportedHandler<Cloudflare.PublicEnv>;
