/** Operator-side reducer; deliberately excluded from every Worker bundle. */
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1_000;
const MAX_EVENTS_PER_MEASUREMENT = 10_000;

/**
 * Privacy-minimised representation of an Email Routing event. The adapter
 * compares the provider's recipient field in memory and supplies only this
 * boolean; address local parts, subjects and message IDs are never retained.
 */
export interface ProviderRoutingEvent {
  readonly targetRecipient: boolean;
  readonly eventType: "incoming" | "other";
  readonly isLastEvent: boolean;
  /**
   * Privacy-minimised adapter result. Raw GraphQL `delivered` becomes handled
   * only for the expected Worker action and rule; every other raw combination
   * is `other` unless it is an unmatched pre-rule `rejected` event.
   */
  readonly status: "handled" | "rejected" | "other";
  /** A pre-rule rejection has no matched rule in the provider event. */
  readonly ruleMatched: boolean;
}

export interface ProviderMeasurementWindow {
  readonly startedAt: string;
  readonly endedAt: string;
  /**
   * True only when every event in this non-overlapping query window was read.
   * A result at its requested limit is not complete and must be false.
   */
  readonly complete: boolean;
}

export interface PreWorkerLossCounts {
  readonly targetFinalInboundEvents: number;
  readonly handledByWorker: number;
  readonly rejectedBeforeWorker: number;
  readonly unclassifiedFinalEvents: number;
}

export type PreWorkerLossMeasurement =
  | {
      readonly state: "measured";
      readonly source: "cloudflare-email-routing-graphql";
      readonly counts: PreWorkerLossCounts;
      readonly fullFlowDenominator: number;
      readonly lossRate: number;
    }
  | {
      readonly state: "unavailable";
      readonly source: "cloudflare-email-routing-graphql";
      readonly counts: PreWorkerLossCounts;
      readonly reason:
        | "provider-query-incomplete"
        | "unclassified-final-event"
        | "no-target-final-events";
      readonly fullFlowDenominator: null;
      readonly lossRate: null;
    };

/**
 * Calculate the pre-Worker loss rate from a complete, privacy-minimised
 * provider event window. It deliberately refuses to estimate from stored
 * Worker survivors or from a provider response that could be truncated.
 */
export function measurePreWorkerLoss(
  window: ProviderMeasurementWindow,
  events: readonly ProviderRoutingEvent[],
): PreWorkerLossMeasurement {
  assertWindow(window);
  if (events.length > MAX_EVENTS_PER_MEASUREMENT) {
    throw new Error("Pre-Worker loss measurement exceeds the bounded event limit");
  }

  const counts = countFinalInboundEvents(events);
  if (!window.complete) {
    return unavailable(counts, "provider-query-incomplete");
  }
  if (counts.unclassifiedFinalEvents > 0) {
    return unavailable(counts, "unclassified-final-event");
  }

  const fullFlowDenominator = counts.handledByWorker + counts.rejectedBeforeWorker;
  if (fullFlowDenominator === 0) {
    return unavailable(counts, "no-target-final-events");
  }

  return Object.freeze({
    state: "measured",
    source: "cloudflare-email-routing-graphql",
    counts: Object.freeze(counts),
    fullFlowDenominator,
    lossRate: counts.rejectedBeforeWorker / fullFlowDenominator,
  });
}

function countFinalInboundEvents(events: readonly ProviderRoutingEvent[]): PreWorkerLossCounts {
  let targetFinalInboundEvents = 0;
  let handledByWorker = 0;
  let rejectedBeforeWorker = 0;
  let unclassifiedFinalEvents = 0;

  for (const event of events) {
    if (!event.targetRecipient || event.eventType !== "incoming" || !event.isLastEvent) continue;

    targetFinalInboundEvents += 1;
    if (event.status === "handled") {
      handledByWorker += 1;
      continue;
    }
    if (event.status === "rejected" && !event.ruleMatched) {
      rejectedBeforeWorker += 1;
      continue;
    }
    unclassifiedFinalEvents += 1;
  }

  return {
    targetFinalInboundEvents,
    handledByWorker,
    rejectedBeforeWorker,
    unclassifiedFinalEvents,
  };
}

function assertWindow(window: ProviderMeasurementWindow): void {
  const startedAt = Date.parse(window.startedAt);
  const endedAt = Date.parse(window.endedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) {
    throw new Error("Pre-Worker loss measurement window is invalid");
  }
  if (endedAt - startedAt > MAX_WINDOW_MS) {
    throw new Error("Pre-Worker loss measurement exceeds provider retention");
  }
}

function unavailable(
  counts: PreWorkerLossCounts,
  reason: Extract<PreWorkerLossMeasurement, { state: "unavailable" }>["reason"],
): PreWorkerLossMeasurement {
  return Object.freeze({
    state: "unavailable",
    source: "cloudflare-email-routing-graphql",
    counts: Object.freeze(counts),
    reason,
    fullFlowDenominator: null,
    lossRate: null,
  });
}
