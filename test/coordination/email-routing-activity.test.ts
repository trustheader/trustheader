import { describe, expect, it, vi } from "vitest";
import type { InboundReportEnvelope } from "../../src/ingest/authenticity-provenance";
import {
  EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS,
  type EmailRoutingActivitySource,
  resolveEmailRoutingActivityAuthentication,
} from "../../src/ingest/email-routing-activity";

const ENVELOPE: InboundReportEnvelope = {
  envelopeFrom: "reports@receiver.example.invalid",
  envelopeTo: "token@reports.example.invalid",
  messageId: "<report-1@receiver.example.invalid>",
  receivedAt: "2026-08-20T00:00:00.000Z",
};

const MATCHING_ACTIVITY = {
  eventId: "activity-report-1",
  envelopeFrom: ENVELOPE.envelopeFrom,
  envelopeTo: ENVELOPE.envelopeTo,
  messageId: ENVELOPE.messageId,
  observedAt: "2026-08-20T00:00:30.000Z",
  authenticationVerdict: "pass",
} as const;

describe("Email Routing activity exact-one contract", () => {
  it("accepts one exact, bounded activity with a stable ID and explicit pass", async () => {
    const lookup = vi.fn<EmailRoutingActivitySource["lookup"]>(() =>
      Promise.resolve([MATCHING_ACTIVITY]),
    );

    const result = await resolveEmailRoutingActivityAuthentication({ lookup }, ENVELOPE);

    expect(lookup).toHaveBeenCalledWith(
      {
        envelopeFrom: ENVELOPE.envelopeFrom,
        envelopeTo: ENVELOPE.envelopeTo,
        messageId: ENVELOPE.messageId,
        receivedAfter: new Date(
          Date.parse(ENVELOPE.receivedAt) - EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS,
        ).toISOString(),
        receivedBefore: new Date(
          Date.parse(ENVELOPE.receivedAt) + EMAIL_ROUTING_ACTIVITY_RECEIPT_WINDOW_MS,
        ).toISOString(),
      },
      expect.any(AbortSignal),
    );
    expect(result).toEqual({
      status: "matched",
      evidence: {
        provenance: {
          source: "email-routing-activity",
          sourceEventId: "activity-report-1",
          observedAt: "2026-08-20T00:00:30.000Z",
        },
        senderAuthentication: "pass",
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "email-routing-activity-matched",
      },
    });
  });

  it("retains an exact explicit failure as trusted failure evidence", async () => {
    const result = await resolveEmailRoutingActivityAuthentication(
      sourceWith([{ ...MATCHING_ACTIVITY, authenticationVerdict: "fail" }]),
      ENVELOPE,
    );

    expect(result.status).toBe("matched");
    expect(result.evidence).toMatchObject({
      senderAuthentication: "fail",
      reasonCode: "email-routing-activity-matched",
    });
  });

  it("returns unknown evidence for zero exact matches", async () => {
    const mismatches = [
      { ...MATCHING_ACTIVITY, envelopeFrom: "other@receiver.example.invalid" },
      { ...MATCHING_ACTIVITY, envelopeTo: "other@reports.example.invalid" },
      { ...MATCHING_ACTIVITY, messageId: "<other@receiver.example.invalid>" },
      { ...MATCHING_ACTIVITY, observedAt: "2026-08-20T00:05:00.001Z" },
    ];

    for (const records of [[], mismatches]) {
      const result = await resolveEmailRoutingActivityAuthentication(sourceWith(records), ENVELOPE);
      expect(result).toEqual({
        status: "zero-match",
        evidence: unavailableEvidence(),
      });
    }
  });

  it("fails closed when the receipt has no Message-ID to bind the activity event", async () => {
    const result = await resolveEmailRoutingActivityAuthentication(
      sourceWith([MATCHING_ACTIVITY]),
      { ...ENVELOPE, messageId: null },
    );

    expect(result).toEqual({
      status: "zero-match",
      evidence: unavailableEvidence(),
    });
  });

  it("returns unknown evidence instead of selecting among multiple exact matches", async () => {
    const result = await resolveEmailRoutingActivityAuthentication(
      sourceWith([
        MATCHING_ACTIVITY,
        { ...MATCHING_ACTIVITY, eventId: "activity-report-duplicate" },
      ]),
      ENVELOPE,
    );

    expect(result).toEqual({
      status: "multiple-match",
      evidence: unavailableEvidence(),
    });
  });

  it.each([
    null,
    {},
    [null],
    [{ ...MATCHING_ACTIVITY, eventId: "  " }],
    [{ ...MATCHING_ACTIVITY, observedAt: "not-a-timestamp" }],
    [{ ...MATCHING_ACTIVITY, authenticationVerdict: "unknown" }],
    [{ ...MATCHING_ACTIVITY, envelopeFrom: 42 }],
  ])("returns unknown evidence for a malformed activity response", async (response) => {
    const result = await resolveEmailRoutingActivityAuthentication(sourceWith(response), ENVELOPE);

    expect(result).toEqual({
      status: "malformed-response",
      evidence: unavailableEvidence(),
    });
  });

  it("returns unknown evidence when the activity source is unavailable", async () => {
    const result = await resolveEmailRoutingActivityAuthentication(
      {
        lookup: () => Promise.reject(new Error("activity unavailable")),
      },
      ENVELOPE,
    );

    expect(result).toEqual({
      status: "unavailable",
      evidence: unavailableEvidence(),
    });
  });

  it("returns unknown evidence when the activity lookup times out", async () => {
    const result = await resolveEmailRoutingActivityAuthentication(
      {
        lookup: () => new Promise(() => undefined),
      },
      ENVELOPE,
      { timeoutMs: 1 },
    );

    expect(result).toEqual({
      status: "timeout",
      evidence: unavailableEvidence(),
    });
  });
});

function sourceWith(response: unknown): EmailRoutingActivitySource {
  return { lookup: () => Promise.resolve(response) };
}

function unavailableEvidence() {
  return {
    provenance: null,
    senderAuthentication: "unknown",
    spfAligned: null,
    dkimAligned: null,
    reasonCode: "email-routing-receipt-unavailable",
  };
}
