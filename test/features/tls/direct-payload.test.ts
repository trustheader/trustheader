import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { readArchivedTlsRptPayload } from "../../../src/features/tls/direct-payload";

describe("archived HTTPS TLS-RPT payload", () => {
  it("rejects compressed output before it exceeds the configured ceiling", async () => {
    const compressed = gzipSync("x".repeat(4_096));

    await expect(readArchivedTlsRptPayload(streamFrom(compressed), 128)).rejects.toMatchObject({
      code: "decompressed-size-exceeded",
    });
  });

  it("returns non-payload bytes to the existing MIME decoder", async () => {
    const source = new TextEncoder().encode(
      "From: sender@example.invalid\r\nContent-Type: text/plain\r\n\r\nbody",
    );

    await expect(readArchivedTlsRptPayload(streamFrom(source), 1024)).resolves.toEqual({
      kind: "mime",
      bytes: source,
    });
  });
});

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}
