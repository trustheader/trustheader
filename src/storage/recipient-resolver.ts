import { resolveIngestRecipient } from "../ingest/addressing";
import { ExternalDependencyFailure } from "../shared/errors";
import type { IngestMessage } from "../shared/types";
import type { PreResolutionOutcome } from "./pre-resolution-retention";
import { type IngestMessageProcessor, PermanentQueueFailure } from "./queue-consumer";

export function createRecipientResolvingProcessor(options: {
  readonly processor: IngestMessageProcessor;
  readonly directory: Parameters<typeof resolveIngestRecipient>[1];
  readonly reportingDomain: string;
  readonly recordPreResolution: (
    message: IngestMessage,
    outcome: PreResolutionOutcome,
  ) => Promise<void>;
  readonly clearPreResolution: (message: IngestMessage) => Promise<void>;
}): IngestMessageProcessor {
  return {
    async process(message, attempts): Promise<void> {
      const resolution = await resolveIngestRecipient(
        message,
        options.directory,
        options.reportingDomain,
      );
      if (resolution.status === "unavailable") {
        throw new ExternalDependencyFailure(resolution.detail, "d1", "unavailable");
      }
      if (resolution.status !== "resolved") {
        await options.recordPreResolution(message, resolution.status);
        throw new PermanentQueueFailure(
          `ingest-recipient-${resolution.status}`,
          `ingest recipient resolution returned ${resolution.status}`,
        );
      }
      await options.clearPreResolution(message);
      await options.processor.process({ ...message, tenantId: resolution.tenantId }, attempts);
    },
  };
}
