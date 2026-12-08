import { afterEach, describe, expect, it, vi } from "vitest";

const diagnosticModulePath = "../../../src/ingest/inbound/extraction-diagnostic";
const headersModulePath = "../../../src/ingest/inbound/headers";
const MAX_LINE_BYTES = 16 * 1024;

afterEach(() => {
  vi.doUnmock(diagnosticModulePath);
  vi.resetModules();
});

describe("wave 53 admitted extraction observer control", () => {
  it("keeps admitted extraction output byte-identical with and without the observer", async () => {
    vi.resetModules();
    const withObserver = await import(headersModulePath);
    const enabled = await withObserver.extractInboundHeaders(fixtureStream());

    vi.resetModules();
    vi.doMock(diagnosticModulePath, async () => {
      const actual =
        await vi.importActual<typeof import("../../../src/ingest/inbound/extraction-diagnostic")>(
          diagnosticModulePath,
        );
      return {
        ...actual,
        observeInboundExtractionLine: (
          state: Parameters<typeof actual.observeInboundExtractionLine>[0],
        ) => state,
      };
    });
    const withoutObserver = await import(headersModulePath);
    const disabled = await withoutObserver.extractInboundHeaders(fixtureStream());

    expect(JSON.stringify(disabled)).toBe(JSON.stringify(enabled));
  });

  it("does not pass opaque body bytes to the line observer", async () => {
    vi.resetModules();
    const observedLines: string[] = [];
    const observedBodyBytes: number[] = [];
    vi.doMock(diagnosticModulePath, async () => {
      const actual =
        await vi.importActual<typeof import("../../../src/ingest/inbound/extraction-diagnostic")>(
          diagnosticModulePath,
        );
      return {
        ...actual,
        observeInboundExtractionLine: (
          state: Parameters<typeof actual.observeInboundExtractionLine>[0],
          rawLine: Parameters<typeof actual.observeInboundExtractionLine>[1],
          context: Parameters<typeof actual.observeInboundExtractionLine>[2],
        ) => {
          observedLines.push(rawLine);
          return actual.observeInboundExtractionLine(state, rawLine, context);
        },
        observeInboundExtractionBodyBytes: (
          state: Parameters<typeof actual.observeInboundExtractionBodyBytes>[0],
          bytes: Parameters<typeof actual.observeInboundExtractionBodyBytes>[1],
        ) => {
          observedBodyBytes.push(bytes);
          return actual.observeInboundExtractionBodyBytes(state, bytes);
        },
      };
    });

    const headers = await import(headersModulePath);
    const extracted = await headers.extractInboundHeaders(opaqueBodyFixtureStream());

    expect(extracted.embedded?.authenticationResults).toEqual(["synthetic.invalid; dkim=pass"]);
    expect(observedBodyBytes.length).toBeGreaterThan(0);
    expect(observedLines.some((line) => line.includes("body-only-marker"))).toBe(false);
    expect(observedLines.some((line) => line.includes("body-only@secret.invalid"))).toBe(false);
  });

  it("rejects an unmatched overlong opaque body line before observer decoding", async () => {
    vi.resetModules();
    const observedLines: string[] = [];
    const observedBodyBytes: number[] = [];
    vi.doMock(diagnosticModulePath, async () => {
      const actual =
        await vi.importActual<typeof import("../../../src/ingest/inbound/extraction-diagnostic")>(
          diagnosticModulePath,
        );
      return {
        ...actual,
        observeInboundExtractionLine: (
          state: Parameters<typeof actual.observeInboundExtractionLine>[0],
          rawLine: Parameters<typeof actual.observeInboundExtractionLine>[1],
          context: Parameters<typeof actual.observeInboundExtractionLine>[2],
        ) => {
          observedLines.push(rawLine);
          return actual.observeInboundExtractionLine(state, rawLine, context);
        },
        observeInboundExtractionBodyBytes: (
          state: Parameters<typeof actual.observeInboundExtractionBodyBytes>[0],
          bytes: Parameters<typeof actual.observeInboundExtractionBodyBytes>[1],
        ) => {
          observedBodyBytes.push(bytes);
          return actual.observeInboundExtractionBodyBytes(state, bytes);
        },
      };
    });

    const headers = await import(headersModulePath);
    const marker = "opaque-overlong-body-marker";
    const source = [
      "Content-Type: multipart/mixed; boundary=overlong-shape\r\n",
      "\r\n",
      "--overlong-shape\r\n",
      "Content-Type: application/octet-stream\r\n",
      "\r\n",
      `${marker}${"x".repeat(MAX_LINE_BYTES + 1 - marker.length)}\r\n`,
    ];
    let index = 0;
    let cancelCalls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = source[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    const pending = headers.extractInboundHeaders(stream);
    await expect(pending).rejects.toMatchObject({ message: "inbound-header-line-too-large" });
    const { readInboundExtractionDiagnostic } = await import(diagnosticModulePath);
    expect(
      readInboundExtractionDiagnostic(await pending.catch((error: unknown) => error)),
    ).toMatchObject({ discardSubReason: "line-bytes-exceeded" });
    expect(cancelCalls).toBe(1);
    expect(observedBodyBytes).toEqual([]);
    expect(observedLines.some((line) => line.includes(marker))).toBe(false);
  });
});

function fixtureStream(): ReadableStream<Uint8Array> {
  const source = [
    "Content-Type: multipart/mixed; boundary=observer-shape\r\n",
    "X-Shape: wrapper\r\n",
    "\r\n",
    "--observer-shape\r\n",
    "Content-Type: message/rfc822\r\n",
    "\r\n",
    "Authentication-Results: synthetic.invalid; dkim=pass\r\n",
    "X-Shape: embedded\r\n",
    "\r\n",
    "synthetic-body-shape",
  ];
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = source[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
  });
}

function opaqueBodyFixtureStream(): ReadableStream<Uint8Array> {
  const source = [
    "Content-Type: multipart/mixed; boundary=opaque-observer-shape\r\n",
    "\r\n",
    "--opaque-observer-shape\r\n",
    "Content-Type: application/octet-stream\r\n",
    "\r\n",
    "Content-Type: message/rfc822; body-only-marker\r\n",
    "From: body-only@secret.invalid\r\n",
    "--opaque-observer-shape--not-a-boundary\r\n",
    "--opaque-observer-shape\r\n",
    "Content-Type: message/rfc822\r\n",
    "\r\n",
    "Authentication-Results: synthetic.invalid; dkim=pass\r\n",
    "\r\n",
  ];
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = source[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
  });
}
