import { afterEach, describe, expect, it, vi } from "vitest";

import { INBOUND_COPY_ADMISSION_DEFAULTS } from "../../../src/ingest/inbound/admission";
import { handleInboundCopyAtEdge } from "../../../src/ingest/inbound/edge";
import type { InboundExtractionCounterReservation } from "../../../src/ingest/inbound/extraction-counter-state";

const TOKEN = "d".repeat(48);
const BUCKET_START = "2026-09-08T12:00:00.000Z";
const RECEIVED_AT = "2026-09-08T12:00:00.000Z";
const BASE_CONFIG = {
  TELEMETRY_SUBJECT_KEY_SECRET: "fictional-inbound-sender-evidence-key",
  INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute,
  ),
  INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantCardinalityMessagesPerDay,
  ),
  INBOUND_ANALYSIS_ENABLED: "true",
  REPORTING_DOMAIN: "reports.example.invalid",
};

const ADMIT_RESERVATION = {
  decision: "admit" as const,
  dailyBudget: {
    messages: { used: 0, limit: 10_000, remaining: 10_000 },
    bytes: { used: 0, limit: 10_000_000, remaining: 10_000_000 },
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("inbound discard counter timeout attribution and non-flooding logs", () => {
  it("attributes a reservation timeout to the reservation step and skips a late D1 upsert", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:00:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    let resolveReservation: ((value: InboundExtractionCounterReservation) => void) | undefined;
    const reserve = vi.fn(
      () =>
        new Promise<InboundExtractionCounterReservation>((resolve) => {
          resolveReservation = resolve;
        }),
    );
    const discardRun = vi.fn(async () => ({ meta: { changes: 1 } }));
    const d1 = edgeDatabase({ discardRun });

    const pending = handleInboundCopyAtEdge({
      message: {
        to: `inbound-${TOKEN}@reports.example.invalid`,
        from: "sender@external.example.invalid",
        raw: ordinaryMailWithAttachmentStream(),
        rawSize: 4096,
        setReject: vi.fn(),
      },
      env: {
        ...BASE_CONFIG,
        DB: d1,
        INGEST_QUEUE: { send: vi.fn(async () => undefined) },
        INBOUND_ADMISSION_POLICY: {
          reserve: vi.fn(async () => ADMIT_RESERVATION),
        },
        INBOUND_EXTRACTION_COUNTER: {
          getByName: vi.fn(() => ({ reserve })),
        } as never,
      },
      receivedAt: RECEIVED_AT,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe(true);

    // A late reservation resolution must not pile a stale write onto D1.
    resolveReservation?.({ reserved: true, bucketStart: BUCKET_START });
    await vi.advanceTimersByTimeAsync(0);

    expect(discardRun).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(parseEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: "inbound-discard-counter-failure",
        outcome: "timed-out",
        step: "reservation",
      }),
    );
  });

  it("attributes a D1 upsert timeout to the d1-upsert step after reservation succeeds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:05:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const reserve = vi.fn(async () => ({ reserved: true, bucketStart: BUCKET_START }));
    const discardRun = vi.fn(() => new Promise<never>(() => undefined));
    const d1 = edgeDatabase({ discardRun });

    const pending = handleInboundCopyAtEdge({
      message: {
        to: `inbound-${TOKEN}@reports.example.invalid`,
        from: "sender@external.example.invalid",
        raw: ordinaryMailWithAttachmentStream(),
        rawSize: 4096,
        setReject: vi.fn(),
      },
      env: {
        ...BASE_CONFIG,
        DB: d1,
        INGEST_QUEUE: { send: vi.fn(async () => undefined) },
        INBOUND_ADMISSION_POLICY: {
          reserve: vi.fn(async () => ADMIT_RESERVATION),
        },
        INBOUND_EXTRACTION_COUNTER: {
          getByName: vi.fn(() => ({ reserve })),
        } as never,
      },
      receivedAt: RECEIVED_AT,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe(true);

    expect(reserve).toHaveBeenCalledOnce();
    expect(discardRun).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(parseEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: "inbound-discard-counter-failure",
        outcome: "timed-out",
        step: "d1-upsert",
      }),
    );
  });

  it("logs discard-counter D1 failures at warning level with rate limiting instead of flooding errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:10:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const reserve = vi.fn(async () => ({ reserved: true, bucketStart: BUCKET_START }));
    const discardRun = vi.fn(async () => {
      throw new Error("D1_ERROR: DB is overloaded");
    });
    const d1 = edgeDatabase({ discardRun });

    for (let index = 0; index < 10; index += 1) {
      await expect(
        handleInboundCopyAtEdge({
          message: {
            to: `inbound-${TOKEN}@reports.example.invalid`,
            from: "sender@external.example.invalid",
            raw: ordinaryMailWithAttachmentStream(),
            rawSize: 4096,
            setReject: vi.fn(),
          },
          env: {
            ...BASE_CONFIG,
            DB: d1,
            INGEST_QUEUE: { send: vi.fn(async () => undefined) },
            INBOUND_ADMISSION_POLICY: {
              reserve: vi.fn(async () => ADMIT_RESERVATION),
            },
            INBOUND_EXTRACTION_COUNTER: {
              getByName: vi.fn(() => ({ reserve })),
            } as never,
          },
          receivedAt: RECEIVED_AT,
        }),
      ).resolves.toBe(true);
    }

    expect(error).not.toHaveBeenCalled();
    const firstWindowWarnings = parseEvents(warn).filter(
      (event) => event.event === "inbound-discard-counter-failure",
    );
    expect(firstWindowWarnings).toHaveLength(1);
    expect(firstWindowWarnings[0]).toMatchObject({
      event: "inbound-discard-counter-failure",
      outcome: "failed",
      step: "d1-upsert",
    });

    // After the cooldown window elapses, the next failure logs again with suppressed count.
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(
      handleInboundCopyAtEdge({
        message: {
          to: `inbound-${TOKEN}@reports.example.invalid`,
          from: "sender@external.example.invalid",
          raw: ordinaryMailWithAttachmentStream(),
          rawSize: 4096,
          setReject: vi.fn(),
        },
        env: {
          ...BASE_CONFIG,
          DB: d1,
          INGEST_QUEUE: { send: vi.fn(async () => undefined) },
          INBOUND_ADMISSION_POLICY: {
            reserve: vi.fn(async () => ADMIT_RESERVATION),
          },
          INBOUND_EXTRACTION_COUNTER: {
            getByName: vi.fn(() => ({ reserve })),
          } as never,
        },
        receivedAt: RECEIVED_AT,
      }),
    ).resolves.toBe(true);

    expect(error).not.toHaveBeenCalled();
    const allWarnings = parseEvents(warn).filter(
      (event) => event.event === "inbound-discard-counter-failure",
    );
    expect(allWarnings).toHaveLength(2);
    expect(allWarnings[1]).toMatchObject({
      event: "inbound-discard-counter-failure",
      outcome: "failed",
      step: "d1-upsert",
      suppressed: 9,
    });
  });
});

function parseEvents(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  return spy.mock.calls.flatMap(([line]: readonly unknown[]) => {
    try {
      return [JSON.parse(String(line)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

function ordinaryMailWithAttachmentStream(): ReadableStream<Uint8Array> {
  const body = `${[
    "From: Sender <sender@external.example.invalid>",
    "To: Recipient <recipient@tenant.example.invalid>",
    "Subject: Synthetic discard volume",
    "Content-Type: multipart/mixed; boundary=discard-boundary",
    "",
    "--discard-boundary",
    "Content-Type: application/octet-stream",
    "",
    ...Array.from({ length: 100 }, () => "x".repeat(800)),
    "--discard-boundary--",
  ].join("\r\n")}\r\n`;
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(new TextEncoder().encode(body));
    },
  });
}

function edgeDatabase(input: { readonly discardRun: ReturnType<typeof vi.fn> }): D1Database {
  const defaultRun = vi.fn(async () => ({ meta: { changes: 1 } }));
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn(() => ({
      all: vi.fn(async () => ({
        results: sql.includes("FROM inbound_channel")
          ? [
              {
                tenant_id: "tenant-fixture-discard",
                channel_id: "c".repeat(32),
                opt_in_state: "enabled",
                provider_path: "microsoft-365",
              },
            ]
          : [{ domain: "tenant.example.invalid" }],
      })),
      first: vi.fn(async () => null),
      run: sql.includes("inbound_extraction_discard_bucket") ? input.discardRun : defaultRun,
    })),
  }));
  return { prepare } as unknown as D1Database;
}
