import { describe, expect, it, vi } from "vitest";
import { parseInboundRecipient } from "../../../src/ingest/inbound/addressing";
import { admitInboundCopy, INBOUND_MESSAGE_MAX_BYTES } from "../../../src/ingest/inbound/admission";
import { classifyInboundCopy } from "../../../src/ingest/inbound/classify";
import { extractInboundHeaders } from "../../../src/ingest/inbound/headers";
import {
  type BoundedInboundHeaders,
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
} from "../../../src/ingest/inbound/types";

const receivedAt = "2026-08-24T12:00:00.000Z";
const emptyHeaders: BoundedInboundHeaders = {
  senderDomain: null,
  recipientDomains: [],
  authenticationResults: [],
  receivedSpf: [],
  arcAuthenticationResults: [],
  arcSeals: [],
};

function chunkedStream(chunks: readonly string[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly pulls: ReturnType<typeof vi.fn>;
} {
  const encoder = new TextEncoder();
  let index = 0;
  const cancel = vi.fn();
  const pulls = vi.fn();
  return {
    cancel,
    pulls,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls();
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(encoder.encode(chunk));
      },
      cancel,
    }),
  };
}

describe("inbound recipient identity", () => {
  it("accepts only the frozen 192-bit lowercase-hex token shape", () => {
    const token = "a".repeat(48);
    expect(parseInboundRecipient(`inbound-${token}@reports.invalid`)).toEqual({
      token,
      reportingDomain: "reports.invalid",
    });
    expect(parseInboundRecipient("inbound-short@reports.invalid")).toBeNull();
    expect(parseInboundRecipient(`${token}@reports.invalid`)).toBeNull();
  });
});

describe("edge admission", () => {
  it("rejects disabled, oversized and policy-less receipts without reserving quota", async () => {
    const reserve = vi.fn(async () => "admit" as const);
    await expect(
      admitInboundCopy({
        enabled: false,
        tenantId: "tenant-a",
        rawSize: 1,
        receivedAt,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "feature-disabled" });
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        rawSize: INBOUND_MESSAGE_MAX_BYTES + 1,
        receivedAt,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "message-too-large" });
    await expect(
      admitInboundCopy({ enabled: true, tenantId: "tenant-a", rawSize: 1, receivedAt }),
    ).resolves.toEqual({ admitted: false, reason: "policy-unavailable" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each(["quota-exhausted", "rate-limited"] as const)("fails closed on %s", async (decision) => {
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        rawSize: 1,
        receivedAt,
        policy: { reserve: async () => decision },
      }),
    ).resolves.toEqual({ admitted: false, reason: decision });
  });
});

describe("header-only extraction", () => {
  it("cancels a direct copy immediately after outer headers and never reads the body chunk", async () => {
    const input = chunkedStream([
      "From: Sender <sender@source.invalid>\r\nTo: Person <person@tenant.invalid>\r\nSubject: private\r\n\r\n",
      "SECRET BODY THAT MUST NOT BE READ",
    ]);
    const result = await extractInboundHeaders(input.stream);
    expect(result).toEqual({
      outer: {
        ...emptyHeaders,
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
      },
      embedded: null,
    });
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("extracts embedded journal headers, ignores forged trust and cancels before its body", async () => {
    const input = chunkedStream([
      "Content-Type: multipart/mixed; boundary=journal\r\nFrom: wrapper@relay.invalid\r\n\r\n--journal\r\nContent-Type: message/rfc822\r\n\r\nFrom: forged@tenant.invalid\r\nTo: target@tenant.invalid\r\nAuthentication-Results: forged.invalid; dkim=pass\r\n\r\n",
      "SECRET EMBEDDED BODY",
    ]);
    const result = await extractInboundHeaders(input.stream);
    expect(result.embedded?.senderDomain).toBe("tenant.invalid");
    expect(result.embedded?.authenticationResults).toEqual(["forged.invalid; dkim=pass"]);
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls).toHaveBeenCalledTimes(1);
  });

  it("rejects hostile header cardinality", async () => {
    const headers = Array.from({ length: 17 }, (_, index) => `Received-SPF: pass ${index}`).join(
      "\r\n",
    );
    await expect(
      extractInboundHeaders(chunkedStream([`${headers}\r\n\r\n`]).stream),
    ).rejects.toThrow("inbound-header-cardinality-exceeded");
  });
});

describe("copy classification", () => {
  const tenantDomains = new Set(["tenant.invalid"]);
  const reportingDomains = new Set(["reports.invalid"]);

  it("keeps a forged wrapper unverified", () => {
    const result = classifyInboundCopy(
      {
        outer: emptyHeaders,
        embedded: {
          ...emptyHeaders,
          senderDomain: "attacker.invalid",
          recipientDomains: ["tenant.invalid"],
          arcAuthenticationResults: ["i=1; arc=pass"],
        },
      },
      tenantDomains,
      reportingDomains,
    );
    expect(result.classification).toBe("journal-wrapper");
    expect(result.verdictProvenance).toBe("unverified-channel");
  });

  it("drops outbound copies but does not mistake self-addressed spoofing for outbound", () => {
    expect(
      classifyInboundCopy(
        {
          outer: {
            ...emptyHeaders,
            senderDomain: "tenant.invalid",
            recipientDomains: ["outside.invalid"],
          },
          embedded: null,
        },
        tenantDomains,
        reportingDomains,
      ).classification,
    ).toBe("outbound-copy");
    expect(
      classifyInboundCopy(
        {
          outer: {
            ...emptyHeaders,
            senderDomain: "tenant.invalid",
            recipientDomains: ["tenant.invalid"],
          },
          embedded: null,
        },
        tenantDomains,
        reportingDomains,
      ).classification,
    ).toBe("dual-delivery");
  });

  it("distinguishes direct dual delivery from ordinary mail to the ingest address", () => {
    expect(
      classifyInboundCopy(
        {
          outer: {
            ...emptyHeaders,
            senderDomain: "source.invalid",
            recipientDomains: ["tenant.invalid"],
          },
          embedded: null,
        },
        tenantDomains,
        reportingDomains,
      ).classification,
    ).toBe("dual-delivery");
    expect(
      classifyInboundCopy(
        {
          outer: {
            ...emptyHeaders,
            senderDomain: "source.invalid",
            recipientDomains: ["reports.invalid"],
          },
          embedded: null,
        },
        tenantDomains,
        reportingDomains,
      ).classification,
    ).toBe("ordinary-mail");
  });
});

describe("metadata-only queue contract", () => {
  it("has no body, raw archive, subject or local-part field", () => {
    const message: InboundCopyMessage = {
      kind: INBOUND_COPY_KIND,
      receiptId: "receipt-synthetic",
      tenantId: "tenant-a",
      correspondent: { senderDomain: "source.invalid" },
      receivedAt,
      classification: "dual-delivery",
      headers: {
        ...emptyHeaders,
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
      },
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
    const serialized = JSON.stringify(message);
    for (const forbidden of ["body", "subject", "r2Key", "raw", "sender@", "person@"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
