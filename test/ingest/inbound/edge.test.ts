import { describe, expect, it, vi } from "vitest";

import {
  INBOUND_COPY_ADMISSION_DEFAULTS,
  type InboundAdmissionPolicy,
} from "../../../src/ingest/inbound/admission";
import { handleInboundCopyAtEdge } from "../../../src/ingest/inbound/edge";
import { extractVerdicts, persistInboundCopyMessage } from "../../../src/ingest/inbound/queue";
import { inboundSenderHmac } from "../../../src/ingest/inbound/sender-evidence";
import type { InboundCopyMessage, InboundQueueMessage } from "../../../src/ingest/inbound/types";

const token = "a".repeat(48);
const receivedAt = "2026-08-24T12:00:00.000Z";
const admissionConfig = {
  TELEMETRY_SUBJECT_KEY_SECRET: "fictional-inbound-sender-evidence-key",
  INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute,
  ),
  INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantCardinalityMessagesPerDay,
  ),
};
const fakeDailyBudget = {
  messages: { used: 0, limit: 10_000, remaining: 10_000 },
  bytes: { used: 0, limit: 10_000 * 256 * 1024, remaining: 10_000 * 256 * 1024 },
};

describe("inbound edge integration", () => {
  it("logs a closed discard sub-reason and permanently rejects via SMTP on extraction failure", async () => {
    const raw = [
      "From: fictional-sender@source.invalid",
      'Content-Type: multipart/mixed; boundary="fictional-delimiter"',
      "",
      "--fictional-delimiter",
      "Content-Type: text/plain",
      "",
      "fictional-attachment-content",
    ].join("\r\n");
    const send = vi.fn();
    const rejected: string[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(
        handleInboundCopyAtEdge({
          message: {
            to: `inbound-${token}@reports.invalid`,
            raw: stream(raw).raw,
            rawSize: new TextEncoder().encode(raw).byteLength,
            setReject: (reason) => rejected.push(reason),
          },
          env: {
            DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
            INGEST_QUEUE: { send },
            ...admissionConfig,
            INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
            INBOUND_ANALYSIS_ENABLED: "true",
            REPORTING_DOMAIN: "reports.invalid",
          },
          receivedAt,
        }),
      ).resolves.toBe(true);
      expect(rejected).toEqual(["inbound extraction rejected: inbound-non-message-part-too-large"]);
      expect(send).not.toHaveBeenCalled();
      const events = logs.mock.calls
        .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
        .filter((event) => event.event === "inbound-extraction-rejection");
      expect(events).toEqual([
        expect.objectContaining({
          reason: "inbound-non-message-part-too-large",
          discardSubReason: "unclosed-boundary",
        }),
      ]);
      for (const rawValue of [
        "fictional-delimiter",
        "fictional-sender",
        "fictional-attachment-content",
      ]) {
        expect(JSON.stringify(events)).not.toContain(rawValue);
      }
    } finally {
      logs.mockRestore();
    }
  });

  it.each([
    ["read-timeout", []],
    [
      "deadline-exceeded",
      [
        [
          "Content-Type: multipart/mixed; boundary=stalled-boundary",
          "",
          "--stalled-boundary",
          "Content-Type: application/octet-stream",
          "",
          ...Array.from({ length: 5 }, () => "x".repeat(16_000)),
          "",
        ].join("\r\n"),
      ],
    ],
  ] as const)(
    "keeps time-based %s extraction failures retryable instead of rejecting via SMTP",
    async (expectedSubReason, initialChunks) => {
      const send = vi.fn();
      const setReject = vi.fn();
      const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
      let chunkIndex = 0;
      const stalledStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = initialChunks[chunkIndex];
          chunkIndex += 1;
          if (next !== undefined) {
            controller.enqueue(new TextEncoder().encode(next));
            return undefined;
          }
          return new Promise<void>(() => undefined);
        },
        cancel() {
          return undefined;
        },
      });
      vi.useFakeTimers();
      try {
        const attempt = handleInboundCopyAtEdge({
          message: {
            to: `inbound-${token}@reports.invalid`,
            raw: stalledStream,
            rawSize: 80_128,
            setReject,
          },
          env: {
            DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
            INGEST_QUEUE: { send },
            ...admissionConfig,
            INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
            INBOUND_ANALYSIS_ENABLED: "true",
            REPORTING_DOMAIN: "reports.invalid",
          },
          receivedAt,
        });
        const rejection = expect(attempt).rejects.toThrow("inbound-non-message-part-too-large");
        await vi.advanceTimersByTimeAsync(1_100);
        await rejection;

        expect(setReject).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        const events = logs.mock.calls
          .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
          .filter((event) => event.event === "inbound-extraction-rejection");
        expect(events).toEqual([
          expect.objectContaining({
            reason: "inbound-non-message-part-too-large",
            discardSubReason: expectedSubReason,
          }),
        ]);
      } finally {
        vi.useRealTimers();
        logs.mockRestore();
      }
    },
  );

  it("reports a qualifying copy even when structure capture is inactive", async () => {
    const raw = "From: sender@source.invalid\r\nTo: recipient@tenant.invalid\r\n\r\nSynthetic body";
    const queued: InboundQueueMessage[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: new TextEncoder().encode(raw).byteLength,
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
          INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      });

      expect(queued).toEqual([expect.objectContaining({ classification: "dual-delivery" })]);
      expect(queued[0]).not.toHaveProperty("capture");
      const outcomes = logs.mock.calls
        .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
        .filter((entry) => entry.event === "inbound-capture-edge-outcome");
      expect(outcomes).toEqual([
        {
          event: "inbound-capture-edge-outcome",
          outcome: "capture-not-requested",
          classification: "dual-delivery",
        },
      ]);
    } finally {
      logs.mockRestore();
    }
  });

  it("captures a journal wrapper after collapsing consecutive non-approved outer names", async () => {
    const outerFlood = Array.from(
      { length: 110 },
      (_, index) => `X-Provider-${index}: bounded metadata`,
    );
    const raw = [
      "Content-Type: multipart/mixed; boundary=journal",
      "From: wrapper@relay.invalid",
      "X-Outer-Start: bounded",
      "Authentication-Results: receiver.invalid; spf=pass",
      ...outerFlood,
      "ARC-Seal: i=1; a=rsa-sha256; cv=none; d=relay.invalid; s=arc; b=synthetic",
      "X-Outer-Between: bounded",
      "ARC-Authentication-Results: i=1; receiver.invalid; dkim=pass header.d=source.invalid",
      "To: recipient@tenant.invalid",
      "",
      "--journal",
      "Content-Type: message/rfc822",
      "",
      "From: sender@source.invalid",
      "To: recipient@tenant.invalid",
      "Authentication-Results: receiver.invalid; dkim=pass",
      "ARC-Authentication-Results: i=1; receiver.invalid; dkim=pass header.d=source.invalid",
      "X-Embedded-Tail: bounded",
      "",
      "Synthetic body ignored",
    ].join("\r\n");
    const queued: InboundQueueMessage[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: new TextEncoder().encode(raw).byteLength,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"], true),
          INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
        receiptId: () => "receipt-collapsed-journal",
      });

      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        classification: "journal-wrapper",
        capture: {
          structure: {
            outerHeaderNames: [
              "other-header",
              "authentication-results",
              "other-header",
              "arc-seal",
              "other-header",
              "arc-authentication-results",
              "other-header",
            ],
            embeddedHeaderNames: [
              "other-header",
              "authentication-results",
              "arc-authentication-results",
              "other-header",
            ],
            wrapper: "multipart-message-rfc822",
            selectedHeaderBoundary: "embedded",
            approvedHeaderOrder: ["authentication-results", "arc-authentication-results"],
          },
        },
      });
      const captureLog = logs.mock.calls
        .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
        .find((entry) => entry.event === "inbound-capture-edge-outcome");
      expect(captureLog).toEqual({
        event: "inbound-capture-edge-outcome",
        outcome: "capture-present",
        classification: "journal-wrapper",
      });
    } finally {
      logs.mockRestore();
    }
  });

  it("keeps alternating header names over the limit omitted with a bounded outcome", async () => {
    const approvedNames = [
      "Authentication-Results",
      "Received-SPF",
      "ARC-Authentication-Results",
      "ARC-Seal",
      "List-Id",
    ];
    const alternatingNames = Array.from({ length: 50 }, (_, index) => [
      `${approvedNames[index % approvedNames.length]}: bounded`,
      `X-Shape-${index}: bounded`,
    ]).flat();
    const raw = [
      "From: sender@source.invalid",
      "To: recipient@tenant.invalid",
      ...alternatingNames,
      "",
      "Synthetic body ignored",
    ].join("\r\n");
    const queued: InboundQueueMessage[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: new TextEncoder().encode(raw).byteLength,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"], true),
          INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
        receiptId: () => "receipt-alternating-headers",
      });

      expect(queued).toHaveLength(1);
      expect(queued[0]).not.toHaveProperty("capture");
      const captureLog = logs.mock.calls
        .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
        .find((entry) => entry.event === "inbound-capture-edge-outcome");
      expect(captureLog).toEqual({
        event: "inbound-capture-edge-outcome",
        outcome: "header-name-cardinality-exceeded",
        classification: "dual-delivery",
      });
    } finally {
      logs.mockRestore();
    }
  });

  it("reports approved-header cardinality separately from the generic rejection", async () => {
    const overLimitApproved = [
      ...Array.from({ length: 11 }, () => "Authentication-Results: receiver.invalid; spf=pass"),
      ...Array.from(
        { length: 11 },
        () => "ARC-Authentication-Results: i=1; receiver.invalid; dkim=pass",
      ),
      ...Array.from({ length: 11 }, () => "ARC-Seal: i=1; a=rsa-sha256; cv=pass; d=relay.invalid"),
    ];
    const raw = [
      "From: sender@source.invalid",
      "To: recipient@tenant.invalid",
      ...overLimitApproved,
      "",
      "Synthetic body ignored",
    ].join("\r\n");
    const queued: InboundQueueMessage[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: new TextEncoder().encode(raw).byteLength,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"], true),
          INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
        receiptId: () => "receipt-approved-header-limit",
      });

      expect(queued).toHaveLength(1);
      expect(queued[0]).not.toHaveProperty("capture");
      const captureLog = logs.mock.calls
        .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
        .find((entry) => entry.event === "inbound-capture-edge-outcome");
      expect(captureLog).toEqual({
        event: "inbound-capture-edge-outcome",
        outcome: "approved-header-cardinality-exceeded",
        classification: "dual-delivery",
      });
    } finally {
      logs.mockRestore();
    }
  });

  it("records recovered extraction without changing the queued payload when metrics fail", async () => {
    const reserve = vi.fn(async () => {
      throw new Error("metric unavailable");
    });
    const source = [
      "Content-Type: multipart/mixed; boundary=recovery",
      "",
      "--recovery",
      "Content-Type: application/octet-stream",
      "",
      ...Array.from({ length: 70 }, () => "x".repeat(1024)),
      "--recovery",
      "Content-Type: message/rfc822",
      "",
      "From: sender@source.invalid",
      "To: user@tenant.invalid",
      "Authentication-Results: receiver.invalid; dkim=pass header.d=source.invalid",
      "",
      "",
    ].join("\r\n");
    const run = async (withMetric: boolean) => {
      const send = vi.fn();
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(source).raw,
          rawSize: 100_000,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
          INGEST_QUEUE: { send },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
          ...(withMetric
            ? { INBOUND_EXTRACTION_COUNTER: { getByName: () => ({ reserve }) } as never }
            : {}),
        },
        receivedAt,
        receiptId: () => "recovery-receipt",
      });
      expect(send).toHaveBeenCalledOnce();
      return send.mock.calls[0]?.[0];
    };
    const withoutMetric = await run(false);
    expect(await run(true)).toEqual(withoutMetric);
    expect(reserve).toHaveBeenCalledOnce();
  });
  it("rejects malformed correspondent domains before consuming keyed admission state", async () => {
    const reserve = vi.fn();
    const send = vi.fn();
    const reject = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: stream("From: sender@bad..invalid\r\nTo: user@tenant.invalid\r\n\r\n").raw,
        rawSize: 80,
        setReject: reject,
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: { reserve },
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });
    expect(reserve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(reject).toHaveBeenCalledWith("inbound analysis capacity unavailable");
  });
  it("redacts address local parts from authentication headers before queueing", async () => {
    const queued: unknown[] = [];
    await handleInboundCopyAtEdge({
      message: {
        from: "relay@forwarder.invalid",
        to: `inbound-${token}@reports.invalid`,
        raw: stream(
          [
            'From: "Sender" <sender@source.invalid>',
            "To: user@tenant.invalid",
            "Authentication-Results: receiver.invalid; spf=pass smtp.mailfrom=foo=bar@source.invalid; dmarc=pass header.from=o'neil@source.invalid; dkim=pass header.i=müller@source.invalid",
            "Received-SPF: pass (operator-comment@source.invalid, 用户@source.invalid); envelope-from=spf-secret@source.invalid; receiver=receiver.invalid",
            "ARC-Authentication-Results: i=1; receiver.invalid; dkim=pass header.i=arc-secret@source.invalid header.d=source.invalid",
            "ARC-Seal: i=1; a=rsa-sha256; cv=none; d=relay.invalid; s=arc; b=synthetic (sealed for müller@source.invalid)",
            "",
            "SECRET BODY",
          ].join("\r\n"),
        ).raw,
        rawSize: 512,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send: async (message) => void queued.push(message) },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
      receiptId: () => "receipt-authentication-redaction",
    });

    expect(queued).toHaveLength(1);
    const serialized = JSON.stringify(queued[0]);
    for (const forbidden of [
      "foo=bar@",
      "o'neil@",
      "müller@",
      "用户@",
      "operator-comment@",
      "spf-secret@",
      "arc-secret@",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const queuedMessage = queued[0] as InboundCopyMessage;
    expect(queuedMessage.receivingChannelId).toBe("b".repeat(32));
    expect(queuedMessage.headers.authenticationResults).toEqual([
      "receiver.invalid; spf=pass smtp.mailfrom=source.invalid; dmarc=pass header.from=source.invalid; dkim=pass header.i=source.invalid",
    ]);
    expect(queuedMessage.headers.receivedSpf).toEqual([
      "pass (source.invalid, source.invalid); envelope-from=source.invalid; receiver=receiver.invalid",
    ]);
    expect(queuedMessage.headers.arcAuthenticationResults).toEqual([
      "i=1; receiver.invalid; dkim=pass header.i=source.invalid header.d=source.invalid",
    ]);
    expect(queuedMessage.headers.arcSeals).toEqual([
      "i=1; a=rsa-sha256; cv=none; d=relay.invalid; s=arc; b=synthetic (sealed for source.invalid)",
    ]);
    expect(extractVerdicts(queuedMessage)).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "dmarc", result: "pass", provenance: "unverified-channel" },
      { method: "dkim", result: "pass", provenance: "unverified-channel" },
      { method: "spf", result: "pass", provenance: "unverified-channel" },
      { method: "dkim", result: "pass", provenance: "unverified-channel" },
    ]);

    const persisted: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
    await persistInboundCopyMessage(
      {
        prepare(sql: string) {
          return {
            bind(...params: unknown[]) {
              const statement = { sql, params };
              persisted.push(statement);
              return statement;
            },
          } as never;
        },
        batch: vi.fn(async () => undefined),
      },
      queuedMessage,
    );
    const persistedProjection = JSON.stringify(persisted);
    for (const forbidden of [
      "foo=bar@",
      "o'neil@",
      "operator-comment@",
      "spf-secret@",
      "arc-secret@",
    ]) {
      expect(persistedProjection).not.toContain(forbidden);
    }
  });

  it("derives both identities at ingest and queues only their HMACs", async () => {
    const queued: unknown[] = [];
    await handleInboundCopyAtEdge({
      message: {
        from: "relay@forwarder.invalid",
        to: `inbound-${token}@reports.invalid`,
        raw: stream(
          'From: "executive@tenant.invalid" <person@origin.invalid>\r\nTo: user@tenant.invalid\r\n\r\nSECRET',
        ).raw,
        rawSize: 160,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send: async (message) => void queued.push(message) },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
      receiptId: () => "receipt-dual-identity",
    });

    const envelopeSenderHmac = await inboundSenderHmac(
      "relay@forwarder.invalid",
      admissionConfig.TELEMETRY_SUBJECT_KEY_SECRET,
    );
    const headerFromHmac = await inboundSenderHmac(
      "person@origin.invalid",
      admissionConfig.TELEMETRY_SUBJECT_KEY_SECRET,
    );
    expect(queued).toEqual([
      expect.objectContaining({
        correspondent: {
          senderDomain: "origin.invalid",
          envelopeSenderHmac,
          headerFromHmac,
        },
        displayNameMismatch: "mismatch",
      }),
    ]);
    const serialized = JSON.stringify(queued);
    for (const forbidden of ["relay@", "person@", "executive@", "SECRET"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("keeps both HMACs absent when the envelope sender is not observed", async () => {
    const queued: unknown[] = [];
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: stream("From: person@origin.invalid\r\nTo: user@tenant.invalid\r\n\r\nSECRET").raw,
        rawSize: 128,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send: async (message) => void queued.push(message) },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
      receiptId: () => "receipt-missing-envelope",
    });

    expect(queued).toEqual([
      expect.objectContaining({
        correspondent: { senderDomain: "origin.invalid" },
        displayNameMismatch: "no-display-name",
      }),
    ]);
  });

  it.each([
    ["disabled", undefined, []],
    ["unknown", "true", []],
  ])("discards %s inbound-shaped mail before any content write", async (_case, enabled, rows) => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const rejected: string[] = [];
    const send = vi.fn();
    const handled = await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: (reason) => rejected.push(reason),
      },
      env: {
        DB: directoryDatabase(rows),
        INGEST_QUEUE: { send },
        REPORTING_DOMAIN: "reports.invalid",
        ...(enabled === undefined ? {} : { INBOUND_ANALYSIS_ENABLED: enabled }),
      },
      receivedAt,
    });
    expect(handled).toBe(true);
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(rejected).toHaveLength(1);
  });

  it("rejects a throttled copy after bounded header classification and before queueing", async () => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const send = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()]),
        INGEST_QUEUE: { send },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("rate-limited"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });
    expect(input.pulls).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels and rejects when the admission backend is unavailable", async () => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const rejected: string[] = [];
    const send = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: (reason) => rejected.push(reason),
      },
      env: {
        DB: directoryDatabase([activeAddress()]),
        INGEST_QUEUE: { send },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: {
          reserve: async () => {
            throw new Error("quota backend unavailable");
          },
        },
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });

    expect(input.pulls).toHaveBeenCalled();
    expect(rejected).toEqual(["inbound analysis capacity unavailable"]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    "quota-exhausted",
    "rate-limited",
    "cardinality-exhausted",
    "fairness-reserved",
  ] as const)(
    "rejects a policy-rejected %s copy after bounded classification and before queueing",
    async (decision) => {
      const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
      const send = vi.fn();
      const rejected: string[] = [];
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: input.raw,
          rawSize: 64,
          setReject: (reason) => rejected.push(reason),
        },
        env: {
          DB: directoryDatabase([activeAddress()]),
          INGEST_QUEUE: { send },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy(decision),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      });
      expect(input.pulls).toHaveBeenCalled();
      expect(rejected).toEqual(["inbound analysis capacity unavailable"]);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unknown", [], "unknown"],
    ["inactive", [{ ...activeAddress(), opt_in_state: "disabled" }], "inactive"],
    ["ambiguous", [activeAddress(), activeAddress()], "ambiguous"],
  ] as const)(
    "discards an %s channel token before reading headers or queueing",
    async (_case, addresses, status) => {
      const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
      const rejected: string[] = [];
      const send = vi.fn();
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: input.raw,
          rawSize: 64,
          setReject: (reason) => rejected.push(reason),
        },
        env: {
          DB: directoryDatabase(addresses),
          INGEST_QUEUE: { send },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      });
      expect(input.cancel).toHaveBeenCalledOnce();
      expect(input.pulls.mock.calls.length).toBeLessThanOrEqual(1);
      expect(rejected).toEqual([`inbound recipient is ${status}`]);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("propagates an unavailable channel lookup for delivery retry before reading headers", async () => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const rejected: string[] = [];
    const send = vi.fn();
    await expect(
      handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: input.raw,
          rawSize: 64,
          setReject: (reason) => rejected.push(reason),
        },
        env: {
          DB: unavailableDirectoryDatabase(),
          INGEST_QUEUE: { send },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      }),
    ).rejects.toThrow("database unavailable");
    expect(input.cancel).not.toHaveBeenCalled();
    expect(input.pulls.mock.calls.length).toBeLessThanOrEqual(1);
    expect(rejected).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["microsoft-365", "google-workspace"] as const)(
    "chooses the ARC dialect from each observed shape, not the %s channel label",
    async (providerPath) => {
      const queued: InboundQueueMessage[] = [];
      const environment = {
        DB: directoryDatabase([activeAddress(providerPath)], ["tenant.invalid"]),
        INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      };
      const direct = stream(
        "From: Sender <sender@source.invalid>\r\nTo: User <user@tenant.invalid>\r\nAuthentication-Results: receiver.invalid; spf=pass\r\n\r\nSECRET BODY",
      );
      const wrapped = stream(
        "Content-Type: multipart/mixed; boundary=journal\r\n\r\n--journal\r\nContent-Type: message/rfc822\r\n\r\nFrom: Sender <sender@source.invalid>\r\nTo: User <user@tenant.invalid>\r\nARC-Authentication-Results: i=1; receiver.invalid; dkim=pass header.d=source.invalid\r\n\r\nSECRET BODY",
      );

      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: direct.raw,
          rawSize: 180,
          setReject: vi.fn(),
        },
        env: environment,
        receivedAt,
        receiptId: () => "receipt-direct",
      });
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: wrapped.raw,
          rawSize: 256,
          setReject: vi.fn(),
        },
        env: environment,
        receivedAt,
        receiptId: () => "receipt-wrapped",
      });

      expect(queued).toHaveLength(2);
      expect(queued).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            classification: "dual-delivery",
            authenticationEvidencePolicy: "rfc8617-arc",
          }),
          expect.objectContaining({
            classification: "journal-wrapper",
            authenticationEvidencePolicy: "rfc8617-arc-microsoft-365",
          }),
        ]),
      );
      const serialized = JSON.stringify(queued);
      for (const forbidden of ["SECRET", "BODY", "user@", "r2Key", "raw"]) {
        expect(serialized).not.toContain(forbidden);
      }
    },
  );

  it.each([
    [
      "dual-delivery",
      "From: Sender <sender@source.invalid>\r\nTo: User <user@tenant.invalid>\r\nAuthentication-Results: receiver.invalid; spf=pass\r\n\r\nSECRET BODY",
      "outer",
    ],
    [
      "journal-wrapper",
      "Content-Type: multipart/mixed; boundary=journal\r\nX-Wrapper: private\r\n\r\n--journal\r\nContent-Type: message/rfc822\r\n\r\nFrom: Sender <sender@source.invalid>\r\nTo: User <user@tenant.invalid>\r\nARC-Seal: i=1; secret=discarded\r\n\r\nSECRET BODY",
      "embedded",
    ],
  ] as const)(
    "attaches a shape-only capture to an active %s route",
    async (_case, raw, boundary) => {
      const queued: unknown[] = [];
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: 512,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"], true),
          INGEST_QUEUE: { send: async (message) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      });

      expect(queued).toHaveLength(1);
      const serialized = JSON.stringify(queued[0]);
      expect(serialized).toContain('"capture"');
      expect(serialized).toContain(`"selectedHeaderBoundary":"${boundary}"`);
      const capture = (queued[0] as { capture?: unknown }).capture;
      for (const forbidden of ["SECRET", "private", "secret=", "sender@", "user@"]) {
        expect(JSON.stringify(capture)).not.toContain(forbidden);
      }
    },
  );

  it("does not activate capture from retired configuration alone", async () => {
    const queued: unknown[] = [];
    const staleConfiguration = {
      INBOUND_CAPTURE_MODE:
        "tenant=tenant-a;issued=2026-08-24T12:00:00.000Z;expires=2026-08-24T12:30:00.000Z",
    };
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: stream("From: sender@source.invalid\r\nTo: user@tenant.invalid\r\n\r\n").raw,
        rawSize: 96,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send: async (message) => void queued.push(message) },
        ...admissionConfig,
        ...staleConfiguration,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });
    expect(queued).toHaveLength(1);
    expect(JSON.stringify(queued[0])).not.toContain('"capture"');
  });

  it.each([
    ["ordinary-mail", "From: sender@source.invalid\r\nTo: service@reports.invalid\r\n\r\n"],
    ["missing-sender", "To: user@tenant.invalid\r\n\r\n"],
  ])(
    "queues fixed non-assessable metadata only when a correspondent identity exists for %s",
    async (_case, raw) => {
      const send = vi.fn();
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: 96,
          setReject: vi.fn(),
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
          INGEST_QUEUE: { send },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
        receiptId: () => "receipt-unassessable",
      });
      if (_case === "missing-sender") {
        expect(send).not.toHaveBeenCalled();
        return;
      }
      expect(send).toHaveBeenCalledExactlyOnceWith({
        kind: "inbound-not-assessable",
        receivingChannelId: "b".repeat(32),
        tenantId: "tenant-a",
        receiptId: "receipt-unassessable",
        receivedAt,
        reason: "no-evaluable-evidence",
      });
    },
  );

  it("does not queue an outbound copy or capture", async () => {
    const send = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: stream("From: sender@tenant.invalid\r\nTo: recipient@outside.invalid\r\n\r\n").raw,
        rawSize: 96,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: { send },
        ...admissionConfig,
        INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("logs extractionDurationMs and discardedBytes on inbound-admission-outcome", async () => {
    const oversizedAttachment = `${"a".repeat(1024)}\r\n`.repeat(70);
    const raw = [
      "Content-Type: multipart/mixed; boundary=journal",
      "From: wrapper@relay.invalid",
      "",
      "--journal",
      "Content-Type: application/octet-stream",
      "",
      oversizedAttachment,
      "--journal",
      "Content-Type: message/rfc822",
      "",
      "From: Sender <sender@source.invalid>",
      "To: User <user@tenant.invalid>",
      "Authentication-Results: receiver.invalid; spf=pass smtp.mailfrom=source.invalid",
      "",
      "body",
      "--journal--",
      "",
    ].join("\r\n");
    const queued: InboundQueueMessage[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: stream(raw).raw,
          rawSize: new TextEncoder().encode(raw).byteLength,
        },
        env: {
          DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
          INGEST_QUEUE: { send: async (message: InboundQueueMessage) => void queued.push(message) },
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: decisionPolicy("admit"),
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
      });

      expect(queued).toHaveLength(1);
      const outcome = logs.mock.calls
        .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
        .find((entry) => entry.event === "inbound-admission-outcome");
      expect(outcome).toMatchObject({
        event: "inbound-admission-outcome",
        admitted: true,
      });
      expect(typeof outcome?.extractionDurationMs).toBe("number");
      expect(outcome?.extractionDurationMs as number).toBeGreaterThanOrEqual(0);
      expect(typeof outcome?.discardedBytes).toBe("number");
      expect(outcome?.discardedBytes as number).toBeGreaterThan(0);
    } finally {
      logs.mockRestore();
    }
  });
});

function decisionPolicy(
  decision:
    | "admit"
    | "quota-exhausted"
    | "rate-limited"
    | "cardinality-exhausted"
    | "fairness-reserved",
): InboundAdmissionPolicy {
  if (decision === "admit") {
    return { reserve: async () => ({ decision: "admit", dailyBudget: fakeDailyBudget }) };
  }
  return {
    reserve: async () => ({
      decision: "reject",
      reason: decision,
      bound:
        decision === "rate-limited"
          ? "rate"
          : decision === "quota-exhausted"
            ? "quota"
            : "cardinality",
      consumingCorrespondentKey: null,
      dailyBudget: fakeDailyBudget,
    }),
  };
}

function activeAddress(providerPath: "microsoft-365" | "google-workspace" = "microsoft-365") {
  return {
    tenant_id: "tenant-a",
    channel_id: "b".repeat(32),
    opt_in_state: "enabled",
    address_token: token,
    provider_path: providerPath,
  };
}

function directoryDatabase(
  addresses: readonly unknown[],
  domains: readonly string[] = [],
  activeCaptureWindow = false,
) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            all: async () => ({
              results: sql.includes("FROM inbound_channel")
                ? addresses
                : domains.map((domain) => ({ domain })),
            }),
            first: async () =>
              sql.includes("FROM inbound_capture_window") && activeCaptureWindow
                ? {
                    opened_at: "2026-08-24T11:59:00.000Z",
                    expires_at: "2026-08-24T12:30:00.000Z",
                  }
                : null,
          };
        },
      };
    },
  } as unknown as D1Database;
}

function unavailableDirectoryDatabase() {
  return {
    prepare() {
      return {
        bind() {
          return { all: async () => Promise.reject(new Error("database unavailable")) };
        },
      };
    },
  } as unknown as D1Database;
}

function stream(value: string | readonly string[]) {
  const cancel = vi.fn();
  const pulls = vi.fn();
  const chunks = typeof value === "string" ? [value] : [...value];
  let index = 0;
  return {
    cancel,
    pulls,
    raw: new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls();
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel,
    }),
  };
}
