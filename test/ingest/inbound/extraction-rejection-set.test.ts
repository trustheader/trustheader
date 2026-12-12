import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ReceiptIngestBudgetError } from "../../../src/ingest/budget";
import { extractInboundHeaders } from "../../../src/ingest/inbound/headers";

const encoder = new TextEncoder();

type ErrorIdentity = Readonly<{
  constructorName: string;
  name: string;
  message: string;
}>;

type CorpusCase = Readonly<{
  id: string;
  chunks: readonly string[];
}>;

type ExpectedOutcome = Readonly<{
  rejected: boolean;
  error?: ErrorIdentity;
  pulls: number;
}>;

type StreamMetrics = {
  pulls: number;
  cancelCalls: number;
};

type RunResult = Readonly<{
  rejected: boolean;
  error?: unknown;
  identity?: ErrorIdentity;
  metrics: StreamMetrics;
}>;

const LEGACY_BASELINE: Readonly<{
  corpusCount: number;
  corpusSha256: string;
  outcomes: Readonly<Record<string, ExpectedOutcome>>;
}> = {
  corpusCount: 19,
  corpusSha256: "50ce00b7a2d08ab521ec14d25e00a19cbf6c3fc3142af5ab7f9a95f0a04d0896",
  outcomes: {
    "direct-copy-cancels-before-body": {
      rejected: false,
      pulls: 1,
    },
    "folded-header-and-embedded-message": {
      rejected: false,
      pulls: 1,
    },
    "ordinary-multipart-attachment-before-message": {
      rejected: false,
      pulls: 1,
    },
    "non-message-part-just-below-cap": {
      rejected: false,
      pulls: 1,
    },
    "non-message-part-at-cap": {
      rejected: false,
      pulls: 1,
    },
    "non-message-part-above-cap": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "Error",
        name: "Error",
        message: "inbound-non-message-part-too-large",
      },
    },
    "repeated-nested-multipart-shape": {
      rejected: false,
      pulls: 1,
    },
    "header-value-at-cap": {
      rejected: false,
      pulls: 1,
    },
    "header-value-above-cap": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "Error",
        name: "Error",
        message: "inbound-header-value-too-large",
      },
    },
    "header-cardinality-above-cap": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "Error",
        name: "Error",
        message: "inbound-header-cardinality-exceeded",
      },
    },
    "header-line-at-cap": {
      rejected: false,
      pulls: 1,
    },
    "header-line-above-cap": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "Error",
        name: "Error",
        message: "inbound-header-line-too-large",
      },
    },
    "header-bytes-just-below-cap": {
      rejected: false,
      pulls: 1,
    },
    "header-bytes-at-cap": {
      rejected: false,
      pulls: 1,
    },
    "header-bytes-above-cap": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "Error",
        name: "Error",
        message: "inbound-header-bytes-exceeded",
      },
    },
    "mime-parts-at-budget": {
      rejected: false,
      pulls: 1,
    },
    "mime-parts-over-budget": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "ReceiptIngestBudgetError",
        name: "ReceiptIngestBudgetError",
        message: "hostile input cardinality exceeds mimeParts maximum 128 (attempted 129)",
      },
    },
    "mime-headers-at-budget": {
      rejected: false,
      pulls: 1,
    },
    "mime-headers-over-budget": {
      rejected: true,
      pulls: 1,
      error: {
        constructorName: "ReceiptIngestBudgetError",
        name: "ReceiptIngestBudgetError",
        message: "hostile input cardinality exceeds mimeHeaders maximum 1024 (attempted 1025)",
      },
    },
  },
};

const EXPECTED_OUTCOMES: Readonly<{
  corpusCount: number;
  corpusSha256: string;
  outcomes: Readonly<Record<string, ExpectedOutcome>>;
}> = {
  ...LEGACY_BASELINE,
  outcomes: {
    ...LEGACY_BASELINE.outcomes,
    "non-message-part-above-cap": {
      rejected: false,
      pulls: 1,
    },
    "header-value-above-cap": {
      rejected: false,
      pulls: 1,
    },
  },
};

const CORPUS = makeCorpus();
const CORPUS_SERIALIZED = JSON.stringify(CORPUS.map(({ id, chunks }) => ({ id, chunks })));
const CORPUS_SHA256 = createHash("sha256").update(CORPUS_SERIALIZED).digest("hex");

describe("inbound extraction rejection-set control", () => {
  it("keeps the fixed corpus and applies only the intended discard and header-value admissions", async () => {
    expect(CORPUS).toHaveLength(EXPECTED_OUTCOMES.corpusCount);
    expect(new Set(CORPUS.map(({ id }) => id)).size).toBe(CORPUS.length);
    expect(Object.keys(EXPECTED_OUTCOMES.outcomes).sort()).toEqual(
      CORPUS.map(({ id }) => id).sort(),
    );
    expect(CORPUS_SHA256).toBe(EXPECTED_OUTCOMES.corpusSha256);

    const legacyRejected = rejectionSet(LEGACY_BASELINE.outcomes);
    const expectedRejected = rejectionSet(EXPECTED_OUTCOMES.outcomes);
    expect([...legacyRejected].filter((id) => !expectedRejected.has(id))).toEqual([
      "non-message-part-above-cap",
      "header-value-above-cap",
    ]);
    expect([...expectedRejected].filter((id) => !legacyRejected.has(id))).toEqual([]);
    expect(expectedRejected.size).toBe(5);

    for (const corpusCase of CORPUS) {
      const expected = EXPECTED_OUTCOMES.outcomes[corpusCase.id];
      if (expected === undefined) throw new Error(`missing baseline for ${corpusCase.id}`);

      const actual = await runCase(corpusCase);
      expect(actual.rejected, corpusCase.id).toBe(expected.rejected);
      expect(actual.metrics.cancelCalls, corpusCase.id).toBe(1);
      expect(actual.metrics.pulls, corpusCase.id).toBe(expected.pulls);

      if (!expected.rejected) {
        expect(actual.error, corpusCase.id).toBeUndefined();
        expect(actual.identity, corpusCase.id).toBeUndefined();
        continue;
      }

      if (
        expected.error === undefined ||
        actual.error === undefined ||
        actual.identity === undefined
      ) {
        throw new Error(`missing rejection identity for ${corpusCase.id}`);
      }
      assertExactErrorIdentity(actual.error, expected.error, corpusCase.id);
      expect(actual.identity, corpusCase.id).toEqual(expected.error);
    }

    const atCap = await runCase({
      id: "header-value-at-4kib-cap",
      chunks: [`Authentication-Results: ${"x".repeat(4_096)}\r\n\r\n`],
    });
    expect(atCap.rejected, "header-value-at-4kib-cap").toBe(false);
    expect(atCap.metrics.cancelCalls, "header-value-at-4kib-cap").toBe(1);

    const aboveCap = await runCase({
      id: "header-value-above-4kib-cap",
      chunks: [`Authentication-Results: ${"x".repeat(4_097)}\r\n\r\n`],
    });
    expect(aboveCap.rejected, "header-value-above-4kib-cap").toBe(true);
    expect(aboveCap.metrics.cancelCalls, "header-value-above-4kib-cap").toBe(1);
    assertExactErrorIdentity(
      aboveCap.error,
      {
        constructorName: "Error",
        name: "Error",
        message: "inbound-header-value-too-large",
      },
      "header-value-above-4kib-cap",
    );
  });
});

function rejectionSet(outcomes: Readonly<Record<string, ExpectedOutcome>>): ReadonlySet<string> {
  return new Set(
    Object.entries(outcomes)
      .filter(([, outcome]) => outcome.rejected)
      .map(([id]) => id),
  );
}

function makeCorpus(): readonly CorpusCase[] {
  return [
    {
      id: "direct-copy-cancels-before-body",
      chunks: ["X-Shape: direct\r\n\r\n", "synthetic-body-shape"],
    },
    {
      id: "folded-header-and-embedded-message",
      chunks: [
        [
          "Content-Type: multipart/mixed;",
          " boundary=folded-shape",
          "",
          "--folded-shape",
          "Content-Type: message/rfc822",
          "",
          "Authentication-Results: shape=pass",
          "\tcontinued-shape",
          "",
          "",
        ].join("\r\n"),
        "synthetic-embedded-body-shape",
      ],
    },
    {
      id: "ordinary-multipart-attachment-before-message",
      chunks: [
        [
          "Content-Type: multipart/mixed; boundary=ordinary-shape",
          "",
          "--ordinary-shape",
          "Content-Type: application/octet-stream",
          "",
          "synthetic-attachment-shape",
          "--ordinary-shape",
          "Content-Type: message/rfc822",
          "",
          "X-Shape: embedded",
          "",
          "",
        ].join("\r\n"),
        "synthetic-message-body-shape",
      ],
    },
    {
      id: "non-message-part-just-below-cap",
      chunks: multipartWithNonMessageBody(65_535),
    },
    {
      id: "non-message-part-at-cap",
      chunks: multipartWithNonMessageBody(65_536),
    },
    {
      id: "non-message-part-above-cap",
      chunks: multipartWithNonMessageBody(65_537),
    },
    {
      id: "repeated-nested-multipart-shape",
      chunks: [
        [
          "Content-Type: multipart/mixed; boundary=outer-nested-shape",
          "",
          "--outer-nested-shape",
          "Content-Type: text/plain",
          "",
          "synthetic-attachment-one",
          "--outer-nested-shape",
          "Content-Type: text/plain",
          "",
          "synthetic-attachment-two",
          "--outer-nested-shape",
          "Content-Type: message/rfc822",
          "",
          "Content-Type: multipart/mixed; boundary=inner-nested-shape",
          "X-Shape: repeated",
          "X-Shape: nested",
          "",
          "",
        ].join("\r\n"),
        [
          "--inner-nested-shape",
          "X-Shape: inner-part",
          "",
          "synthetic-inner-body-shape",
          "--inner-nested-shape--",
        ].join("\r\n"),
      ],
    },
    {
      id: "header-value-at-cap",
      chunks: [`Authentication-Results: ${"x".repeat(2_048)}\r\n\r\n`],
    },
    {
      id: "header-value-above-cap",
      chunks: [`Authentication-Results: ${"x".repeat(2_049)}\r\n\r\n`],
    },
    {
      id: "header-cardinality-above-cap",
      chunks: [
        `${Array.from({ length: 17 }, (_, index) => `Authentication-Results: shape-${String(index)}`).join("\r\n")}\r\n\r\n`,
      ],
    },
    {
      id: "header-line-at-cap",
      chunks: [`${"x".repeat(16_384)}\r\n\r\n`],
    },
    {
      id: "header-line-above-cap",
      chunks: [`${"x".repeat(16_385)}\r\n\r\n`],
    },
    {
      id: "header-bytes-just-below-cap",
      chunks: [headerBytesBlock(262_143)],
    },
    {
      id: "header-bytes-at-cap",
      chunks: [headerBytesBlock(262_144)],
    },
    {
      id: "header-bytes-above-cap",
      chunks: [headerBytesBlock(262_145)],
    },
    {
      id: "mime-parts-at-budget",
      chunks: [multipartRepeatedParts(128)],
    },
    {
      id: "mime-parts-over-budget",
      chunks: [multipartRepeatedParts(129)],
    },
    {
      id: "mime-headers-at-budget",
      chunks: [headerCardinalityBlock(1_024)],
    },
    {
      id: "mime-headers-over-budget",
      chunks: [headerCardinalityBlock(1_025)],
    },
  ];
}

function multipartWithNonMessageBody(targetBytes: number): readonly string[] {
  return [
    [
      "Content-Type: multipart/mixed; boundary=threshold-shape",
      "",
      "--threshold-shape",
      "Content-Type: application/octet-stream",
      "",
      ...linesWithTotalBytes(targetBytes, 5),
      "--threshold-shape",
      "Content-Type: message/rfc822",
      "",
      "X-Shape: embedded",
      "",
      "synthetic-embedded-body-shape",
    ].join("\r\n"),
  ];
}

function linesWithTotalBytes(totalBytes: number, lineCount: number): string[] {
  const rawBytes = totalBytes - lineCount * 2;
  return splitLengths(rawBytes, lineCount).map((length) => "x".repeat(length));
}

function headerBytesBlock(targetBytes: number): string {
  const lineCount = 33;
  return `${splitLengths(targetBytes - lineCount * 2, lineCount)
    .map((length) => `X: ${"x".repeat(length - 3)}`)
    .join("\r\n")}\r\n\r\n`;
}

function splitLengths(totalBytes: number, count: number): number[] {
  const base = Math.floor(totalBytes / count);
  const remainder = totalBytes % count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

function multipartRepeatedParts(partCount: number): string {
  const lines = ["Content-Type: multipart/mixed; boundary=budget-shape", ""];
  for (let index = 0; index < partCount; index += 1) {
    lines.push("--budget-shape", "Content-Type: text/plain", "", `shape-${String(index)}`);
  }
  lines.push("--budget-shape--", "");
  return lines.join("\r\n");
}

function headerCardinalityBlock(headerCount: number): string {
  return `${Array.from({ length: headerCount }, () => "X: shape").join("\r\n")}\r\n\r\n`;
}

async function runCase(corpusCase: CorpusCase): Promise<RunResult> {
  const metrics: StreamMetrics = { pulls: 0, cancelCalls: 0 };
  let chunkIndex = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      metrics.pulls += 1;
      const chunk = corpusCase.chunks[chunkIndex];
      chunkIndex += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
    cancel() {
      metrics.cancelCalls += 1;
    },
  });

  try {
    await extractInboundHeaders(stream, undefined);
    return { rejected: false, metrics };
  } catch (error) {
    return {
      rejected: true,
      error,
      identity: errorIdentity(error),
      metrics,
    };
  }
}

function errorIdentity(error: unknown): ErrorIdentity {
  if (!(error instanceof Error)) {
    throw new Error("extractor rejection was not an Error");
  }
  return {
    constructorName: error.constructor.name,
    name: error.name,
    message: error.message,
  };
}

function assertExactErrorIdentity(error: unknown, expected: ErrorIdentity, caseId: string): void {
  if (!(error instanceof Error)) throw new Error(`non-Error rejection for ${caseId}`);
  const expectedConstructor =
    expected.constructorName === "ReceiptIngestBudgetError" ? ReceiptIngestBudgetError : Error;
  expect(error.constructor, caseId).toBe(expectedConstructor);
  expect(error, caseId).toBeInstanceOf(expectedConstructor);
  expect(error.name, caseId).toBe(expected.name);
  expect(error.message, caseId).toBe(expected.message);
}
