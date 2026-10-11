import { describe, expect, it, vi } from "vitest";

const extractionCapture = vi.hoisted(() => ({ original: undefined as unknown }));

vi.mock("../../../src/ingest/inbound/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/ingest/inbound/headers")>();
  return {
    ...actual,
    extractInboundHeaders: vi.fn(
      async (...args: Parameters<typeof actual.extractInboundHeaders>) => {
        try {
          return await actual.extractInboundHeaders(...args);
        } catch (error) {
          extractionCapture.original = error;
          throw error;
        }
      },
    ),
  };
});

import { INBOUND_COPY_ADMISSION_DEFAULTS } from "../../../src/ingest/inbound/admission";
import { handleInboundCopyAtEdge } from "../../../src/ingest/inbound/edge";

const token = "b".repeat(48);
const receivedAt = "2026-09-08T12:00:00.000Z";
const reason = "inbound-non-message-part-too-large";
const bucketStart = "2026-09-08T12:00:00.000Z";
const admissionConfig = {
  TELEMETRY_SUBJECT_KEY_SECRET: "fictional-inbound-sender-evidence-key",
  INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantRateMessagesPerMinute,
  ),
  INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: String(
    INBOUND_COPY_ADMISSION_DEFAULTS.tenantCardinalityMessagesPerDay,
  ),
};

describe("inbound extraction edge fail-open boundary", () => {
  it.each(["reservation", "d1"] as const)(
    "rethrows the exact extractor error and does not admit or queue when %s recording fails",
    async (failureMode) => {
      extractionCapture.original = undefined;
      const send = vi.fn();
      const admissionReserve = vi.fn();
      const streamState = rejectingStream();
      const d1 = edgeDatabase(
        failureMode === "d1"
          ? { run: vi.fn(async () => Promise.reject(new Error("D1 down"))) }
          : {},
      );
      const reservationError = new Error("reservation down");
      const state = {
        reserve:
          failureMode === "reservation"
            ? vi.fn(async () => Promise.reject(reservationError))
            : vi.fn(async () => ({ reserved: true, bucketStart })),
      };
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

      try {
        const outcome = handleInboundCopyAtEdge({
          message: {
            to: `inbound-${token}@reports.invalid`,
            raw: streamState.raw,
            rawSize: 70_000,
            setReject: vi.fn(),
          },
          env: {
            DB: d1.database,
            INGEST_QUEUE: { send },
            INBOUND_EXTRACTION_COUNTER: {
              getByName: vi.fn(() => state),
            } as never,
            ...admissionConfig,
            INBOUND_ADMISSION_POLICY: { reserve: admissionReserve },
            INBOUND_ANALYSIS_ENABLED: "true",
            REPORTING_DOMAIN: "reports.invalid",
          },
          receivedAt,
        });

        const thrown = await outcome.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(thrown).toBe(extractionCapture.original);
        expect(extractionCapture.original).toBeInstanceOf(Error);
        expect((extractionCapture.original as Error).message).toBe(reason);
        // EOF completes the native stream before the missing-boundary rejection.
        expect(streamState.cancel).not.toHaveBeenCalled();
        expect(admissionReserve).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        if (failureMode === "reservation") {
          expect(d1.run).not.toHaveBeenCalled();
        } else {
          expect(d1.run).toHaveBeenCalledTimes(2);
          expect(consoleError).toHaveBeenCalledWith(
            JSON.stringify({ event: "inbound-extraction-counter-failure", outcome: "failed" }),
          );
        }
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it("records both counters once after a 470ms reservation without false errors", async () => {
    extractionCapture.original = undefined;
    const d1 = edgeDatabase({});
    const reserve = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 470));
      return { reserved: true, bucketStart };
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        handleInboundCopyAtEdge({
          message: {
            to: `inbound-${token}@reports.invalid`,
            raw: rejectingStream().raw,
            rawSize: 70_000,
          },
          env: {
            DB: d1.database,
            INGEST_QUEUE: { send: vi.fn() },
            INBOUND_EXTRACTION_COUNTER: { getByName: () => ({ reserve }) } as never,
            ...admissionConfig,
            INBOUND_ANALYSIS_ENABLED: "true",
            REPORTING_DOMAIN: "reports.invalid",
          },
          receivedAt,
        }),
      ).rejects.toThrow(reason);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(d1.run).toHaveBeenCalledTimes(2);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("returns after the bounded timeout and handles a late reservation rejection", async () => {
    extractionCapture.original = undefined;
    const send = vi.fn();
    const admissionReserve = vi.fn();
    const streamState = rejectingStream();
    let rejectReservation: ((reason?: unknown) => void) | undefined;
    const pendingReservation = new Promise<never>((_resolve, reject) => {
      rejectReservation = reject;
    });
    const reserve = vi.fn(() => pendingReservation);
    const d1 = edgeDatabase({});
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on("unhandledRejection", onUnhandled);
    const startedAt = performance.now();
    const observations: Promise<unknown>[] = [];
    try {
      const outcome = handleInboundCopyAtEdge({
        message: {
          to: `inbound-${token}@reports.invalid`,
          raw: streamState.raw,
          rawSize: 70_000,
          setReject: vi.fn(),
        },
        env: {
          DB: d1.database,
          INGEST_QUEUE: { send },
          INBOUND_EXTRACTION_COUNTER: {
            getByName: vi.fn(() => ({ reserve })),
          } as never,
          ...admissionConfig,
          INBOUND_ADMISSION_POLICY: { reserve: admissionReserve },
          INBOUND_ANALYSIS_ENABLED: "true",
          REPORTING_DOMAIN: "reports.invalid",
        },
        receivedAt,
        context: { waitUntil: (promise) => observations.push(promise) },
      });

      const thrown = await outcome.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(thrown).toBe(extractionCapture.original);
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeLessThan(500);
      expect(admissionReserve).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      expect(observations).toHaveLength(1);
      rejectReservation?.(new Error("late reservation failure"));
      await Promise.all(observations);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });
});

function rejectingStream() {
  const cancel = vi.fn();
  let delivered = false;
  return {
    cancel,
    raw: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (delivered) {
          controller.close();
          return;
        }
        delivered = true;
        controller.enqueue(new TextEncoder().encode(rejectionMessage()));
      },
      cancel,
    }),
  };
}

function rejectionMessage(): string {
  return `${[
    "Content-Type: multipart/mixed; boundary=counter-boundary",
    "",
    "--counter-boundary",
    "Content-Type: application/octet-stream",
    "",
    ...Array.from({ length: 5 }, () => "x".repeat(16_000)),
  ].join("\r\n")}\r\n`;
}

function edgeDatabase(input: { readonly run?: ReturnType<typeof vi.fn> }) {
  const run = input.run ?? vi.fn(async () => undefined);
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn(() => ({
      all: vi.fn(async () => ({
        results: sql.includes("FROM inbound_channel")
          ? [
              {
                tenant_id: "tenant-shape",
                channel_id: "c".repeat(32),
                opt_in_state: "enabled",
                provider_path: "microsoft-365",
              },
            ]
          : [{ domain: "tenant.invalid" }],
      })),
      first: vi.fn(async () => null),
      run,
    })),
  }));
  return {
    database: { prepare } as unknown as D1Database,
    run,
  };
}
