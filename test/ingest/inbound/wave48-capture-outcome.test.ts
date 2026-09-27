import { describe, expect, it } from "vitest";

import {
  extractInboundHeaders,
  takeInboundCaptureStructureOutcome,
} from "../../../src/ingest/inbound/headers";

describe("wave 48 inbound capture structural outcomes", () => {
  it("identifies the bounded structural-name guard instead of representing it as header absence", async () => {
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
    const headers = [...alternatingNames, "", "synthetic body"].join("\r\n");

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
