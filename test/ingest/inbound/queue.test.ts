import { describe, expect, it, vi } from "vitest";

import {
  extractVerdicts,
  isInboundCopyMessage,
  isInboundNotAssessableMessage,
  parseInboundAuthenticationEvidence,
  persistInboundCopyMessage,
} from "../../../src/ingest/inbound/queue";
import type {
  InboundCopyMessage,
  InboundNotAssessableMessage,
} from "../../../src/ingest/inbound/types";

const message: InboundCopyMessage = {
  kind: "inbound-copy",
  receiptId: "receipt-synthetic",
  tenantId: "tenant-a",
  receivingChannelId: "a".repeat(32),
  correspondent: { senderDomain: "source.invalid" },
  receivedAt: "2026-08-24T12:00:00.000Z",
  classification: "dual-delivery",
  headers: {
    senderDomain: "source.invalid",
    recipientDomains: ["tenant.invalid"],
    authenticationResults: ["receiver.invalid; spf=pass"],
    receivedSpf: [],
    arcAuthenticationResults: [],
    arcSeals: [],
    listIdDomains: [],
  },
  authenticationEvidencePolicy: "rfc8617-arc",
  verdictProvenance: "unverified-channel",
};

const capture = {
  expiresAt: "2026-08-24T12:30:00.000Z",
  structure: {
    outerHeaderNames: ["other-header", "authentication-results"],
    embeddedHeaderNames: null,
    wrapper: "direct" as const,
    selectedHeaderBoundary: "outer" as const,
    approvedHeaderOrder: ["authentication-results" as const],
  },
};

const notAssessableMessage: InboundNotAssessableMessage = {
  kind: "inbound-not-assessable",
  tenantId: "tenant-a",
  receiptId: "receipt-unassessable",
  receivingChannelId: "a".repeat(32),
  receivedAt: "2026-08-24T12:00:00.000Z",
  reason: "no-evaluable-evidence",
};

describe("inbound metadata queue processing", () => {
  it("recognises only the fixed metadata-only non-assessable variant", () => {
    expect(isInboundNotAssessableMessage(notAssessableMessage)).toBe(true);
    expect(
      isInboundNotAssessableMessage({ ...notAssessableMessage, headers: { secret: "discard" } }),
    ).toBe(false);
    expect(isInboundNotAssessableMessage({ ...notAssessableMessage, reason: "other-reason" })).toBe(
      false,
    );
    expect(
      isInboundNotAssessableMessage({ ...notAssessableMessage, receivedAt: "not-a-timestamp" }),
    ).toBe(false);
  });

  it("recognises the closed body-free discriminator and persists extracted verdicts", async () => {
    const batch = vi.fn(async () => undefined);
    const prepare = vi.fn(() => ({ bind: vi.fn(() => ({})) }));
    expect(isInboundCopyMessage(message)).toBe(true);
    expect(extractVerdicts(message)).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
    ]);
    await persistInboundCopyMessage({ batch, prepare } as never, message);
    expect(batch).toHaveBeenCalledOnce();
  });

  it("rejects omitted and null identities after the compatibility horizon", () => {
    const { receivingChannelId: _receivingChannelId, ...omittedIdentity } = message;
    expect(isInboundCopyMessage(omittedIdentity)).toBe(false);
    expect(isInboundCopyMessage({ ...message, receivingChannelId: "c".repeat(32) })).toBe(true);
    expect(isInboundCopyMessage({ ...message, receivingChannelId: null })).toBe(false);
    expect(isInboundCopyMessage({ ...message, receivingChannelId: "not-a-channel" })).toBe(false);
  });

  it("marks receipt only after a qualifying inbound copy has persisted", async () => {
    const batch = vi.fn(async () => undefined);
    const prepare = vi.fn(() => ({ bind: vi.fn(() => ({})) }));
    const markReceiptObserved = vi.fn(async () => undefined);

    await persistInboundCopyMessage({ batch, prepare } as never, message, {
      markReceiptObserved,
    });

    expect(batch).toHaveBeenCalledOnce();
    expect(markReceiptObserved).toHaveBeenCalledExactlyOnceWith(
      "tenant-a",
      "a".repeat(32),
      message.receivedAt,
    );
  });

  it("does not mark receipt when the evidence write fails", async () => {
    const markReceiptObserved = vi.fn(async () => undefined);
    await expect(
      persistInboundCopyMessage(
        {
          batch: vi.fn(async () => Promise.reject(new Error("D1 unavailable"))),
          prepare: vi.fn(() => ({ bind: vi.fn(() => ({})) })),
        } as never,
        message,
        { markReceiptObserved },
      ),
    ).rejects.toThrow("D1 unavailable");
    expect(markReceiptObserved).not.toHaveBeenCalled();
  });

  it("persists a valid shape-only capture only after evidence and receipt observation", async () => {
    const sequence: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await persistInboundCopyMessage(
        {
          batch: vi.fn(async () => void sequence.push("evidence")),
          prepare: vi.fn(() => ({ bind: vi.fn(() => ({})) })),
        } as never,
        { ...message, capture },
        { markReceiptObserved: async () => void sequence.push("receipt") },
        { save: async () => void sequence.push("capture") },
      );

      expect(sequence).toEqual(["evidence", "receipt", "capture"]);
      expect(log.mock.calls.map(([entry]) => JSON.parse(String(entry)))).toContainEqual({
        event: "inbound-capture-persistence-stage",
        stage: "receipt-observed",
      });
    } finally {
      log.mockRestore();
    }
  });

  it("rejects malformed capture messages before persistence", () => {
    expect(
      isInboundCopyMessage({
        ...message,
        capture: {
          ...capture,
          structure: { ...capture.structure, approvedHeaderOrder: ["list-id"] },
        },
      }),
    ).toBe(false);
  });

  it("fails closed for a bare result instead of inferring the Microsoft dialect", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: { ...message.headers, authenticationResults: ["spf=pass"] },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("records a bounded malformed verdict instead of creating a poison queue item", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: { ...message.headers, authenticationResults: ["receiver.invalid; spf="] },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("retains valid plain verdict groups when a sibling group is malformed", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: {
          ...message.headers,
          authenticationResults: [
            "receiver.invalid; dkim=pass header.d=source.invalid",
            "receiver.invalid; spf=",
          ],
          receivedSpf: ["pass; client-ip=192.0.2.10"],
        },
      }),
    ).toEqual([
      { method: "dkim", result: "pass", provenance: "unverified-channel" },
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("parses RFC 8617 AAR through RFC 8601 without enabling a provider dialect", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: [
            "i=1; receiver.invalid 1; spf=pass smtp.mailfrom=source.invalid; dkim=pass header.d=source.invalid; arc=pass",
          ],
        },
      }),
    ).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "dkim", result: "pass", provenance: "unverified-channel" },
      { method: "arc", result: "pass", provenance: "unverified-channel" },
    ]);
  });

  it("parses the captured ARC shape with a documented bare action deviation", () => {
    expect(
      extractVerdicts({
        ...message,
        classification: "journal-wrapper",
        authenticationEvidencePolicy: "rfc8617-arc-microsoft-365",
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: [
            "i=1; receiver.invalid 1; spf=pass (sender ip is 192.0.2.10) smtp.rcpttodomain=tenant.invalid smtp.mailfrom=source.invalid; dmarc=pass (p=quarantine sp=none pct=10) action=none header.from=source.invalid; dkim=pass (signature was verified) header.d=source.invalid; arc=pass (0 oda=0 ltdi=1)",
          ],
        },
      }),
    ).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "dmarc", result: "pass", provenance: "unverified-channel" },
      { method: "dkim", result: "pass", provenance: "unverified-channel" },
      { method: "arc", result: "pass", provenance: "unverified-channel" },
    ]);
  });

  it("does not enable the provider deviation from ARC header syntax", () => {
    expect(
      extractVerdicts({
        ...message,
        classification: "journal-wrapper",
        authenticationEvidencePolicy: "rfc8617-arc",
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: [
            "i=1; receiver.invalid 1; dmarc=pass action=none header.from=source.invalid",
          ],
        },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  describe("plain Authentication-Results on the Microsoft journal route", () => {
    const providerHeader =
      "mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.10) smtp.mailfrom=source.invalid; dkim=pass (signature was verified) header.d=source.invalid;dmarc=pass action=none header.from=source.invalid;compauth=pass reason=100";
    const { authenticationEvidencePolicy: _policy, ...withoutPolicy } = message;
    const journal = (
      authenticationResults: string[],
      authenticationEvidencePolicy: InboundCopyMessage["authenticationEvidencePolicy"],
    ) =>
      extractVerdicts({
        ...withoutPolicy,
        classification: "journal-wrapper",
        ...(authenticationEvidencePolicy === undefined ? {} : { authenticationEvidencePolicy }),
        headers: { ...message.headers, authenticationResults },
      });
    const malformed = [
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ];

    it("reads the provider's own header in the provider dialect", () => {
      expect(journal([providerHeader], "rfc8617-arc-microsoft-365")).toEqual(
        ["spf", "dkim", "dmarc", "compauth"].map((method) => ({
          method,
          result: "pass",
          provenance: "unverified-channel",
        })),
      );
    });

    it("keeps the same header strict on any other route", () => {
      expect(journal([providerHeader], "rfc8617-arc")).toEqual(malformed);
      expect(journal([providerHeader], undefined)).toEqual(malformed);
    });

    it("gives a header without the provider's authserv-id no relaxed parsing", () => {
      for (const value of [
        providerHeader.replace("mx.microsoft.com 1; ", ""),
        providerHeader.replace("mx.microsoft.com", "relay.invalid"),
        providerHeader.replace("mx.microsoft.com 1", "mx.microsoft.com 2"),
      ]) {
        expect(journal([value], "rfc8617-arc-microsoft-365")).toEqual(malformed);
      }
    });

    it("still reports an over-nested provider header as malformed", () => {
      expect(
        journal(
          [`mx.microsoft.com 1; spf=pass ${"(".repeat(64)}x${")".repeat(64)}`],
          "rfc8617-arc-microsoft-365",
        ),
      ).toEqual(malformed);
    });
  });

  it("keeps malformed ARC payloads explicit rather than selecting a relaxed dialect", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: ["i=1; spf=pass smtp.mailfrom=source.invalid"],
        },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("reserves bounded verdict capacity for malformed header groups", () => {
    const verdicts = extractVerdicts({
      ...message,
      headers: {
        ...message.headers,
        authenticationResults: [
          `receiver.invalid; ${Array.from({ length: 32 }, () => "spf=pass").join("; ")}`,
        ],
        arcAuthenticationResults: ["i=1; spf=pass"],
      },
    });

    expect(verdicts).toHaveLength(32);
    expect(verdicts.at(-1)).toEqual({
      method: "authentication",
      result: "malformed",
      provenance: "unverified-channel",
    });
  });

  it("shares header count, byte and result budgets while isolating malformed values", () => {
    const manyResults = (count: number) =>
      `receiver.invalid; ${Array.from({ length: count }, () => "dkim=pass header.d=source.invalid").join("; ")}`;
    const resultBound = parseInboundAuthenticationEvidence({
      ...message,
      headers: {
        ...message.headers,
        authenticationResults: [manyResults(70), manyResults(70)],
      },
    });
    expect(resultBound.evidence.observations).toHaveLength(70);
    expect(resultBound.malformedCount).toBe(1);

    const countBound = parseInboundAuthenticationEvidence({
      ...message,
      headers: {
        ...message.headers,
        authenticationResults: Array.from(
          { length: 65 },
          () => "receiver.invalid; dkim=pass header.d=source.invalid",
        ),
      },
    });
    expect(countBound.evidence.observations).toHaveLength(64);
    expect(countBound.malformedCount).toBe(1);

    const largeComment = "x".repeat(140 * 1024);
    const byteBound = parseInboundAuthenticationEvidence({
      ...message,
      headers: {
        ...message.headers,
        authenticationResults: [
          `receiver.invalid (${largeComment}); dkim=pass header.d=source.invalid`,
          `receiver.invalid (${largeComment}); dkim=pass header.d=source.invalid`,
        ],
      },
    });
    expect(byteBound.evidence.observations).toHaveLength(1);
    expect(byteBound.malformedCount).toBe(1);
  });

  it("records an unsupported RFC 8601 authserv version as malformed", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: ["i=1; receiver.invalid 2; spf=pass"],
        },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("keeps an empty strict RFC 8601 result segment malformed", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: {
          ...message.headers,
          authenticationResults: ["receiver.invalid; spf=pass;"],
        },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("requires the channel-supplied ARC policy and retains valid RFC 8601 observations", () => {
    expect(
      extractVerdicts({
        ...message,
        authenticationEvidencePolicy: "rfc8601-only",
        headers: {
          ...message.headers,
          authenticationResults: ["receiver.invalid; spf=pass"],
          arcAuthenticationResults: ["i=1; receiver.invalid; dkim=pass header.d=source.invalid"],
        },
      }),
    ).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("keeps pre-policy queued messages compatible but does not enable ARC from their headers", () => {
    const { authenticationEvidencePolicy: _ignoredPolicy, ...prePolicyMessage } = message;
    expect(isInboundCopyMessage(prePolicyMessage)).toBe(true);
    expect(
      extractVerdicts({
        ...prePolicyMessage,
        headers: {
          ...message.headers,
          authenticationResults: [],
          arcAuthenticationResults: ["i=1; receiver.invalid; dkim=pass header.d=source.invalid"],
        },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });
});
