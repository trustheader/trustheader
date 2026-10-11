import type {
  InboundExtractionCounterReservation,
  InboundExtractionCounterStateStub,
} from "./extraction-counter-state";
import {
  INBOUND_EXTRACTION_REJECTION_REASONS,
  type InboundExtractionDiagnosticReason,
} from "./extraction-diagnostic";

// Observed reservation latency reaches 470ms before the D1 write. Leave room
// for both stores instead of treating ordinary Durable Object latency as failure.
export const INBOUND_EXTRACTION_COUNTER_EDGE_TIMEOUT_MS = 1_000;

export type InboundExtractionCounterRecordOutcome = "recorded" | "capacity-exhausted";

export interface InboundExtractionCounter {
  record(
    tenantId: string,
    reason: InboundExtractionDiagnosticReason,
  ): Promise<InboundExtractionCounterRecordOutcome>;
}

export interface D1InboundExtractionCounterDependencies {
  readonly database: D1Database;
  readonly state: InboundExtractionCounterStateStub;
}

export type InboundExtractionCounterEdgeOutcome =
  | "unconfigured"
  | "recorded"
  | "capacity-exhausted"
  | "failed"
  | "timed-out";

const INSERT_REJECTION_BUCKET = `
  INSERT INTO inbound_extraction_rejection_bucket
    (tenant_id, bucket_start, reason, rejection_count)
  VALUES (?, ?, ?, 1)
  ON CONFLICT (tenant_id, bucket_start, reason)
  DO UPDATE SET rejection_count = rejection_count + 1
`;

/**
 * D1 is the read store and the Durable Object is the reservation store. The
 * reservation is deliberately one-way: an uncertain D1 call consumes its
 * slot and is never retried or released, so observations remain lower bounds.
 */
export function createD1InboundExtractionCounter(
  dependencies: D1InboundExtractionCounterDependencies,
): InboundExtractionCounter {
  return Object.freeze({
    async record(
      tenantId: string,
      reason: InboundExtractionDiagnosticReason,
    ): Promise<InboundExtractionCounterRecordOutcome> {
      const normalizedTenantId = boundedTenantId(tenantId);
      if (!isInboundExtractionReason(reason)) {
        throw new Error("Inbound extraction counter reason is invalid.");
      }

      // This is the only reservation call and it happens before prepare/run.
      const reservation = await dependencies.state.reserve();
      const safeReservation = validatedReservation(reservation);
      if (!safeReservation.reserved) return "capacity-exhausted";

      await dependencies.database
        .prepare(INSERT_REJECTION_BUCKET)
        .bind(normalizedTenantId, safeReservation.bucketStart, reason)
        .run();
      return "recorded";
    },
  });
}

/**
 * Run one optional observation from the extraction catch boundary. The
 * recorder is allowed to fail or take a bounded amount of time; neither case
 * can replace the original extraction Error or create a retry/queue path.
 */
export async function recordInboundExtractionRejectionFailOpen(input: {
  readonly counter?: InboundExtractionCounter;
  readonly tenantId: string;
  readonly reason: InboundExtractionDiagnosticReason;
  readonly timeoutMs?: number;
}): Promise<InboundExtractionCounterEdgeOutcome> {
  const counter = input.counter;
  if (counter === undefined) return "unconfigured";
  const timeoutMs = boundedTimeout(input.timeoutMs);

  let operation: Promise<InboundExtractionCounterRecordOutcome>;
  try {
    operation = Promise.resolve(counter.record(input.tenantId, input.reason));
  } catch {
    return "failed";
  }

  // Keep a rejection handler attached even when the timeout wins. A late D1
  // failure is intentionally abandoned, never retried and never unhandled.
  const settled = operation.then(
    (outcome) => outcome,
    () => "failed" as const,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), timeoutMs);
  });
  const outcome = await Promise.race([settled, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

function isInboundExtractionReason(value: unknown): value is InboundExtractionDiagnosticReason {
  return (
    typeof value === "string" &&
    INBOUND_EXTRACTION_REJECTION_REASONS.includes(value as InboundExtractionDiagnosticReason)
  );
}

function boundedTenantId(value: string): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.length > 256) {
    throw new Error("Inbound extraction counter tenant is invalid.");
  }
  return normalized;
}

function boundedTimeout(value: number | undefined): number {
  if (value === undefined) return INBOUND_EXTRACTION_COUNTER_EDGE_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000) {
    throw new Error("Inbound extraction counter timeout is invalid.");
  }
  return value;
}

function validatedReservation(
  value: InboundExtractionCounterReservation,
): InboundExtractionCounterReservation {
  if (value === null || typeof value !== "object") {
    throw new Error("Inbound extraction counter reservation is invalid.");
  }
  if (typeof value.reserved !== "boolean") {
    throw new Error("Inbound extraction counter reservation is invalid.");
  }
  const bucket = new Date(value.bucketStart);
  if (
    !Number.isFinite(bucket.getTime()) ||
    bucket.toISOString() !== value.bucketStart ||
    bucket.getUTCSeconds() !== 0 ||
    bucket.getUTCMilliseconds() !== 0
  ) {
    throw new Error("Inbound extraction counter reservation is invalid.");
  }
  return value;
}
