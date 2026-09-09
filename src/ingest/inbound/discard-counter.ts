import {
  INBOUND_EXTRACTION_COUNTER_EDGE_TIMEOUT_MS,
  type InboundExtractionCounterEdgeOutcome,
} from "./extraction-counter";
import type {
  InboundExtractionCounterReservation,
  InboundExtractionCounterStateStub,
} from "./extraction-counter-state";
import {
  INBOUND_EXTRACTION_REJECTION_REASONS,
  type InboundExtractionDiagnosticReason,
} from "./extraction-diagnostic";

// Canonical-equivalent discard budget volume; cap + 1 means saturated over-cap.
export const INBOUND_DISCARD_METRIC_MAX_BYTES = 8 * 1024 * 1024 + 1;

export type InboundDiscardMetricReason = "extracted" | InboundExtractionDiagnosticReason;

const INSERT_DISCARD_BUCKET = `
  INSERT INTO inbound_extraction_discard_bucket (
    tenant_id,
    bucket_start,
    reason,
    message_count,
    discarded_byte_sum,
    discarded_byte_max,
    under_64k_count,
    under_256k_count,
    under_1m_count,
    under_4m_count,
    under_8m_count,
    at_or_over_8m_count
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (tenant_id, bucket_start, reason)
  DO UPDATE SET
    message_count = message_count + excluded.message_count,
    discarded_byte_sum = discarded_byte_sum + excluded.discarded_byte_sum,
    discarded_byte_max = MAX(discarded_byte_max, excluded.discarded_byte_max),
    under_64k_count = under_64k_count + excluded.under_64k_count,
    under_256k_count = under_256k_count + excluded.under_256k_count,
    under_1m_count = under_1m_count + excluded.under_1m_count,
    under_4m_count = under_4m_count + excluded.under_4m_count,
    under_8m_count = under_8m_count + excluded.under_8m_count,
    at_or_over_8m_count = at_or_over_8m_count + excluded.at_or_over_8m_count
`;

/**
 * Record one count-only canonical-equivalent discard-volume observation, not
 * actual wire volume. The Durable Object
 * reservation is shared with the extraction rejection recorder: a denied
 * reservation is strictly read-only, and an uncertain D1 attempt is never
 * retried.
 */
export async function recordInboundDiscardFailOpen(input: {
  readonly database: D1Database;
  readonly state: InboundExtractionCounterStateStub;
  readonly tenantId: string;
  readonly reason: InboundDiscardMetricReason;
  readonly discardedBytes: number;
}): Promise<InboundExtractionCounterEdgeOutcome> {
  let operation: Promise<
    Exclude<InboundExtractionCounterEdgeOutcome, "unconfigured" | "timed-out">
  >;
  try {
    operation = recordInboundDiscard(input);
  } catch {
    return "failed";
  }

  // Keep the rejection handler attached after the timeout wins. The late
  // result is deliberately abandoned and cannot create a second D1 attempt.
  const settled = operation.then(
    (outcome) => outcome,
    () => "failed" as const,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), INBOUND_EXTRACTION_COUNTER_EDGE_TIMEOUT_MS);
  });
  const outcome = await Promise.race([settled, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

async function recordInboundDiscard(input: {
  readonly database: D1Database;
  readonly state: InboundExtractionCounterStateStub;
  readonly tenantId: string;
  readonly reason: InboundDiscardMetricReason;
  readonly discardedBytes: number;
}): Promise<Exclude<InboundExtractionCounterEdgeOutcome, "unconfigured" | "timed-out">> {
  const tenantId = boundedTenantId(input.tenantId);
  if (!isInboundDiscardMetricReason(input.reason)) {
    throw new Error("Inbound discard metric reason is invalid.");
  }
  if (!isBoundedDiscardedBytes(input.discardedBytes)) {
    throw new Error("Inbound discard metric byte count is invalid.");
  }

  // This is the only reservation call and it precedes every D1 operation.
  const reservation = validatedReservation(await input.state.reserve());
  if (!reservation.reserved) return "capacity-exhausted";

  const bins = metricBins(input.discardedBytes);
  await input.database
    .prepare(INSERT_DISCARD_BUCKET)
    .bind(
      tenantId,
      reservation.bucketStart,
      input.reason,
      1,
      input.discardedBytes,
      input.discardedBytes,
      ...bins,
    )
    .run();
  return "recorded";
}

function isInboundDiscardMetricReason(value: unknown): value is InboundDiscardMetricReason {
  return (
    value === "extracted" ||
    (typeof value === "string" &&
      INBOUND_EXTRACTION_REJECTION_REASONS.includes(value as InboundExtractionDiagnosticReason))
  );
}

function isBoundedDiscardedBytes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= INBOUND_DISCARD_METRIC_MAX_BYTES
  );
}

function boundedTenantId(value: unknown): string {
  if (typeof value !== "string") throw new Error("Inbound discard metric tenant is invalid.");
  const normalized = value.trim();
  if (normalized === "" || normalized.length > 256) {
    throw new Error("Inbound discard metric tenant is invalid.");
  }
  return normalized;
}

function metricBins(bytes: number): readonly [number, number, number, number, number, number] {
  if (bytes < 64 * 1024) return [1, 0, 0, 0, 0, 0];
  if (bytes < 256 * 1024) return [0, 1, 0, 0, 0, 0];
  if (bytes < 1024 * 1024) return [0, 0, 1, 0, 0, 0];
  if (bytes < 4 * 1024 * 1024) return [0, 0, 0, 1, 0, 0];
  if (bytes < 8 * 1024 * 1024) return [0, 0, 0, 0, 1, 0];
  return [0, 0, 0, 0, 0, 1];
}

function validatedReservation(
  value: InboundExtractionCounterReservation,
): InboundExtractionCounterReservation {
  if (value === null || typeof value !== "object") {
    throw new Error("Inbound discard metric reservation is invalid.");
  }
  if (typeof value.reserved !== "boolean" || typeof value.bucketStart !== "string") {
    throw new Error("Inbound discard metric reservation is invalid.");
  }
  const bucket = new Date(value.bucketStart);
  if (
    !Number.isFinite(bucket.getTime()) ||
    bucket.toISOString() !== value.bucketStart ||
    bucket.getUTCSeconds() !== 0 ||
    bucket.getUTCMilliseconds() !== 0
  ) {
    throw new Error("Inbound discard metric reservation is invalid.");
  }
  return value;
}
