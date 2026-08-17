import { createLogger, createOperationContext } from '../shared/logging';

export type { Finding, ReportType } from '../shared/types';

const logger = createLogger('app');

export default {
  fetch(request): Response {
    const context = createOperationContext(
      request.headers.get('x-correlation-id') ?? undefined,
    );
    logger.info('worker-unavailable', context, {
      outcome: 'unavailable',
      httpStatus: 503,
    });
    return new Response('Application unavailable', {
      status: 503,
      headers: { 'x-correlation-id': context.correlationId },
    });
  },
} satisfies ExportedHandler<Cloudflare.AppEnv>;
