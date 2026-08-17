import { InternalFailure } from '../shared/errors';
import { createLogger, createOperationContext } from '../shared/logging';

export type { IngestMessage, ReportType } from '../shared/types';

const logger = createLogger('processor');

function unavailable(operation: 'queue' | 'scheduled'): Promise<void> {
  const context = createOperationContext();
  const error = new InternalFailure(
    `${operation} handler is not implemented`,
    'handler-unavailable',
  );
  logger.error('worker-unavailable', context, error, {
    outcome: 'unavailable',
  });
  return Promise.reject(error);
}

export default {
  queue(): Promise<void> {
    return unavailable('queue');
  },

  scheduled(): Promise<void> {
    return unavailable('scheduled');
  },
} satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
