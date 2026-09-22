import { describe, expect, it } from "vitest";

import {
  extractInboundHeaders,
  takeInboundCaptureStructureOutcome,
} from "../../../src/ingest/inbound/headers";

describe("wave 48 inbound capture structural outcomes", () => {
  it("identifies the bounded structural-name guard instead of representing it as header absence", async () => {
    const headers = [
      "From: sender@source.invalid",
      "To: recipient@tenant.invalid",
      "Authentication-Results: receiver.invalid; spf=pass",
      ...Array.from({ length: 94 }, () => "X-Shape: bounded"),
      "",
      "synthetic body",
    ].join("\r\n");

    const extracted = await extractInboundHeaders(stream(headers), undefined, {
      captureStructure: true,
    });

    expect(extracted.structure).toBeUndefined();
    expect(takeInboundCaptureStructureOutcome(extracted)).toBe("header-name-cardinality-exceeded");
  });
});

function stream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}
