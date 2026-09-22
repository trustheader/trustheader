import {
  parseIngestRecipientIdentity,
  resolveIngestRecipient,
  sameIngestRecipientIdentity,
} from "../ingest/addressing";
import type { DurableInboxDirectoryAdapter } from "../ingest/durable-inbox/state-machine";
import { ExternalDependencyFailure } from "../shared/errors";
import type { IngestMessage } from "../shared/types";
import type {
  PreResolutionOutcome,
  PreResolutionProcessingClaim,
} from "./pre-resolution-retention";
import { type IngestMessageProcessor, PermanentQueueFailure } from "./queue-consumer";

export function createRecipientResolvingProcessor(options: {
  readonly processor: IngestMessageProcessor;
  readonly directory: Parameters<typeof resolveIngestRecipient>[1];
  readonly authorityDirectory?: DurableInboxDirectoryAdapter;
  readonly reportingDomain: string;
  readonly recordPreResolution: (
    message: IngestMessage,
    outcome: PreResolutionOutcome,
  ) => Promise<void>;
  readonly clearPreResolution: (message: IngestMessage) => Promise<void>;
  readonly claimPreResolution?: (message: IngestMessage) => Promise<PreResolutionProcessingClaim>;
  readonly releasePreResolution?: (message: IngestMessage, claimToken: string) => Promise<void>;
}): IngestMessageProcessor {
  return {
    async process(message, attempts): Promise<void> {
      const unresolvedPointer =
        message.tenantId === "" &&
        message.recipientIdentity === undefined &&
        message.admissionAuthority === undefined;
      if (
        (options.claimPreResolution === undefined) !==
        (options.releasePreResolution === undefined)
      ) {
        throw new Error("pre-resolution processing lease adapters must be configured together");
      }
      const claim = await options.claimPreResolution?.(message);
      if (unresolvedPointer && claim === undefined)
        throw new Error("pre-resolution replay requires a lifecycle claim");
      if (claim?.status === "busy")
        throw new Error("pre-resolution processing lease is already active");
      // The lifecycle is gone after success or expiry. A duplicate pointer must not recreate it.
      if (unresolvedPointer && claim?.status === "absent") return;
      const claimed = claim?.status === "claimed" ? claim : null;
      try {
        // The replay producer carries no tenant owner. A lifecycle claim gates fresh
        // envelope resolution, including delivery delayed beyond the replay lease.
        const replayIdentity =
          unresolvedPointer && claimed !== null
            ? parseIngestRecipientIdentity(message.envelopeTo, options.reportingDomain)
            : null;
        const resolvedMessage =
          replayIdentity === null ? message : { ...message, recipientIdentity: replayIdentity };
        await resolveAndProcess(resolvedMessage, attempts, options);
      } catch (error: unknown) {
        const reparked =
          error instanceof PermanentQueueFailure && error.code.startsWith("ingest-recipient-");
        if (claimed !== null && !(unresolvedPointer && reparked)) {
          await options.releasePreResolution?.(message, claimed.claimToken);
        }
        throw error;
      }
    },
  };
}

async function resolveAndProcess(
  message: IngestMessage,
  attempts: number,
  options: Parameters<typeof createRecipientResolvingProcessor>[0],
): Promise<void> {
  if (message.admissionAuthority !== undefined) {
    await processAuthorityStampedMessage(message, attempts, options);
    return;
  }
  const resolution = await resolveIngestRecipient(
    message,
    options.directory,
    options.reportingDomain,
  );
  if (resolution.status === "unavailable") {
    throw new ExternalDependencyFailure(resolution.detail, "d1", "unavailable");
  }
  if (resolution.status !== "resolved") {
    // A replay lease is deliberately untouched here: unresolved re-parks must
    // wait for its original expiry, without clearing the parent or releasing it.
    await options.recordPreResolution(message, resolution.status);
    throw new PermanentQueueFailure(
      `ingest-recipient-${resolution.status}`,
      `ingest recipient resolution returned ${resolution.status}`,
    );
  }
  await processResolvedMessage(message, resolution.tenantId, attempts, options);
}

async function processAuthorityStampedMessage(
  message: IngestMessage,
  attempts: number,
  options: {
    readonly processor: IngestMessageProcessor;
    readonly authorityDirectory?: DurableInboxDirectoryAdapter;
    readonly reportingDomain: string;
    readonly recordPreResolution: (
      message: IngestMessage,
      outcome: PreResolutionOutcome,
    ) => Promise<void>;
    readonly clearPreResolution: (message: IngestMessage) => Promise<void>;
    readonly claimPreResolution?: (message: IngestMessage) => Promise<PreResolutionProcessingClaim>;
    readonly releasePreResolution?: (message: IngestMessage, claimToken: string) => Promise<void>;
  },
): Promise<void> {
  const supplied = message.recipientIdentity;
  const envelope = parseIngestRecipientIdentity(message.envelopeTo, options.reportingDomain);
  if (
    supplied === undefined ||
    envelope === null ||
    !sameIngestRecipientIdentity(supplied, envelope)
  ) {
    return permanentAuthorityFailure(message, "ambiguous", options.recordPreResolution);
  }
  if (options.authorityDirectory === undefined) {
    throw new ExternalDependencyFailure(
      "durable inbox authority directory is unavailable",
      "d1",
      "unavailable",
    );
  }
  const result = await options.authorityDirectory.resolveExact(supplied);
  if (result.status === "unavailable") {
    throw new ExternalDependencyFailure(
      "ingest authority re-resolution is unavailable",
      "d1",
      "unavailable",
    );
  }
  if (result.status !== "resolved") {
    return permanentAuthorityFailure(message, result.status, options.recordPreResolution);
  }
  const stamped = message.admissionAuthority;
  if (
    stamped === undefined ||
    result.authority.tenantId !== stamped.tenantId ||
    result.authority.recipientId !== stamped.recipientId ||
    result.authority.revision !== stamped.revision
  ) {
    return permanentAuthorityFailure(message, "ambiguous", options.recordPreResolution);
  }
  await processResolvedMessage(message, result.authority.tenantId, attempts, options);
}

async function processResolvedMessage(
  message: IngestMessage,
  tenantId: string,
  attempts: number,
  options: {
    readonly processor: IngestMessageProcessor;
    readonly clearPreResolution: (message: IngestMessage) => Promise<void>;
    readonly claimPreResolution?: (message: IngestMessage) => Promise<PreResolutionProcessingClaim>;
    readonly releasePreResolution?: (message: IngestMessage, claimToken: string) => Promise<void>;
  },
): Promise<void> {
  await options.processor.process({ ...message, tenantId }, attempts);
  await options.clearPreResolution(message);
}

async function permanentAuthorityFailure(
  message: IngestMessage,
  outcome: Exclude<PreResolutionOutcome, "unavailable">,
  record: (message: IngestMessage, outcome: PreResolutionOutcome) => Promise<void>,
): Promise<never> {
  await record(message, outcome);
  throw new PermanentQueueFailure(
    `ingest-recipient-${outcome}`,
    `ingest recipient authority re-resolution returned ${outcome}`,
  );
}
