import { describe, expect, it } from "vitest";

import {
  extractInboundHeaders,
  MAX_CUMULATIVE_DISCARDED_BYTES,
  MAX_LINE_BYTES,
  MAX_NON_MESSAGE_PART_BYTES,
  takeInboundDiscardedBytes,
} from "../../../src/ingest/inbound/headers";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const scalar = Uint8Array.of(0xf0, 0x9f, 0x99, 0x82);

const malformedCases = [
  {
    name: "invalid UTF-8 replacement bytes",
    line: filled(12_000, 0xff),
    legacyBytes: 36_000,
    cuts: [1, 4_000, 8_000, 12_001],
  },
  {
    name: "invalid continuation bytes fragmented after each lead",
    line: invalidContinuationLine(),
    legacyBytes: 24_000,
    cuts: [1, 2, 4_002, 8_002, 12_001],
  },
  {
    name: "incomplete UTF-8 sequences with a fragmented CRLF",
    line: incompleteTailLine(),
    legacyBytes: 16_387,
    cuts: [16_000, 16_001, 16_129, 16_130],
  },
] as const;

const invalidSecondByteCases = [
  { name: "E0 below-minimum second byte", lead: 0xe0, second: 0x80 },
  { name: "ED above-maximum second byte", lead: 0xed, second: 0xa0 },
  { name: "F0 below-minimum second byte", lead: 0xf0, second: 0x80 },
  { name: "F4 above-maximum second byte", lead: 0xf4, second: 0x90 },
] as const;

const validScalars = [
  { name: "two-byte scalar", bytes: Uint8Array.of(0xc2, 0xa2) },
  { name: "three-byte scalar", bytes: Uint8Array.of(0xe2, 0x82, 0xac) },
  { name: "four-byte scalar", bytes: scalar },
] as const;

describe("wave 53 legacy UTF-8 line budget", () => {
  it.each(malformedCases)("rejects $name at the decoded-byte ceiling", async (testCase) => {
    expect(legacyDecodedByteLength(testCase.line)).toBe(testCase.legacyBytes);
    expect(testCase.legacyBytes).toBeGreaterThan(MAX_LINE_BYTES);

    await expect(
      extractInboundHeaders(
        finiteStream(multipartChunks(lineChunks(testCase.line, testCase.cuts))).stream,
      ),
    ).rejects.toMatchObject({ message: "inbound-header-line-too-large" });
  });

  it("allows a valid multibyte line exactly at the legacy budget across fragmented CRLF", async () => {
    const line = validScalarLine();
    expect(legacyDecodedByteLength(line)).toBe(MAX_LINE_BYTES);

    const actual = await extractInboundHeaders(
      finiteStream(
        multipartChunks(
          lineChunks(line, [1, 2, 3, 4, 4_001, 8_001, 12_001, 16_001, 16_384, 16_385]),
        ),
      ).stream,
    );
    const expected = await extractInboundHeaders(
      finiteStream(multipartChunks(lineChunks(encoder.encode("small-shape"), [12, 14]))).stream,
    );

    expect(actual).toEqual(expected);
  });

  it.each(invalidSecondByteCases)("rejects $name", async ({ lead, second }) => {
    const line = invalidSecondByteLine(lead, second);
    expect(line.byteLength).toBe(8_000);
    expect(legacyDecodedByteLength(line)).toBeGreaterThan(MAX_LINE_BYTES);

    await expect(
      extractInboundHeaders(
        finiteStream(multipartChunks(lineChunks(line, [1, 2, 3, 4_001, 8_001]))).stream,
      ),
    ).rejects.toMatchObject({ message: "inbound-header-line-too-large" });
  });

  it.each(validScalars)(
    "admits a fragmented $name at the exact canonical line budget",
    async ({ bytes }) => {
      const line = exactScalarLine(bytes);
      expect(legacyDecodedByteLength(line)).toBe(MAX_LINE_BYTES);

      await expect(
        extractInboundHeaders(
          finiteStream(multipartChunks(lineChunks(line, scalarCuts(bytes, line)))).stream,
        ),
      ).resolves.toEqual(
        await extractInboundHeaders(
          finiteStream(multipartChunks(lineChunks(encoder.encode("small-shape"), [2, 5]))).stream,
        ),
      );
    },
  );

  it("counts a body BOM as canonical content at the line boundary", async () => {
    const exact = Uint8Array.of(
      ...Uint8Array.of(0xef, 0xbb, 0xbf),
      ...new Uint8Array(MAX_LINE_BYTES - 3).fill(0x61),
    );
    expect(legacyDecodedByteLength(exact)).toBe(MAX_LINE_BYTES);
    await expect(
      extractInboundHeaders(
        finiteStream(multipartChunks(lineChunks(exact, [1, 2, 3, 4_001]))).stream,
      ),
    ).resolves.toEqual(
      await extractInboundHeaders(
        finiteStream(multipartChunks(lineChunks(encoder.encode("small-shape"), [2, 5]))).stream,
      ),
    );

    const over = Uint8Array.of(
      ...Uint8Array.of(0xef, 0xbb, 0xbf),
      ...new Uint8Array(MAX_LINE_BYTES - 2).fill(0x61),
    );
    expect(legacyDecodedByteLength(over)).toBe(MAX_LINE_BYTES + 1);
    await expect(
      extractInboundHeaders(finiteStream(multipartChunks(lineChunks(over, [1, 2, 3]))).stream),
    ).rejects.toMatchObject({ message: "inbound-header-line-too-large" });
  });

  it("charges the legacy two-byte line ending for LF and EOF incomplete prefixes", async () => {
    const incomplete = incompleteAtCanonicalLineEdge();
    expect(legacyDecodedByteLength(incomplete)).toBe(MAX_LINE_BYTES);

    const exactLines = Array.from({ length: 4 }, () => incomplete);
    const expectedBudget = exactLines.reduce(
      (total, line) => total + legacyDecodedByteLength(line) + 2,
      0,
    );
    expect(expectedBudget).toBe(MAX_NON_MESSAGE_PART_BYTES + 8);

    const lfResult = await extractInboundHeaders(
      finiteStream(multipartPartsChunks([framedLines(exactLines, "lf")])).stream,
    );
    expect(takeInboundDiscardedBytes(lfResult)).toBe(8);

    const eofError = await rejectedValue(
      extractInboundHeaders(
        finiteStream(
          multipartPartsChunks(
            [
              [
                ...framedLines(exactLines.slice(0, -1), "crlf"),
                ...lineChunks(incomplete, scalarCuts(Uint8Array.of(0xe2), incomplete), "eof"),
              ],
            ],
            false,
          ),
        ).stream,
      ),
    );
    expect(eofError).toMatchObject({ message: "inbound-non-message-part-too-large" });
    if (!(eofError instanceof Error)) throw new Error("expected an Error");
    expect(takeInboundDiscardedBytes(eofError)).toBe(8);
  });

  it("reports exact canonical-equivalent bytes for malformed replacement discard", async () => {
    const lines = [5_000, 5_000, 5_000, 5_000, 1_843].map((length) => filled(length, 0xff));
    const wireBudget = lines.reduce((total, line) => total + line.byteLength + 2, 0);
    const expectedBudget = lines.reduce(
      (total, line) => total + legacyDecodedByteLength(line) + 2,
      0,
    );
    expect(wireBudget).toBe(21_853);
    expect(wireBudget).toBeLessThan(MAX_NON_MESSAGE_PART_BYTES);
    expect(expectedBudget).toBe(MAX_NON_MESSAGE_PART_BYTES + 3);

    const result = await extractInboundHeaders(
      finiteStream(multipartPartsChunks([framedLines(lines, "crlf")])).stream,
    );
    expect(result.embedded?.authenticationResults).toEqual(["synthetic.invalid; dkim=pass"]);
    expect(takeInboundDiscardedBytes(result)).toBe(3);
  });

  it("saturates the cumulative canonical discard metric at cap plus one", async () => {
    const line = filled(5_400, 0xff);
    const lines = Array.from({ length: 64 }, () => line);
    const parts = Array.from({ length: 9 }, () => framedLines(lines, "crlf"));
    const perPartBudget = lines.reduce(
      (total, value) => total + legacyDecodedByteLength(value) + 2,
      0,
    );
    const expectedDiscarded = (perPartBudget - MAX_NON_MESSAGE_PART_BYTES) * parts.length;
    expect(perPartBudget).toBe(1_036_928);
    expect(expectedDiscarded).toBeGreaterThan(MAX_CUMULATIVE_DISCARDED_BYTES);

    const error = await rejectedValue(
      extractInboundHeaders(finiteStream(multipartPartsChunks(parts, false)).stream),
    );
    expect(error).toMatchObject({ message: "inbound-discard-bytes-exceeded" });
    if (!(error instanceof Error)) throw new Error("expected an Error");
    expect(takeInboundDiscardedBytes(error)).toBe(MAX_CUMULATIVE_DISCARDED_BYTES + 1);
  });
});

function invalidContinuationLine(): Uint8Array {
  const line = new Uint8Array(12_000);
  for (let index = 0; index < line.length; index += 2) {
    line[index] = 0xc2;
    line[index + 1] = 0x20;
  }
  return line;
}

function incompleteTailLine(): Uint8Array {
  const line = new Uint8Array(16_129);
  for (let index = 0; index < 4_000; index += 1) line.set(scalar, index * scalar.length);
  line.fill(0xe2, 16_000);
  return line;
}

function validScalarLine(): Uint8Array {
  const line = new Uint8Array(MAX_LINE_BYTES);
  for (let index = 0; index < line.length / scalar.length; index += 1) {
    line.set(scalar, index * scalar.length);
  }
  return line;
}

function invalidSecondByteLine(lead: number, second: number): Uint8Array {
  const line = new Uint8Array(8_000);
  for (let index = 0; index < line.length; index += 2) {
    line[index] = lead;
    line[index + 1] = second;
  }
  return line;
}

function exactScalarLine(bytes: Uint8Array): Uint8Array {
  const line = new Uint8Array(MAX_LINE_BYTES);
  let offset = 0;
  while (offset + bytes.length <= line.length) {
    line.set(bytes, offset);
    offset += bytes.length;
  }
  line.fill(0x61, offset);
  return line;
}

function scalarCuts(bytes: Uint8Array, line: Uint8Array): readonly number[] {
  return [
    ...Array.from({ length: Math.min(bytes.length, 3) }, (_, index) => index + 1),
    bytes.length + 1,
    4_001,
    8_001,
    12_001,
    line.length,
  ];
}

function incompleteAtCanonicalLineEdge(): Uint8Array {
  const line = new Uint8Array(5_462);
  line.fill(0xff, 0, 5_460);
  line[5_460] = 0x61;
  line[5_461] = 0xe2;
  return line;
}

function filled(length: number, value: number): Uint8Array {
  return new Uint8Array(length).fill(value);
}

function legacyDecodedByteLength(line: Uint8Array): number {
  return encoder.encode(decoder.decode(line)).byteLength;
}

function lineChunks(
  line: Uint8Array,
  cuts: readonly number[],
  ending: "crlf" | "lf" | "eof" = "crlf",
): readonly Uint8Array[] {
  const suffix =
    ending === "crlf"
      ? Uint8Array.of(0x0d, 0x0a)
      : ending === "lf"
        ? Uint8Array.of(0x0a)
        : new Uint8Array();
  const framed = new Uint8Array(line.length + suffix.length);
  framed.set(line);
  framed.set(suffix, line.length);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const cut of cuts) {
    const end = Math.min(cut, framed.length);
    if (end <= start) continue;
    chunks.push(framed.slice(start, end));
    start = end;
  }
  if (start < framed.length) chunks.push(framed.slice(start));
  return chunks;
}

function framedLines(
  lines: readonly Uint8Array[],
  ending: "crlf" | "lf" | "eof",
): readonly Uint8Array[] {
  return lines.flatMap((line) => lineChunks(line, [], ending));
}

function multipartChunks(body: readonly Uint8Array[]): readonly Uint8Array[] {
  return multipartPartsChunks([body]);
}

function multipartPartsChunks(
  parts: readonly (readonly Uint8Array[])[],
  appendMessage = true,
): readonly Uint8Array[] {
  const chunks: Uint8Array[] = [
    encoder.encode(
      ["Content-Type: multipart/mixed; boundary=utf8-budget-shape", ""].join("\r\n") + "\r\n",
    ),
  ];
  for (const part of parts) {
    chunks.push(
      encoder.encode(
        ["--utf8-budget-shape", "Content-Type: application/octet-stream", ""].join("\r\n") + "\r\n",
      ),
      ...part,
    );
  }
  if (appendMessage) {
    chunks.push(
      encoder.encode(
        [
          "--utf8-budget-shape",
          "Content-Type: message/rfc822",
          "",
          "Authentication-Results: synthetic.invalid; dkim=pass",
          "",
        ].join("\r\n") + "\r\n",
      ),
    );
  }
  return chunks;
}

async function rejectedValue(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

function finiteStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
} {
  let index = 0;
  return {
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
    }),
  };
}
