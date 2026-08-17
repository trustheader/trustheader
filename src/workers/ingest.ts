import { InternalFailure } from '../shared/errors';
import { createLogger, createOperationContext } from '../shared/logging';

export type { IngestMessage, ReportType } from '../shared/types';

const logger = createLogger('ingest');

export default {
  email(): Promise<void> {
    const context = createOperationContext();
    const error = new InternalFailure(
      'Ingest handler is not implemented',
      'handler-unavailable',
    );
    logger.error('worker-unavailable', context, error, {
      outcome: 'unavailable',
    });
    return Promise.reject(error);
  },
} satisfies ExportedHandler<Cloudflare.IngestEnv>;
