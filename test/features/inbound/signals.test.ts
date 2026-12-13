import { describe, expect, it } from "vitest";
import {
  detectInboundSignalSet,
  detectInboundSignals,
  detectReplyToMismatch,
} from "../../../src/features/inbound/signals";
import { assessInboundEvidence } from "../../../src/features/inbound/verdict-quality";
import type {
  AuthenticationObservation,
  ParsedAuthenticationEvidence,
} from "../../../src/ingest/inbound/authentication-results";

const directMx = {
  status: "available" as const,
  hosts: ["mx.mailbox.invalid"],
  expectedMailboxDomains: ["mx.mailbox.invalid"],
};

function authentication(
  observations: readonly AuthenticationObservation[],
): ParsedAuthenticationEvidence {
  return { observations, arcExplanation: null };
}

function observation(
  overrides: Partial<AuthenticationObservation> = {},
): AuthenticationObservation {
  return {
    sourceHeader: "authentication-results",
    method: "dmarc",
    result: "pass",
    resultClass: "registered",
    dialect: "rfc8601",
    evaluatedBy: {
      label: "evaluated-by-the-receiving-infrastructure",
      identifier: "mx.mailbox.invalid",
    },
    provenance: "unverified-channel",
    identityDomain: null,
    identityProperties: [],
    action: null,
    reasonCode: null,
    deviations: [],
    ...overrides,
  };
}

describe("inbound header-only signals", () => {
  it("detects self-spoof from a monitored From domain and its reported DMARC failure", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: {
        senderDomain: "tenant.invalid",
        authenticationResults: ["mx.mailbox.invalid; dmarc=fail"],
      },
    });
    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "tenant.invalid",
      receiptId: "receipt-self-spoof",
      observedAt: "2026-08-26T00:00:00.000Z",
      monitoredDomains: ["tenant.invalid"],
      headers: { senderDomain: "tenant.invalid" },
      authentication: authentication([
        observation({
          result: "fail",
          identityDomain: "tenant.invalid",
          identityProperties: [
            { ptype: "header", property: "from", identityDomain: "tenant.invalid" },
          ],
        }),
        observation({ method: "compauth", result: "pass", resultClass: "receiver-extension" }),
      ]),
      quality,
      replyToState: "available",
      replyToDomain: null,
    });

    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toMatchObject({
      kind: "self-spoof",
      subjectCorrespondentDomain: "tenant.invalid",
      evidence: {
        failingMethods: ["dmarc"],
        verdictProvenance: "unverified-channel",
      },
    });
    expect(result.receiverObservations).toEqual([
      expect.objectContaining({ method: "compauth", treatment: "observation-only" }),
    ]);
  });

  it("refuses to turn a gateway-path failure into a self-spoof verdict", () => {
    const quality = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["edge.gateway.invalid"],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
      },
      headers: {
        senderDomain: "tenant.invalid",
        authenticationResults: ["mx.mailbox.invalid; dmarc=fail"],
      },
    });
    const signals = detectInboundSignals({
      subjectCorrespondentDomain: "tenant.invalid",
      monitoredDomains: ["tenant.invalid"],
      headers: { senderDomain: "tenant.invalid" },
      authentication: authentication([observation({ result: "fail" })]),
      quality,
      replyToState: "available",
      replyToDomain: null,
    });

    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: "not-assessable",
      evidence: { qualityState: "not-assessable", excludedFromScores: true },
    });
  });

  it("uses the existing permutation engine and bounded edit distance for lookalikes", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: {
        senderDomain: "exampel.invalid",
        authenticationResults: ["mx.mailbox.invalid; dmarc=pass"],
      },
    });
    const permutationSignals = detectInboundSignals({
      subjectCorrespondentDomain: "exampel.invalid",
      monitoredDomains: ["example.invalid"],
      headers: { senderDomain: "exampel.invalid" },
      quality,
      replyToState: "available",
      replyToDomain: null,
    });
    expect(permutationSignals).toHaveLength(1);
    expect(permutationSignals[0]).toMatchObject({
      kind: "lookalike",
      evidence: {
        candidateDomain: "exampel.invalid",
        matches: [expect.objectContaining({ targetDomain: "example.invalid" })],
      },
    });

    const editSignals = detectInboundSignals({
      subjectCorrespondentDomain: "partnex.invalid",
      monitoredDomains: ["example.invalid"],
      highVolumeCorrespondents: [{ domain: "partner.invalid", volume: 100 }],
      headers: { senderDomain: "partnex.invalid" },
      quality,
      replyToState: "available",
      replyToDomain: null,
    });
    expect(editSignals[0]).toMatchObject({
      kind: "lookalike",
      evidence: {
        matches: [
          expect.objectContaining({ targetDomain: "partner.invalid", match: "edit-distance" }),
        ],
      },
    });
  });

  it("carries a bounded RDAP registration date as a newly-registered observation", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders(),
    });
    const signals = detectInboundSignals({
      subjectCorrespondentDomain: "new.invalid",
      receiptId: "receipt-new-domain",
      observedAt: "2026-08-26T00:00:00.000Z",
      monitoredDomains: [],
      headers: { senderDomain: "new.invalid" },
      quality,
      registration: {
        source: "rdap",
        registeredAt: "2026-08-01T00:00:00.000Z",
      },
    });

    expect(signals).toEqual([
      expect.objectContaining({
        kind: "newly-registered",
        subjectCorrespondentDomain: "new.invalid",
        evidence: {
          registrationDate: "2026-08-01T00:00:00.000Z",
          registrationAgeDays: 25,
          source: "rdap",
        },
      }),
    ]);
  });

  it("does not manufacture a newly-registered signal when RDAP has no usable registration date", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders(),
    });
    const signals = detectInboundSignals({
      subjectCorrespondentDomain: "unknown.invalid",
      observedAt: "2026-08-26T00:00:00.000Z",
      monitoredDomains: [],
      headers: { senderDomain: "unknown.invalid" },
      quality,
      registration: { source: "rdap", registeredAt: null },
    });

    expect(signals).toEqual([]);
  });

  it("retains independent RDAP evidence when header verdict quality is unavailable", () => {
    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "new.invalid",
      receiptId: "receipt-new-domain-unavailable-headers",
      observedAt: "2026-08-26T00:00:00.000Z",
      monitoredDomains: [],
      headers: { senderDomain: "new.invalid" },
      quality: assessInboundEvidence({
        mxObservation: { status: "unavailable", hosts: [] },
        headers: { senderDomain: "new.invalid" },
      }),
      registration: {
        source: "rdap",
        registeredAt: "2026-08-01T00:00:00.000Z",
      },
    });

    expect(result.signals.map((signal) => signal.kind)).toEqual([
      "not-assessable",
      "newly-registered",
    ]);
  });

  it("keeps Reply-To missingness explicit and detects mismatch only after the seam is available", () => {
    expect(detectReplyToMismatch({ fromDomain: "sender.invalid" })).toMatchObject({
      status: "not-assessable",
      reason: "reply-to-header-not-retained",
    });
    expect(
      detectReplyToMismatch({
        fromDomain: "sender.invalid",
        replyToState: "available",
        replyToDomain: "reply.invalid",
      }),
    ).toEqual({ status: "signal", fromDomain: "sender.invalid", replyToDomain: "reply.invalid" });
  });

  it("bounds receiver extension evidence and never copies hostile header text", () => {
    const secret = "do-not-persist";
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: { authenticationResults: ["mx.mailbox.invalid; dmarc=pass"] },
    });
    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "look.invalid",
      monitoredDomains: ["example.invalid"],
      headers: { senderDomain: "look.invalid", authenticationResults: [secret] },
      authentication: authentication([
        observation({
          method: `${"x".repeat(300)}`,
          result: `${"y".repeat(300)}`,
          resultClass: "unregistered-extension",
          evaluatedBy: { label: "evaluated-by-the-receiving-infrastructure", identifier: secret },
        }),
      ]),
      quality,
      replyToState: "available",
      replyToDomain: null,
    });
    const serialized = JSON.stringify(result);
    expect(serialized.length).toBeLessThan(16_384);
    expect(serialized).not.toContain(secret);
  });

  it("treats forwarding-hop ARC evidence as not assessable even when it contains a pass", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: {
        senderDomain: "sender.invalid",
        authenticationResults: ["mx.mailbox.invalid; dmarc=pass"],
        arcAuthenticationResults: ["i=1; mx.mailbox.invalid; dmarc=pass"],
        arcSeals: ["i=1; a=rsa-sha256; d=forwarder.invalid"],
      },
      authentication: authentication([observation({ sourceHeader: "arc-authentication-results" })]),
    });

    expect(quality).toMatchObject({
      status: "not-assessable",
      reason: "forwarded-re-evaluation",
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });

    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "sender.invalid",
      monitoredDomains: ["sender.invalid"],
      headers: { senderDomain: "sender.invalid" },
      authentication: authentication([observation()]),
      quality,
    });
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toMatchObject({
      kind: "not-assessable",
      evidence: {
        qualityState: "not-assessable",
        reason: "forwarded-re-evaluation",
        excludedFromScores: true,
        excludedFromRates: true,
      },
    });
  });

  it("emits one visible not-assessable signal when quality is unavailable instead of scoring headers", () => {
    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "tenant.invalid",
      monitoredDomains: ["tenant.invalid"],
      headers: { senderDomain: "tenant.invalid" },
      authentication: authentication([observation({ result: "fail" })]),
      quality: null,
    });

    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toMatchObject({
      kind: "not-assessable",
      evidence: { qualityState: "unavailable", excludedFromScores: true, excludedFromRates: true },
    });
    expect(result.deferred).toEqual([]);
  });

  it("defers Reply-To evaluation when the bounded header seam has not retained it", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders(),
    });
    const result = detectInboundSignalSet({
      subjectCorrespondentDomain: "sender.invalid",
      monitoredDomains: ["example.invalid"],
      headers: { senderDomain: "sender.invalid" },
      quality,
      authentication: null,
    });

    expect(result.signals).toEqual([]);
    expect(result.deferred).toEqual([
      expect.objectContaining({
        kind: "reply-to-mismatch",
        status: "not-assessable",
        reason: "reply-to-header-not-retained",
      }),
    ]);
  });

  it("never flags a customer's own subdomain such as login or mail as a lookalike", () => {
    const quality = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders(),
    });
    for (const subdomain of [
      "login.example.invalid",
      "mail.example.invalid",
      "a.example.invalid",
    ]) {
      const result = detectInboundSignalSet({
        subjectCorrespondentDomain: subdomain,
        monitoredDomains: ["example.invalid"],
        headers: { senderDomain: subdomain },
        quality,
        authentication: null,
        maxEditDistance: 2,
      });
      expect(result.signals.filter((s) => s.kind === "lookalike")).toEqual([]);
    }
  });
});

function directHeaders() {
  return {
    senderDomain: "sender.invalid",
    authenticationResults: ["mx.mailbox.invalid; dmarc=pass"],
  };
}

it("uses only the bounded reply domain from the selected message", async () => {
  const { extractInboundHeaders } = await import("../../../src/ingest/inbound/headers");
  const extract = async (reply: string) =>
    (
      await extractInboundHeaders(
        new Blob([
          `From: sender@tenant.invalid\r\nAuthentication-Results: mx.mailbox.invalid; dmarc=pass\r\n${reply}\r\n\r\nprivate-body`,
        ]).stream(),
        undefined,
      )
    ).outer;
  const headers = await extract("Reply-To: Display <private-local@OTHER.invalid>");
  expect(headers).toMatchObject({ replyToDomain: "other.invalid" });
  expect(JSON.stringify(headers)).not.toMatch(/private-|Display/);
  expect(
    detectInboundSignals({
      headers,
      authentication: authentication([observation()]),
      quality: assessInboundEvidence({ mxObservation: directMx, headers }),
      monitoredDomains: [],
      receiptId: "receipt-reply",
      observedAt: "2026-08-26T00:00:00.000Z",
    }),
  ).toContainEqual(expect.objectContaining({ kind: "reply-to-mismatch" }));
  expect(
    (await extract("Reply-To: a@one.invalid\r\nReply-To: b@two.invalid")).replyToDomain,
  ).toBeUndefined();
});
