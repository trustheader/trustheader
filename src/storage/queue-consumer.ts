import { isIngestRecipientIdentity } from "../ingest/addressing";
import type { IngestMessage, ReportType } from "../shared/types";

export interface QueueMessageLike<Body = unknown> {
  readonly body: Body;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike<Body = unknown> {
  readonly messages: readonly QueueMessageLike<Body>[];
}

export interface IngestMessageProcessor {
  process(message: IngestMessage, attempts: number): Promise<void>;
}

export interface DeadLetterEnvelope {
  readonly body: IngestMessage;
  readonly attempts: number;
  readonly failure: { readonly code: string; readonly detail: string };
}

export interface DeadLetterSink {
  send(message: DeadLetterEnvelope): Promise<void>;
}

export class PermanentQueueFailure extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(detail);
    this.name = "PermanentQueueFailure";
  }
}

export async function processQueueBatch(
  batch: QueueBatchLike,
  processor: IngestMessageProcessor,
  deadLetter: DeadLetterSink,
  options: { readonly retryDelaySeconds?: number } = {},
): Promise<void> {
  const delaySeconds = options.retryDelaySeconds ?? 30;
  for (const message of batch.messages) {
    const body = isIngestMessage(message.body) ? message.body : null;
    if (body === null) {
      message.retry({ delaySeconds });
      continue;
    }
    try {
      await processor.process(body, message.attempts);
      message.ack();
    } catch (error: unknown) {
      if (error instanceof PermanentQueueFailure) {
        try {
          await deadLetter.send({
            body,
            attempts: message.attempts,
            failure: { code: error.code, detail: error.detail.slice(0, 500) },
          });
          message.ack();
        } catch {
          message.retry({ delaySeconds });
        }
      } else {
        message.retry({ delaySeconds });
      }
    }
  }
}

export interface DeadLetterRecorder {
  record(message: DeadLetterEnvelope): Promise<void>;
}

export async function processDeadLetterBatch(
  batch: QueueBatchLike,
  recorder: DeadLetterRecorder,
  options: {
    readonly maxRetries: number;
    readonly retryDelaySeconds?: number;
    readonly onTerminalFailure?: (
      message: DeadLetterEnvelope,
      error: unknown,
      deliveryAttempts: number,
    ) => void;
  },
): Promise<void> {
  const delaySeconds = options.retryDelaySeconds ?? 30;
  for (const message of batch.messages) {
    const normalized = normalizeDeadLetter(message.body, options.maxRetries);
    if (normalized === null) {
      message.retry({ delaySeconds });
      continue;
    }
    try {
      await recorder.record(normalized);
      message.ack();
    } catch (error: unknown) {
      if (message.attempts === options.maxRetries + 1) {
        try {
          options.onTerminalFailure?.(normalized, error, message.attempts);
        } catch {
          // A best-effort signal must never suppress the queue retry decision.
        }
      }
      message.retry({ delaySeconds });
    }
  }
}

export function isIngestMessage(value: unknown): value is IngestMessage {
  if (!isRecord(value)) return false;
  return (
    typeof value.tenantId === "string" &&
    typeof value.r2Key === "string" &&
    isReportType(value.reportTypeHint) &&
    typeof value.envelopeFrom === "string" &&
    typeof value.envelopeTo === "string" &&
    (typeof value.messageId === "string" || value.messageId === null) &&
    typeof value.receivedAt === "string" &&
    typeof value.rawSize === "number" &&
    Number.isSafeInteger(value.rawSize) &&
    value.rawSize >= 0 &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(value.sha256) &&
    (value.recipientIdentity === undefined || isIngestRecipientIdentity(value.recipientIdentity)) &&
    (value.admissionAuthority === undefined ||
      (value.recipientIdentity !== undefined && isAdmissionAuthority(value.admissionAuthority)))
  );
}

function isAdmissionAuthority(value: unknown): boolean {
  return (
    isRecord(value) &&
    isBoundedText(value.tenantId, 256) &&
    isBoundedText(value.recipientId, 320) &&
    isBoundedText(value.revision, 96) &&
    /^ingest-address-v1:[a-f0-9]{64}$/u.test(value.revision)
  );
}

function isBoundedText(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    !value.includes("\u0000")
  );
}

function normalizeDeadLetter(value: unknown, maxRetries: number): DeadLetterEnvelope | null {
  if (isDeadLetterEnvelope(value)) return value;
  if (!isIngestMessage(value)) return null;
  return {
    body: value,
    attempts: maxRetries,
    failure: {
      code: "retry-exhausted",
      detail: `message exhausted the configured ${String(maxRetries)} retries`,
    },
  };
}

function isDeadLetterEnvelope(value: unknown): value is DeadLetterEnvelope {
  return (
    isRecord(value) &&
    isIngestMessage(value.body) &&
    typeof value.attempts === "number" &&
    isRecord(value.failure) &&
    typeof value.failure.code === "string" &&
    typeof value.failure.detail === "string"
  );
}

function isReportType(value: unknown): value is ReportType {
  return (
    value === "dmarc-aggregate" ||
    value === "dmarc-failure" ||
    value === "tlsrpt" ||
    value === "unknown"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
