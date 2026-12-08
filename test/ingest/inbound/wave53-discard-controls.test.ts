import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { readInboundExtractionDiagnostic } from "../../../src/ingest/inbound/extraction-diagnostic";
import {
  extractInboundHeaders,
  MAX_CUMULATIVE_DISCARDED_BYTES,
  MAX_DISCARD_READS,
  MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS,
  MAX_NON_MESSAGE_PART_BYTES,
} from "../../../src/ingest/inbound/headers";

const encoder = new TextEncoder();
const CUMULATIVE_DISCARD_REASON = "inbound-discard-bytes-exceeded";
const NON_MESSAGE_PART_REASON = "inbound-non-message-part-too-large";

type TrackedInput = Readonly<{
  stream: ReadableStream<Uint8Array>;
  pulls: () => number;
  cancelCalls: () => number;
}>;

describe("wave 53 bounded non-message discard", () => {
  it("treats a compression-bomb-shaped attachment as opaque and preserves headers", async () => {
    const compressedBomb = gzipSync(new Uint8Array(128 * 1024).fill(0x41));
    const bombText = base64Encode(compressedBomb);
    const body = oversizedLines(bombText);

    const expected = await extractInboundHeaders(
      finiteStream(ordinaryWrapperChunks(["synthetic-attachment"])).stream,
    );
    const actual = await extractInboundHeaders(finiteStream(ordinaryWrapperChunks(body)).stream);

    expect(actual).toEqual(expected);
  });

  it("treats deeply nested container-shaped attachment bytes as opaque", async () => {
    const nestedShape = Array.from(
      { length: 32 },
      (_, index) =>
        `Content-Type: multipart/mixed; boundary=inner-shape-${String(index).padStart(2, "0")}`,
    );
    const body = oversizedLines(nestedShape.join("\r\n"));

    const expected = await extractInboundHeaders(
      finiteStream(ordinaryWrapperChunks(["synthetic-attachment"])).stream,
    );
    const actual = await extractInboundHeaders(finiteStream(ordinaryWrapperChunks(body)).stream);

    expect(actual).toEqual(expected);
  });

  it("keeps LF and CRLF boundaries equivalent across fragmented false suffix delimiters", async () => {
    const lines = [
      "Content-Type: multipart/mixed; boundary=fragment-shape",
      "",
      "--fragment-shape",
      "Content-Type: application/octet-stream",
      "",
      "--fragment-shape--not-a-boundary",
      "--fragment-shape",
      "Content-Type: message/rfc822",
      "",
      "Authentication-Results: synthetic.invalid; dkim=pass",
      "X-Shape: embedded",
      "",
    ];
    const crlf = await extractInboundHeaders(fragmentedStream(`${lines.join("\r\n")}\r\nbody`));
    const lf = await extractInboundHeaders(fragmentedStream(`${lines.join("\n")}\n\nbody`));

    expect(lf).toEqual(crlf);
    expect(crlf.embedded?.authenticationResults).toEqual(["synthetic.invalid; dkim=pass"]);
    expect(crlf.embedded?.senderDomain).toBeNull();
  });

  it("does not strip a BOM from a later retained header as if it were stream preamble", async () => {
    const input = finiteStream([
      "Authentication-Results: synthetic.invalid; spf=pass\r\n",
      "\uFEFF\tdkim=pass\r\n\r\n",
    ]);

    const result = await extractInboundHeaders(input.stream);

    expect(result.outer.authenticationResults).toEqual(["synthetic.invalid; spf=pass"]);
  });

  it("reads an oversized part to EOF before rejecting when its outer boundary is absent", async () => {
    const body = oversizedLines("synthetic-unterminated-part");
    const chunks = [
      multipartPrefix(),
      ...body.map((line) => `${line}\r\n`),
      "synthetic-tail-without-boundary\r\n",
    ];
    const input = finiteStream(chunks);

    const pending = extractInboundHeaders(input.stream);
    await expect(pending).rejects.toMatchObject({ message: NON_MESSAGE_PART_REASON });
    expect(
      readInboundExtractionDiagnostic(await pending.catch((error: unknown) => error)),
    ).toMatchObject({ discardSubReason: "unclosed-boundary" });
    expect(input.pulls()).toBe(chunks.length + 1);
  });

  it("stops a hostile unending part at the cumulative byte ceiling", async () => {
    await withFrozenClock(async () => {
      const line = `${"x".repeat(1_022)}\r\n`;
      let first = true;
      const input = hostileStream(() => {
        if (first) {
          first = false;
          return `${multipartPrefix()}${line}`;
        }
        return line;
      });

      const pending = extractInboundHeaders(input.stream);
      await expect(pending).rejects.toMatchObject({ message: CUMULATIVE_DISCARD_REASON });
      expect(
        readInboundExtractionDiagnostic(await pending.catch((error: unknown) => error)),
      ).toMatchObject({ discardSubReason: "byte-limit-exceeded" });
      expect(input.cancelCalls()).toBe(1);
      expect(input.pulls()).toBeLessThanOrEqual(
        Math.ceil(
          (MAX_NON_MESSAGE_PART_BYTES + MAX_CUMULATIVE_DISCARDED_BYTES) / (line.length - 2),
        ) + 2,
      );
    });
  });

  it("admits exactly at the cumulative byte ceiling and rejects one wire byte over", async () => {
    await withFrozenClock(async () => {
      const atCeiling = finiteStream(
        ordinaryWrapperChunks(
          wireSizedLines(MAX_NON_MESSAGE_PART_BYTES + MAX_CUMULATIVE_DISCARDED_BYTES),
        ),
      );
      await expect(extractInboundHeaders(atCeiling.stream)).resolves.toEqual(
        await extractInboundHeaders(
          finiteStream(ordinaryWrapperChunks(["synthetic-attachment"])).stream,
        ),
      );

      const overCeiling = finiteStream(
        ordinaryWrapperChunks(
          wireSizedLines(MAX_NON_MESSAGE_PART_BYTES + MAX_CUMULATIVE_DISCARDED_BYTES + 1),
        ),
      );
      await expect(extractInboundHeaders(overCeiling.stream)).rejects.toMatchObject({
        message: CUMULATIVE_DISCARD_REASON,
      });
    });
  }, 15_000);

  it("stops a hostile short-line part at the cumulative line ceiling", async () => {
    await withFrozenClock(async () => {
      const line = "x\r\n";
      const linesPerChunk = 256;
      const chunk = line.repeat(linesPerChunk);
      const chunkCount =
        Math.ceil(
          (MAX_NON_MESSAGE_PART_BYTES + MAX_CUMULATIVE_DISCARDED_BYTES + 1) / chunk.length,
        ) + 2;
      const input = finiteStream([multipartPrefix() + chunk, ...Array(chunkCount).fill(chunk)]);

      const pending = extractInboundHeaders(input.stream);
      await expect(pending).rejects.toMatchObject({ message: NON_MESSAGE_PART_REASON });
      expect(
        readInboundExtractionDiagnostic(await pending.catch((error: unknown) => error)),
      ).toMatchObject({ discardSubReason: "line-limit-exceeded" });
      expect(input.cancelCalls()).toBe(1);
      expect(input.pulls()).toBeLessThan(MAX_DISCARD_READS);
      expect(input.pulls()).toBeGreaterThan(Math.ceil(MAX_NON_MESSAGE_PART_BYTES / chunk.length));
    });
  });

  it("rejects a stalled read by deadline without awaiting a hostile cancel", async () => {
    let first = true;
    let enteredDiscard = false;
    const input = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(
            encoder.encode(`${multipartPrefix()}${oversizedLines("stall").join("\r\n")}\r\n`),
          );
          enteredDiscard = true;
          return;
        }
        return new Promise<never>(() => undefined);
      },
      cancel() {
        return new Promise<never>(() => undefined);
      },
    });

    const pending = extractInboundHeaders(input);
    for (let index = 0; index < 8 && !enteredDiscard; index += 1) await Promise.resolve();
    expect(enteredDiscard).toBe(true);

    const outcome = await Promise.race([
      pending.then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      new Promise<{ readonly kind: "watchdog" }>((resolve) => {
        setTimeout(() => resolve({ kind: "watchdog" }), MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS + 100);
      }),
    ]);

    expect(outcome).toMatchObject({
      kind: "rejected",
      error: { message: NON_MESSAGE_PART_REASON },
    });
    expect(
      readInboundExtractionDiagnostic(outcome.kind === "rejected" ? outcome.error : null),
    ).toMatchObject({ discardSubReason: "deadline-exceeded" });
  });

  it("bounds empty-ready discard reads when the monotonic clock does not advance", async () => {
    const restoreClock = freezeClock();
    const prefix = encoder.encode(
      `${multipartPrefix()}${oversizedLines("empty-ready").join("\r\n")}\r\n`,
    );
    let pulls = 0;
    let sentinelReached = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(prefix);
          return;
        }
        if (pulls > MAX_DISCARD_READS + 8) {
          sentinelReached = true;
          controller.error(new Error("discard-read-cap-sentinel"));
          return;
        }
        controller.enqueue(new Uint8Array());
      },
    });

    try {
      const pending = extractInboundHeaders(stream);
      await expect(pending).rejects.toMatchObject({ message: NON_MESSAGE_PART_REASON });
      expect(
        readInboundExtractionDiagnostic(await pending.catch((error: unknown) => error)),
      ).toMatchObject({ discardSubReason: "read-limit-exceeded" });
      expect(sentinelReached).toBe(false);
      expect(pulls).toBeLessThanOrEqual(MAX_DISCARD_READS + 2);
    } finally {
      restoreClock();
    }
  });

  it("keeps an admitted result when cancel rejects", async () => {
    let cancelCalls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              "Content-Type: multipart/mixed; boundary=late-cancel-shape",
              "",
              "--late-cancel-shape",
              "Content-Type: message/rfc822",
              "",
              "Authentication-Results: synthetic.invalid; dkim=pass",
              "",
            ].join("\r\n") + "\r\n",
          ),
        );
      },
      cancel() {
        cancelCalls += 1;
        return Promise.reject(new Error("late cancellation failure"));
      },
    });

    await expect(extractInboundHeaders(stream)).resolves.toMatchObject({
      embedded: { authenticationResults: ["synthetic.invalid; dkim=pass"] },
    });
    expect(cancelCalls).toBe(1);
  });
});

function multipartPrefix(): string {
  return `${[
    "Content-Type: multipart/mixed; boundary=outer-shape",
    "",
    "--outer-shape",
    "Content-Type: text/plain",
    "",
  ].join("\r\n")}\r\n`;
}

function ordinaryWrapperChunks(body: readonly string[]): readonly string[] {
  return [
    multipartPrefix(),
    ...body.map((line) => `${line}\r\n`),
    [
      "--outer-shape",
      "Content-Type: message/rfc822",
      "",
      "Authentication-Results: synthetic.invalid; dkim=pass",
      "X-Shape: embedded",
      "",
    ].join("\r\n") + "\r\n",
  ];
}

function oversizedLines(seed: string): readonly string[] {
  const line = seed.length > 1_024 ? seed.slice(0, 1_024) : seed.padEnd(1_024, "x");
  const count = Math.ceil((MAX_NON_MESSAGE_PART_BYTES + 1) / (line.length + 2));
  return Array.from({ length: count }, () => line);
}

function wireSizedLines(totalBytes: number): readonly string[] {
  const lineBytes = 8 * 1024;
  const fullLines = Math.floor(totalBytes / lineBytes);
  const remainder = totalBytes % lineBytes;
  const lines = Array.from({ length: fullLines }, () => "x".repeat(lineBytes - 2));
  if (remainder === 1) {
    const last = lines.pop();
    if (last === undefined) throw new Error("wire-sized fixture has no line to extend");
    lines.push(`${last}x`);
    return lines;
  }
  if (remainder > 0) {
    if (remainder < 2) throw new Error("wire-sized fixture remainder cannot form a line");
    lines.push("x".repeat(remainder - 2));
  }
  return lines;
}

function finiteStream(chunks: readonly string[]): TrackedInput {
  let index = 0;
  let pullCount = 0;
  let cancelCount = 0;
  return {
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(encoder.encode(chunk));
      },
      cancel() {
        cancelCount += 1;
      },
    }),
    pulls: () => pullCount,
    cancelCalls: () => cancelCount,
  };
}

function hostileStream(nextChunk: () => string): TrackedInput {
  let pullCount = 0;
  let cancelCount = 0;
  return {
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(encoder.encode(nextChunk()));
      },
      cancel() {
        cancelCount += 1;
      },
    }),
    pulls: () => pullCount,
    cancelCalls: () => cancelCount,
  };
}

function fragmentedStream(value: string): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= value.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(value[offset] ?? ""));
      offset += 1;
    },
  });
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function withFrozenClock<T>(run: () => Promise<T>): Promise<T> {
  const restoreClock = freezeClock();
  try {
    return await run();
  } finally {
    restoreClock();
  }
}

function freezeClock(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
  Object.defineProperty(performance, "now", { configurable: true, value: () => 0 });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(performance, "now");
    else Object.defineProperty(performance, "now", descriptor);
  };
}
