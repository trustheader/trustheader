import { createLogger, createOperationContext } from '../shared/logging';

export type { ReportType } from '../shared/types';

const logger = createLogger('public');

export default {
  fetch(request): Response {
    const context = createOperationContext(
      request.headers.get('x-correlation-id') ?? undefined,
    );
    logger.info('request-rejected', context, {
      outcome: 'rejected',
      httpStatus: 404,
    });
    return new Response('Not found', {
      status: 404,
      headers: { 'x-correlation-id': context.correlationId },
    });
  },
} satisfies ExportedHandler<Cloudflare.PublicEnv>;
