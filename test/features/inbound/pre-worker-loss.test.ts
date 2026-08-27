import { describe, expect, it } from "vitest";

import { measurePreWorkerLoss } from "../../../scripts/ops/pre-worker-loss";

const completeWindow = {
  startedAt: "2026-08-01T00:00:00.000Z",
  endedAt: "2026-08-02T00:00:00.000Z",
  complete: true,
} as const;

describe("pre-Worker loss measurement", () => {
  it("uses only complete final inbound events for the exact target recipient", () => {
    const measurement = measurePreWorkerLoss(completeWindow, [
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: true,
        status: "handled",
        ruleMatched: true,
      },
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: true,
        status: "rejected",
        ruleMatched: false,
      },
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: false,
        status: "handled",
        ruleMatched: true,
      },
      {
        targetRecipient: false,
        eventType: "incoming",
        isLastEvent: true,
        status: "rejected",
        ruleMatched: false,
      },
      {
        targetRecipient: true,
        eventType: "other",
        isLastEvent: true,
        status: "rejected",
        ruleMatched: false,
      },
    ]);

    expect(measurement).toEqual({
      state: "measured",
      source: "cloudflare-email-routing-graphql",
      counts: {
        targetFinalInboundEvents: 2,
        handledByWorker: 1,
        rejectedBeforeWorker: 1,
        unclassifiedFinalEvents: 0,
      },
      fullFlowDenominator: 2,
      lossRate: 0.5,
    });
  });

  it("refuses a loss rate when the provider response may be truncated", () => {
    const measurement = measurePreWorkerLoss({ ...completeWindow, complete: false }, [
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: true,
        status: "handled",
        ruleMatched: true,
      },
    ]);

    expect(measurement).toMatchObject({
      state: "unavailable",
      reason: "provider-query-incomplete",
      fullFlowDenominator: null,
      lossRate: null,
    });
  });

  it("does not guess whether a matched-rule rejection happened before the Worker", () => {
    const measurement = measurePreWorkerLoss(completeWindow, [
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: true,
        status: "handled",
        ruleMatched: true,
      },
      {
        targetRecipient: true,
        eventType: "incoming",
        isLastEvent: true,
        status: "rejected",
        ruleMatched: true,
      },
    ]);

    expect(measurement).toMatchObject({
      state: "unavailable",
      reason: "unclassified-final-event",
      counts: { handledByWorker: 1, rejectedBeforeWorker: 0, unclassifiedFinalEvents: 1 },
      lossRate: null,
    });
  });

  it("rejects windows outside the provider's documented retention", () => {
    expect(() =>
      measurePreWorkerLoss({ ...completeWindow, endedAt: "2026-09-02T00:00:00.000Z" }, []),
    ).toThrow("exceeds provider retention");
  });
});
