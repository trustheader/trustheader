import { resolveIngestRecipient } from "../ingest/addressing";
import { ExternalDependencyFailure } from "../shared/errors";
import { type IngestMessageProcessor, PermanentQueueFailure } from "./queue-consumer";

export function createRecipientResolvingProcessor(options: {
  readonly processor: IngestMessageProcessor;
  readonly directory: Parameters<typeof resolveIngestRecipient>[1];
  readonly reportingDomain: string;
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
        throw new PermanentQueueFailure(
          `ingest-recipient-${resolution.status}`,
          `ingest recipient resolution returned ${resolution.status}`,
        );
      }
      await options.processor.process({ ...message, tenantId: resolution.tenantId }, attempts);
    },
  };
}
