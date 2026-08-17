import { InternalFailure } from '../shared/errors';
import { createProcessorHandler, type IngestStore } from '../storage/processor';

export type { IngestMessage, ReportType } from '../shared/types';

function unavailableStore(): IngestStore {
  return {
    store(): Promise<'stored' | 'duplicate'> {
      return Promise.reject(
        new InternalFailure(
          'Processor storage has not been wired',
          'handler-unavailable',
        ),
      );
    },
  };
}

export { createProcessorHandler } from '../storage/processor';

export default createProcessorHandler<Cloudflare.ProcessorEnv>(
  unavailableStore,
) satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
