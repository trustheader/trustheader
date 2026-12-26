import { describe, expect, it, vi } from "vitest";
import { parseInboundRecipient } from "../../../src/ingest/inbound/addressing";
import {
  admitInboundCopy,
  INBOUND_COPY_ADMISSION_CONFIG_KEYS,
  INBOUND_COPY_ADMISSION_DEFAULTS,
  INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES,
  INBOUND_COPY_ADMISSION_WINDOWS_SECONDS,
  INBOUND_MESSAGE_MAX_BYTES,
  type InboundAdmissionConfigEnvironment,
  inboundAdmissionCorrespondentKey,
  readInboundAdmissionConfig,
} from "../../../src/ingest/inbound/admission";
import { classifyInboundCopy } from "../../../src/ingest/inbound/classify";
import {
  extractInboundHeaders,
  MAX_CAPTURE_HEADER_NAMES,
  MAX_HEADER_BYTES,
  MAX_HEADER_VALUE_BYTES,
  MAX_LINE_BYTES,
  MAX_NON_MESSAGE_PART_BYTES,
  takeInboundCaptureStructureOutcome,
} from "../../../src/ingest/inbound/headers";
import {
  type BoundedInboundHeaders,
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
} from "../../../src/ingest/inbound/types";

const receivedAt = "2026-08-24T12:00:00.000Z";
const correspondentKey = inboundAdmissionCorrespondentKey("a".repeat(64));
const expectedAdmissionLimits = {
  tenantRateMessagesPerMinute: 60,
  tenantCardinalityMessagesPerDay: 10_000,
  tenantQuotaBytesPerDay: 10_000 * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES,
  noveltyReserveMessagesPerDay: 1_000,
  noveltyReserveBytesPerDay: 1_000 * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES,
};
const fakeDailyBudget = {
  messages: { used: 0, limit: 10_000, remaining: 10_000 },
  bytes: {
    used: 0,
    limit: 10_000 * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES,
    remaining: 10_000 * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES,
  },
};
const admissionConfig = {
  [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute]: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute,
  ),
  [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay]: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantCardinalityMessagesPerDay,
  ),
};
const missingCapacityConfig: InboundAdmissionConfigEnvironment = {
  [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute]: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute,
  ),
};
const emptyHeaders: BoundedInboundHeaders = {
  senderDomain: null,
  recipientDomains: [],
  authenticationResults: [],
  receivedSpf: [],
  arcAuthenticationResults: [],
  arcSeals: [],
  listIdDomains: [],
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
  it("centrally declares conservative numeric limits and fixed windows", () => {
    expect(INBOUND_COPY_ADMISSION_DEFAULTS).toEqual({
      tenantRateMessagesPerMinute: 60,
      tenantCardinalityMessagesPerDay: 10_000,
    });
    expect(INBOUND_COPY_ADMISSION_WINDOWS_SECONDS).toEqual({
      rate: 60,
      daily: 86_400,
    });
    expect(readInboundAdmissionConfig(admissionConfig)).toEqual({
      valid: true,
      limits: expectedAdmissionLimits,
    });
  });

  it.each([
    ["missing daily capacity", missingCapacityConfig, "configuration-unavailable"],
    [
      "invalid rate",
      { ...admissionConfig, [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute]: "0" },
      "configuration-invalid",
    ],
    [
      "invalid cardinality",
      {
        ...admissionConfig,
        [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay]: "1.5",
      },
      "configuration-invalid",
    ],
  ] as const)("rejects %s config before policy reservation", async (_case, config, reason) => {
    const reserve = vi.fn(async () => admitReservation());
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: 1,
        receivedAt,
        config,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("rejects disabled, oversized and policy-less receipts without reserving quota", async () => {
    const reserve = vi.fn(async () => admitReservation());
    await expect(
      admitInboundCopy({
        enabled: false,
        tenantId: "tenant-a",
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "feature-disabled" });
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: INBOUND_MESSAGE_MAX_BYTES + 1,
        receivedAt,
        config: admissionConfig,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "message-too-large" });
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
      }),
    ).resolves.toEqual({ admitted: false, reason: "policy-unavailable" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([
    "quota-exhausted",
    "rate-limited",
    "cardinality-exhausted",
    "fairness-reserved",
  ] as const)("fails closed on %s", async (decision) => {
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
        policy: {
          reserve: async () => ({
            decision: "reject",
            reason: decision,
            bound:
              decision === "rate-limited"
                ? "rate"
                : decision === "quota-exhausted"
                  ? "quota"
                  : "cardinality",
            consumingCorrespondentKey: correspondentKey,
            dailyBudget: fakeDailyBudget,
          }),
        },
      }),
    ).resolves.toMatchObject({
      admitted: false,
      reason: decision,
      bound:
        decision === "rate-limited"
          ? "rate"
          : decision === "quota-exhausted"
            ? "quota"
            : "cardinality",
      consumingCorrespondentKey: correspondentKey,
    });
  });

  it("enforces the derived single-message daily quota before state reservation", async () => {
    const reserve = vi.fn(async () => admitReservation());
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES + 1,
        receivedAt,
        config: {
          ...admissionConfig,
          [INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay]: "1",
        },
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "quota-exhausted", bound: "quota" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("fails closed when a trustworthy correspondent key is unavailable", async () => {
    const reserve = vi.fn(async () => admitReservation());
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
        policy: { reserve },
      }),
    ).resolves.toEqual({ admitted: false, reason: "correspondent-unavailable" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("passes all configured dimensions to the tenant reservation", async () => {
    const reserve = vi.fn(async () => admitReservation());
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
        policy: { reserve },
      }),
    ).resolves.toMatchObject({ admitted: true });
    expect(reserve).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      correspondentKey,
      rawSize: 1,
      receivedAt,
      limits: expectedAdmissionLimits,
    });
  });

  it("fails closed when the admission backend throws", async () => {
    await expect(
      admitInboundCopy({
        enabled: true,
        tenantId: "tenant-a",
        correspondentKey,
        rawSize: 1,
        receivedAt,
        config: admissionConfig,
        policy: { reserve: async () => Promise.reject(new Error("quota backend unavailable")) },
      }),
    ).resolves.toEqual({ admitted: false, reason: "policy-unavailable" });
  });
});

function admitReservation() {
  return { decision: "admit" as const, dailyBudget: fakeDailyBudget };
}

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

  it("captures only bounded header names and MIME shape when explicitly requested", async () => {
    const result = await extractInboundHeaders(
      chunkedStream([
        "From: Sender <sender@source.invalid>\r\nInvalid Header: secret-value\r\nAuthentication-Results: receiver.invalid; spf=pass\r\nList-Id: Private label <list.example.invalid>\r\n\r\n",
      ]).stream,
      undefined,
      { captureStructure: true },
    );

    expect(result.structure).toEqual({
      outerHeaderNames: ["other-header", "authentication-results", "list-id"],
      embeddedHeaderNames: null,
      wrapper: "direct",
    });
    const serialized = JSON.stringify(result.structure);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("Private label");
    expect(serialized).not.toContain("sender@");
    expect(serialized).not.toContain("invalid-header-name");
  });

  it("keeps alternating approved and non-approved names over the structural limit non-assessable", async () => {
    const approvedNames = [
      "Authentication-Results",
      "Received-SPF",
      "ARC-Authentication-Results",
      "ARC-Seal",
      "List-Id",
    ];
    const alternatingNames = Array.from(
      { length: MAX_CAPTURE_HEADER_NAMES / 2 + 2 },
      (_, index) => [
        `${approvedNames[index % approvedNames.length]}: bounded`,
        `X-Shape-${String(index)}: bounded`,
      ],
    ).flat();
    const result = await extractInboundHeaders(
      chunkedStream([`${alternatingNames.join("\r\n")}\r\n\r\n`]).stream,
      undefined,
      {
        captureStructure: true,
      },
    );

    expect(result.structure).toBeUndefined();
    expect(result.outer.authenticationResults).toHaveLength(10);
    expect(result.outer.arcAuthenticationResults).toHaveLength(10);
    expect(takeInboundCaptureStructureOutcome(result)).toBe("header-name-cardinality-exceeded");
  });

  it("captures a long consecutive run of non-approved names as one sentinel", async () => {
    const fields = Array.from({ length: MAX_CAPTURE_HEADER_NAMES + 8 }, (_, index) => {
      return `X-Shape-${String(index)}: retained nowhere`;
    }).join("\r\n");
    const result = await extractInboundHeaders(
      chunkedStream([`${fields}\r\n\r\n`]).stream,
      undefined,
      { captureStructure: true },
    );

    expect(result.structure).toEqual({
      outerHeaderNames: ["other-header"],
      embeddedHeaderNames: null,
      wrapper: "direct",
    });
    expect(result.outer).toEqual(emptyHeaders);
    expect(takeInboundCaptureStructureOutcome(result)).toBe("available");
    expect(JSON.stringify(result)).not.toContain("retained nowhere");
  });

  it("retains a List-Id domain without retaining its display text or any local-part", async () => {
    const result = await extractInboundHeaders(
      chunkedStream([
        "From: Sender <sender@source.invalid>\r\nList-Id: Customer Reports <newsletter.example.invalid>\r\n\r\n",
      ]).stream,
    );

    expect(result.outer.listIdDomains).toEqual(["newsletter.example.invalid"]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Customer Reports");
    expect(serialized).not.toContain("sender@");
  });

  it("extracts embedded journal headers, ignores forged trust and cancels before its body", async () => {
    const input = chunkedStream([
      "Content-Type: multipart/mixed; boundary=journal\r\nFrom: wrapper@relay.invalid\r\n\r\n--journal\r\nContent-Type: message/rfc822\r\n\r\nFrom: forged@tenant.invalid\r\nTo: target@tenant.invalid\r\nAuthentication-Results: forged.invalid; dkim=pass\r\n\r\n",
      "SECRET EMBEDDED BODY",
    ]);
    const result = await extractInboundHeaders(input.stream, undefined, { captureStructure: true });
    expect(result.embedded?.senderDomain).toBe("tenant.invalid");
    expect(result.embedded?.authenticationResults).toEqual(["forged.invalid; dkim=pass"]);
    expect(result.structure).toEqual({
      outerHeaderNames: ["other-header"],
      embeddedHeaderNames: ["other-header", "authentication-results"],
      wrapper: "multipart-message-rfc822",
    });
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls).toHaveBeenCalledTimes(1);
  });

  it("finds a multipart boundary continued onto a folded Content-Type line", async () => {
    const input = chunkedStream([
      "Content-Type: multipart/mixed;\r\n boundary=folded-journal\r\nFrom: wrapper@relay.invalid\r\n\r\n--folded-journal\r\nContent-Type: message/rfc822\r\n\r\nFrom: sender@source.invalid\r\nTo: target@tenant.invalid\r\n\r\n",
      "SECRET EMBEDDED BODY",
    ]);

    const result = await extractInboundHeaders(input.stream);

    expect(result.embedded?.senderDomain).toBe("source.invalid");
    expect(result.embedded?.recipientDomains).toEqual(["tenant.invalid"]);
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls).toHaveBeenCalledTimes(1);
  });

  it("unfolds Authentication-Results family continuations equivalently", async () => {
    const unfolded = [
      "From: sender@source.invalid",
      "To: person@tenant.invalid",
      "Authentication-Results: receiver.invalid; spf=pass dkim=pass",
      "Received-SPF: pass; receiver=receiver.invalid client-ip=192.0.2.10",
      "ARC-Authentication-Results: i=1; relay.invalid; dkim=pass ignored-folding-is-still-one-space",
      "ARC-Seal: i=1; a=rsa-sha256; cv=pass; d=relay.invalid",
      "",
    ].join("\r\n");
    const folded = [
      "From: sender@source.invalid",
      "To: person@tenant.invalid",
      "Authentication-Results: receiver.invalid; spf=pass",
      "\tdkim=pass",
      "Received-SPF: pass; receiver=receiver.invalid",
      "\tclient-ip=192.0.2.10",
      "ARC-Authentication-Results: i=1; relay.invalid; dkim=pass",
      "\tignored-folding-is-still-one-space",
      "ARC-Seal: i=1; a=rsa-sha256; cv=pass;",
      "\td=relay.invalid",
      "",
    ].join("\r\n");

    await expect(extractInboundHeaders(chunkedStream([folded]).stream)).resolves.toEqual(
      await extractInboundHeaders(chunkedStream([unfolded]).stream),
    );
  });

  it("keeps repeated physical authentication fields distinct while unfolding each one", async () => {
    const result = await extractInboundHeaders(
      chunkedStream([
        "Authentication-Results: first.invalid; spf=pass\r\n\tdkim=pass\r\n",
        "Authentication-Results: second.invalid; dmarc=pass\r\n\tarc=pass\r\n\r\n",
      ]).stream,
    );

    expect(result.outer.authenticationResults).toEqual([
      "first.invalid; spf=pass dkim=pass",
      "second.invalid; dmarc=pass arc=pass",
    ]);
  });

  it("extracts bounded recipient domains from large folded To and Cc headers without buffering raw values", async () => {
    const foldedRecipients = Array.from(
      { length: 120 },
      (_, index) => `\t"Recipient ${String(index)}" <recipient-${String(index)}@tenant.invalid>,`,
    ).join("\r\n");
    const foldedCc = Array.from(
      { length: 120 },
      (_, index) =>
        `\t"Copied ${String(index)}" <copied-${String(index)}@other-${String(index)}.invalid>,`,
    ).join("\r\n");
    expect(new TextEncoder().encode(foldedRecipients).byteLength).toBeGreaterThan(
      MAX_HEADER_VALUE_BYTES,
    );

    const result = await extractInboundHeaders(
      chunkedStream([
        `From: sender@source.invalid\r\n`,
        `To: primary@tenant.invalid,\r\n${foldedRecipients}\r\n`,
        `Cc: copy@cc-first.invalid,\r\n${foldedCc}\r\n\r\n`,
      ]).stream,
    );

    expect(result.outer.senderDomain).toBe("source.invalid");
    expect(result.outer.recipientDomains).toHaveLength(16);
    expect(result.outer.recipientDomains[0]).toBe("tenant.invalid");
    expect(result.outer.recipientDomains[1]).toBe("cc-first.invalid");
  });

  it("scales with the length of authentication fields and preserves their domains", async () => {
    async function sample(size: number) {
      const value = "a=".repeat(size / 2);
      const input = `Authentication-Results: ${value}\r\nAuthentication-Results: ${value.slice(0, -16)}@example.invalid\r\n\r\n`;
      const start = performance.now();
      const result = await extractInboundHeaders(chunkedStream([input]).stream);
      const elapsed = performance.now() - start;
      expect(result.outer.authenticationResults).toEqual([value, "a=example.invalid"]);
      return elapsed;
    }
    await sample(4096);
    const small: number[] = [];
    const large: number[] = [];
    for (let i = 0; i < 9; i++) {
      small.push(await sample(512));
      large.push(await sample(4096));
    }
    const median = (times: number[]) => times.sort((a, b) => a - b)[4] ?? 0;
    expect(median(large)).toBeLessThan(16 * median(small));
  });

  it("accepts verbose authentication headers up to the 4 KiB ceiling and still rejects larger values", async () => {
    const verboseAuthValue = `receiver.invalid; spf=pass; dkim=pass header.b=${"a".repeat(3 * 1024)}`;
    const accepted = await extractInboundHeaders(
      chunkedStream([`Authentication-Results: ${verboseAuthValue}\r\n\r\n`]).stream,
    );
    expect(accepted.outer.authenticationResults).toEqual([verboseAuthValue]);

    await expect(
      extractInboundHeaders(
        chunkedStream([
          "Authentication-Results: receiver.invalid; spf=pass\r\n",
          `${"\t"}${"x".repeat(MAX_HEADER_VALUE_BYTES)}\r\n\r\n`,
        ]).stream,
      ),
    ).rejects.toThrow("inbound-header-value-too-large");
  });

  it("keeps line, header-byte and cardinality ceilings fail closed with folds", async () => {
    await expect(
      extractInboundHeaders(
        chunkedStream([
          "Authentication-Results: receiver.invalid; spf=pass\r\n",
          `\t${"x".repeat(MAX_LINE_BYTES)}\r\n\r\n`,
        ]).stream,
      ),
    ).rejects.toThrow("inbound-header-line-too-large");

    const padding = Array.from(
      { length: Math.ceil(MAX_HEADER_BYTES / 12_000) },
      () => `X-Padding: ${"x".repeat(11_980)}\r\n`,
    ).join("");
    await expect(extractInboundHeaders(chunkedStream([`${padding}\r\n`]).stream)).rejects.toThrow(
      "inbound-header-bytes-exceeded",
    );

    const fields = Array.from(
      { length: 17 },
      (_, index) =>
        `Authentication-Results: receiver-${String(index)}.invalid; spf=pass\r\n\tdkim=pass`,
    ).join("\r\n");
    await expect(
      extractInboundHeaders(chunkedStream([`${fields}\r\n\r\n`]).stream),
    ).rejects.toThrow("inbound-header-cardinality-exceeded");
  });

  it("rejects hostile header cardinality", async () => {
    const headers = Array.from({ length: 17 }, (_, index) => `Received-SPF: pass ${index}`).join(
      "\r\n",
    );
    await expect(
      extractInboundHeaders(chunkedStream([`${headers}\r\n\r\n`]).stream),
    ).rejects.toThrow("inbound-header-cardinality-exceeded");
  });

  it("admits after skipping an oversized non-message multipart part", async () => {
    const line = "x".repeat(8 * 1024);
    const body = Array.from(
      { length: Math.ceil((MAX_NON_MESSAGE_PART_BYTES + 1) / (line.length + 2)) },
      () => `${line}\r\n`,
    );
    const input = chunkedStream([
      "Content-Type: multipart/mixed; boundary=journal\r\n\r\n--journal\r\nContent-Type: text/plain\r\n\r\n",
      ...body,
      "tail-secret\r\n--journal--\r\n",
      "body-after-closing-boundary",
    ]);

    const result = await extractInboundHeaders(input.stream);
    expect(result).toEqual({
      outer: emptyHeaders,
      embedded: null,
    });
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls.mock.calls.length).toBeLessThanOrEqual(body.length + 3);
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
      receivingChannelId: "a".repeat(32),
      correspondent: { senderDomain: "source.invalid" },
      receivedAt,
      classification: "dual-delivery",
      headers: {
        ...emptyHeaders,
        senderDomain: "source.invalid",
        recipientDomains: ["tenant.invalid"],
      },
      authenticationEvidencePolicy: "rfc8617-arc",
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
    const serialized = JSON.stringify(message);
    for (const forbidden of ["body", "subject", "r2Key", "raw", "sender@", "person@"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
