import { deliveryIdempotencyKey } from "./channels/webhook-delivery";

/** Tries an alert gets per delivery channel. A deferral is not a try. */
export const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_BASE_MS = 5_000;
/** Just past the 60 second window of the chat limiter. */
const CAPACITY_RETRY_DELAY_MS = 61_000;
const MAX_CAPACITY_WAIT_MS = 60 * 60 * 1_000;

/** Stored outcomes. */
export type AlertAttemptOutcome = "delivered" | "retryable-failure" | "permanent-failure";

/** `deferred` means that our own limiter held the alert back and the destination was not contacted. */
export interface AlertDeliveryResult {
  readonly outcome: AlertAttemptOutcome | "deferred";
  readonly statusCode: number | null;
  readonly detail: string | null;
  readonly destinationVersion?: number;
}

export interface RecordedDeliveryResult extends AlertDeliveryResult {
  readonly outcome: AlertAttemptOutcome;
}

/** The stored form of a result. History has no deferred outcome, so it reads as retryable. */
export function recordedResult(result: AlertDeliveryResult): RecordedDeliveryResult {
  return {
    ...result,
    outcome: result.outcome === "deferred" ? "retryable-failure" : result.outcome,
  };
}

/** What follows one attempt. A null record uses up no try. */
export type AttemptSettlement =
  | { readonly next: "delivered" | "failed"; readonly record: RecordedDeliveryResult }
  | {
      readonly next: "retry";
      readonly record: RecordedDeliveryResult | null;
      readonly retryAt: number;
      readonly awaitsCapacity: boolean;
    };

function settleAttempt(attempt: {
  readonly result: AlertDeliveryResult;
  readonly attemptNumber: number;
  readonly waitingSince: string | undefined;
  readonly now: Date;
}): AttemptSettlement {
  const { attemptNumber, now, result } = attempt;
  if (result.outcome === "deferred" && !capacityWaitExpired(attempt.waitingSince, now)) {
    return {
      next: "retry",
      record: null,
      retryAt: now.getTime() + CAPACITY_RETRY_DELAY_MS,
      awaitsCapacity: true,
    };
  }
  const record = recordedResult(result);
  if (record.outcome === "delivered") return { next: "delivered", record };
  if (record.outcome === "permanent-failure" || attemptNumber >= MAX_DELIVERY_ATTEMPTS) {
    return { next: "failed", record };
  }
  return {
    next: "retry",
    record,
    retryAt: now.getTime() + retryDelayMs(attemptNumber, record),
    awaitsCapacity: isCapacityFailure(record),
  };
}

export interface DeliveryAttemptStore {
  appendAttempt(
    tenantId: string,
    attempt: RecordedDeliveryResult & {
      readonly attemptId: string;
      readonly eventId: number | null;
      readonly digestId: string | null;
      readonly channelId: string;
      readonly idempotencyKey?: string;
      readonly attemptNumber: number;
      readonly at: string;
    },
  ): Promise<unknown>;
}

export interface DeliveryReceipt {
  readonly attemptId: string;
  readonly at: string;
  readonly result: RecordedDeliveryResult;
}

export interface DeliveryReceiptStore {
  get(key: string): Promise<DeliveryReceipt | undefined>;
  put(key: string, receipt: DeliveryReceipt): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Sends one event or digest to one delivery channel, records the try and says what follows. */
export async function attemptDelivery(options: {
  readonly store: DeliveryAttemptStore;
  readonly receipts?: DeliveryReceiptStore;
  readonly tenantId: string;
  readonly parent: { readonly eventId: number } | { readonly digestId: string };
  readonly channelId: string;
  readonly attemptNumber: number;
  /** When the alert became due. Deferrals stop being free an hour later. */
  readonly waitingSince: string | undefined;
  readonly deliver: () => Promise<AlertDeliveryResult>;
  readonly now: () => Date;
  readonly id: () => string;
}): Promise<AttemptSettlement> {
  const { attemptNumber, channelId, parent } = options;
  const idempotencyKey = deliveryIdempotencyKey({ ...parent, channelId });
  const receiptKey = `${idempotencyKey}:attempt:${String(attemptNumber)}`;
  let receipt = await options.receipts?.get(receiptKey);
  let settlement: AttemptSettlement;
  if (receipt !== undefined) {
    const recordedAt = new Date(receipt.at);
    settlement = settleAttempt({
      result: receipt.result,
      attemptNumber,
      waitingSince: options.waitingSince,
      now: Number.isFinite(recordedAt.getTime()) ? recordedAt : options.now(),
    });
  } else {
    let result: AlertDeliveryResult;
    try {
      result = await options.deliver();
    } catch (error: unknown) {
      result = {
        outcome: "retryable-failure",
        statusCode: null,
        detail: error instanceof Error ? error.message : "Delivery failed.",
      };
    }
    const now = options.now();
    settlement = settleAttempt({
      result,
      attemptNumber,
      waitingSince: options.waitingSince,
      now,
    });
    if (settlement.record === null) return settlement;
    receipt = {
      attemptId: options.id(),
      at: now.toISOString(),
      result: settlement.record,
    };
    await options.receipts?.put(receiptKey, receipt);
  }
  if (settlement.record !== null) {
    await options.store.appendAttempt(options.tenantId, {
      attemptId: receipt.attemptId,
      eventId: "eventId" in parent ? parent.eventId : null,
      digestId: "digestId" in parent ? parent.digestId : null,
      channelId,
      idempotencyKey,
      attemptNumber,
      at: receipt.at,
      ...receipt.result,
    });
    await options.receipts?.delete(receiptKey);
  }
  return settlement;
}

/** When a stored retryable try may be repeated. */
export function retryReadyAt(
  lastAttemptAt: string,
  attemptNumber: number,
  last: { readonly statusCode: number | null; readonly detail: string | null },
): number {
  return Date.parse(lastAttemptAt) + retryDelayMs(attemptNumber, last);
}

export function capacityWaitExpired(waitingSince: string | undefined, now: Date): boolean {
  if (waitingSince === undefined) return false;
  const startedAt = Date.parse(waitingSince);
  return Number.isFinite(startedAt) && now.getTime() - startedAt >= MAX_CAPACITY_WAIT_MS;
}

export function earliest(current: number | null, candidate: number): number {
  return current === null ? candidate : Math.min(current, candidate);
}

export interface EventClaim {
  readonly eventKey: string | null;
  readonly claimToken: string | null;
  readonly dedupeWindowSeconds: number;
}

export interface EventClaimCoordinator {
  claimEvent?(
    key: string,
    withinMs: number,
  ): Promise<{
    claimed: boolean;
    claimToken: string | null;
    suppressedUntil: number | null;
  }>;
  deferEvent(key: string, claimToken: string, withinMs: number): Promise<void>;
  confirmEvent(key: string, claimToken: string): Promise<boolean>;
}

/** Stores the final state of an event, then starts its dedupe window. */
export async function concludeEvent(options: {
  readonly store: {
    setEventDeliveryState(
      tenantId: string,
      eventId: number,
      state: "delivered" | "failed",
      at: string,
    ): Promise<void>;
  };
  readonly coordinator: EventClaimCoordinator;
  readonly tenantId: string;
  readonly eventId: number;
  readonly claim: EventClaim;
  readonly state: "delivered" | "failed";
  readonly at: Date;
}): Promise<void> {
  await options.store.setEventDeliveryState(
    options.tenantId,
    options.eventId,
    options.state,
    options.at.toISOString(),
  );
  await confirmEventClaim(options.coordinator, options.claim);
}

export async function confirmEventClaim(
  coordinator: EventClaimCoordinator,
  { eventKey, claimToken, dedupeWindowSeconds }: EventClaim,
): Promise<void> {
  if (eventKey === null || claimToken === null) return;
  if (await coordinator.confirmEvent(eventKey, claimToken)) return;
  // The event is already in D1. If the 60 second unconfirmed grace period ran out during slow
  // delivery, claim and confirm again instead of throwing, which would stop the rest of the batch.
  const reclaimed = await coordinator.claimEvent?.(eventKey, dedupeWindowSeconds * 1_000);
  if (reclaimed?.claimed === true && reclaimed.claimToken !== null) {
    await coordinator.confirmEvent(eventKey, reclaimed.claimToken);
  }
}

/** Keeps the claim while the event waits for capacity, so that it is not raised a second time. */
export async function holdEventClaim(
  coordinator: EventClaimCoordinator,
  { eventKey, claimToken, dedupeWindowSeconds }: EventClaim,
): Promise<void> {
  if (eventKey === null || claimToken === null) return;
  await coordinator.deferEvent(
    eventKey,
    claimToken,
    Math.min(MAX_CAPACITY_WAIT_MS, dedupeWindowSeconds * 1_000),
  );
}

function retryDelayMs(
  attemptNumber: number,
  last: { readonly statusCode: number | null; readonly detail: string | null },
): number {
  const delay = RETRY_BASE_MS * 2 ** Math.max(0, attemptNumber - 1);
  return isCapacityFailure(last) ? Math.max(delay, CAPACITY_RETRY_DELAY_MS) : delay;
}

/**
 * Pacing only. Stored tries keep a status code and a sentence, so the sentence is the one record
 * that a limit without a status code caused the failure.
 */
function isCapacityFailure(last: {
  readonly statusCode: number | null;
  readonly detail: string | null;
}): boolean {
  return last.statusCode === 429 || /\brate (?:limit(?:ed)?|ceiling)\b/iu.test(last.detail ?? "");
}
