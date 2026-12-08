import { describe, expect, it, vi } from "vitest";

import { readInboundExtractionDiagnostic } from "../../../src/ingest/inbound/extraction-diagnostic";
import {
  extractInboundHeaders,
  MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS,
  takeInboundDiscardedBytes,
} from "../../../src/ingest/inbound/headers";

const encoder = new TextEncoder();
const prefix = encoder.encode(
  "Content-Type: multipart/mixed; boundary=attachment-shape\r\n\r\n" +
    "--attachment-shape\r\nContent-Type: application/octet-stream\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\n",
);
const embedded = encoder.encode(
  "--attachment-shape\r\nContent-Type: message/rfc822\r\n\r\n" +
    "Authentication-Results: synthetic.invalid; dkim=pass\r\n\r\n",
);

async function rejectionFrom(stream: ReadableStream<Uint8Array>): Promise<unknown> {
  return extractInboundHeaders(stream).then(
    () => {
      throw new Error("expected extraction to reject");
    },
    (error: unknown) => error,
  );
}

describe("bounded inbound attachment discard", () => {
  it("rejects an incomplete delimiter even before the discard threshold", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(encoder.encode("WA==\r\n--attachment-sh"));
        controller.enqueue(encoder.encode("ape-"));
        controller.close();
      },
    });

    const rejection = await rejectionFrom(stream);
    expect(rejection).toMatchObject({ message: "inbound-non-message-part-too-large" });
    expect(readInboundExtractionDiagnostic(rejection)).toMatchObject({
      reason: "inbound-non-message-part-too-large",
      discardSubReason: "unclosed-boundary",
      totalPartCount: null,
    });
  });

  it("rejects a stalled read below the discard threshold without waiting for cancellation", async () => {
    vi.useFakeTimers();
    let cancelCalls = 0;
    let close: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
        close = () => controller.close();
      },
      cancel() {
        cancelCalls += 1;
        return new Promise<never>(() => undefined);
      },
    });

    let outcome: unknown;
    const pending = extractInboundHeaders(stream).then(
      () => undefined,
      (error: unknown) => {
        outcome = error;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS + 1);
      expect(readInboundExtractionDiagnostic(outcome)).toMatchObject({
        discardSubReason: "read-timeout",
      });
      expect(cancelCalls).toBe(1);
      expect(stream.locked).toBe(false);
    } finally {
      if (stream.locked) close?.();
      await pending;
      vi.useRealTimers();
    }
  });

  it("rejects an expired discard even if the next read delivers valid embedded headers", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const chunks = [prefix, encoder.encode(`${"WA".repeat(38)}\r\n`.repeat(1_000)), embedded];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks[index++];
          if (chunk === embedded) now = MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS;
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );

    try {
      const rejection = await rejectionFrom(stream);
      expect(rejection).toMatchObject({ message: "inbound-non-message-part-too-large" });
      expect(readInboundExtractionDiagnostic(rejection)).toMatchObject({
        discardSubReason: "deadline-exceeded",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("extracts after 8 MiB of base64-shaped lines without per-byte clock checks or a body pull", async () => {
    const totalBytes = 8 * 1024 * 1024;
    const line = `${"WA".repeat(38)}\r\n`;
    const attachmentChunk = encoder.encode(line.repeat(128));
    const tailBytes = totalBytes % attachmentChunk.length;
    const tailLines = Math.floor(tailBytes / line.length);
    const tailWidth = tailBytes % line.length;
    const tail = encoder.encode(`${line.repeat(tailLines)}${"A".repeat(tailWidth - 2)}\r\n`);
    let remaining = totalBytes;
    let prefixPending = true;
    let embeddedPending = true;
    let cancelCalls = 0;
    let bodyPulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (prefixPending) {
            prefixPending = false;
            controller.enqueue(prefix);
          } else if (remaining > 0) {
            const chunk = remaining >= attachmentChunk.length ? attachmentChunk : tail;
            remaining -= chunk.length;
            controller.enqueue(chunk);
          } else if (embeddedPending) {
            embeddedPending = false;
            controller.enqueue(embedded);
          } else {
            bodyPulls += 1;
            controller.close();
          }
        },
        cancel() {
          cancelCalls += 1;
        },
      },
      { highWaterMark: 0 },
    );

    // A frozen clock with a scalar counter proves bounded clock work, not Node timing.
    let clockChecks = 0;
    const clock = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => {
        clockChecks += 1;
        return 0;
      },
    });
    try {
      const result = await extractInboundHeaders(stream);
      expect(result.embedded?.authenticationResults).toEqual(["synthetic.invalid; dkim=pass"]);
      expect(takeInboundDiscardedBytes(result)).toBe(totalBytes - 64 * 1024);
      expect(cancelCalls).toBe(1);
      expect(bodyPulls).toBe(0);
      // The ceiling permits even one clock check per complete line, not one per byte.
      expect(clockChecks).toBeLessThan(totalBytes / 64);
    } finally {
      if (clock === undefined) Reflect.deleteProperty(performance, "now");
      else Object.defineProperty(performance, "now", clock);
    }
  }, 15_000);
});
