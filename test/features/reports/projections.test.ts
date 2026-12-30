import { describe, expect, it } from "vitest";
import type { AlignmentObservation } from "../../../src/features/reports/models";
import {
  buildAlignmentBreakdown,
  projectFailureReport,
} from "../../../src/features/reports/projections";

describe("failure-report projection", () => {
  it("shows every discarded category as redacted while retaining domains only", () => {
    const projection = projectFailureReport({
      id: 77,
      receivedAt: "2026-08-18T01:00:00.000Z",
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: null,
      deliveryResult: "reject",
      reportedDomain: "example.invalid",
      sourceIp: "192.0.2.8",
      arrivalDate: null,
      originalEnvelopeId: "synthetic-envelope",
      originalMailFromDomain: "sender.example.invalid",
      originalRcptToDomain: "recipient.example.invalid",
      dkimDomain: "signing.example.invalid",
      dkimSelector: "selector",
      dkimIdentityDomain: "identity.example.invalid",
      spfDns: null,
      schemaGeneration: "rfc9991",
      aggregateCorrelation: {
        state: "matched",
        reportId: 41,
        sourceIp: "192.0.2.8",
        messageCount: 12,
      },
    });

    expect(projection.title).toBe("192.0.2.8");
    expect(projection.originalMailFrom).toEqual({
      state: "redacted",
      retainedValue: "sender.example.invalid",
      reason: "The local-part was discarded on receipt.",
    });
    expect(projection.originalRecipient).toMatchObject({ state: "redacted" });
    expect(projection.messageBody).toMatchObject({ state: "redacted" });
    expect(projection.subject).toMatchObject({ state: "redacted" });
    expect(projection.unnamedHeaders).toMatchObject({ state: "redacted" });
    expect(JSON.stringify(projection)).not.toContain("@");
  });

  it("distinguishes an absent minimized address from a redacted retained domain", () => {
    const projection = projectFailureReport({
      id: 78,
      receivedAt: "2026-08-18T02:00:00.000Z",
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: null,
      deliveryResult: null,
      reportedDomain: "example.invalid",
      sourceIp: null,
      arrivalDate: null,
      originalEnvelopeId: null,
      originalMailFromDomain: null,
      originalRcptToDomain: "recipient.example.invalid",
      dkimDomain: null,
      dkimSelector: null,
      dkimIdentityDomain: null,
      spfDns: null,
      schemaGeneration: "rfc9991",
      aggregateCorrelation: {
        state: "not-found",
        detail: "No aggregate report matched this source and domain.",
      },
    });

    expect(projection.originalMailFrom).toEqual({ state: "not-present" });
    expect(projection.originalRecipient).toEqual({
      state: "redacted",
      retainedValue: "recipient.example.invalid",
      reason: "The local-part was discarded on receipt.",
    });
  });
});

function alignment(
  id: number,
  count: number,
  dkimEvaluated: string,
  spfEvaluated: string,
  rawDkimResult = "fail",
  rawSpfResult = "fail",
): AlignmentObservation {
  return {
    id,
    sourceIp: `192.0.2.${String(id)}`,
    count,
    headerFrom: "example.invalid",
    dkimEvaluated,
    spfEvaluated,
    rawDkim: [
      {
        domain: "signing.example.invalid",
        selector: "selector",
        result: rawDkimResult,
        humanResult: null,
      },
    ],
    rawSpf: [
      {
        domain: "bounce.example.invalid",
        scope: "mfrom",
        result: rawSpfResult,
      },
    ],
  };
}

describe("authentication and alignment projection", () => {
  it.each([3, 6_000_000_000_000_000])(
    "keeps relative weights for observations of %i messages",
    (weight) => {
      const projection = buildAlignmentBreakdown([
        alignment(1, weight, "pass", "pass"),
        alignment(2, weight, "pass", "pass"),
        alignment(3, weight, "fail", "fail"),
        alignment(4, weight, "unknown", "fail"),
      ]);
      expect(projection.totalMessages).toBe(Math.min(4 * weight, Number.MAX_SAFE_INTEGER));
      expect(projection.compliantMessages).toBe(Math.min(2 * weight, Number.MAX_SAFE_INTEGER));
      expect(projection.alignedPassRate).toBeCloseTo(200 / 3);
      expect(projection.buckets.map((bucket) => bucket.percentage)).toEqual([50, 0, 0, 25, 25]);
      expect(projection.buckets[0]?.messageCount).toBe(
        Math.min(2 * weight, Number.MAX_SAFE_INTEGER),
      );
    },
  );

  it("leaves alignment and bucket rates unset without any volume", () => {
    const projection = buildAlignmentBreakdown([]);
    expect(projection.alignedPassRate).toBeNull();
    expect(projection.buckets.map((bucket) => bucket.percentage)).toEqual([null, null, null, null]);
  });

  it("uses count-weighted OR logic for all four alignment buckets", () => {
    const projection = buildAlignmentBreakdown([
      alignment(1, 11, "pass", "pass", "pass", "pass"),
      alignment(2, 7, "pass", "fail", "pass", "pass"),
      alignment(3, 5, "fail", "pass", "fail", "pass"),
      alignment(4, 3, "fail", "fail", "pass", "pass"),
    ]);

    expect(projection.totalMessages).toBe(26);
    expect(projection.compliantMessages).toBe(23);
    expect(projection.buckets.map(({ key, messageCount }) => [key, messageCount])).toEqual([
      ["both", 11],
      ["dkim-only", 7],
      ["spf-only", 5],
      ["neither", 3],
    ]);
    expect(projection.details[1]?.explanation).toContain("common after forwarding");
    expect(projection.details[2]?.explanation).toContain("fragile");
    expect(projection.details[3]?.explanation).toContain(
      "authenticated, but its identifier did not align",
    );
  });

  it("places unknown evaluated values in an explicit excluded bucket", () => {
    const projection = buildAlignmentBreakdown([
      alignment(5, 7, "unknown", "fail"),
      alignment(6, 3, "pass", "unknown", "pass", "neutral"),
    ]);

    expect(projection.totalMessages).toBe(10);
    expect(projection.compliantMessages).toBe(3);
    expect(projection.unknownMessages).toBe(7);
    expect(projection.alignedPassRate).toBe(100);
    expect(projection.buckets).toContainEqual({
      key: "unknown",
      label: "Unknown",
      messageCount: 7,
      percentage: 70,
      compliant: null,
    });
    expect(projection.details[0]).toMatchObject({
      bucket: "unknown",
      compliant: null,
    });
    expect(projection.details[0]?.explanation).not.toContain("DMARC fails");
  });

  it("counts report inclusion origins independently from alignment outcomes", () => {
    const projection = buildAlignmentBreakdown([
      { ...alignment(7, 4, "pass", "pass"), inclusionOrigin: "authentically-included" },
      { ...alignment(8, 3, "pass", "fail"), inclusionOrigin: "operator-included" },
      { ...alignment(9, 2, "unknown", "fail"), inclusionOrigin: "unassessed" },
    ]);

    expect(projection.authenticityOrigins).toEqual({
      authenticallyIncluded: 4,
      operatorIncluded: 3,
      unassessed: 2,
    });
  });
});
