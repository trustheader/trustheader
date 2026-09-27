import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { extractInboundHeaders } from "../../../src/ingest/inbound/headers";
import {
  extractVerdicts,
  parseInboundAuthenticationEvidence,
} from "../../../src/ingest/inbound/queue";
import {
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCaptureStructure,
  type InboundCopyMessage,
} from "../../../src/ingest/inbound/types";

const fixture = JSON.parse(
  readFileSync("test/fixtures/ingest/inbound/google-dual-delivery.json", "utf8"),
) as {
  evidenceClass: string;
  providerPath: string;
  classification: string;
  structure: InboundCaptureStructure;
};

function syntheticMessage(): string {
  let arc = 0;
  const lines = fixture.structure.outerHeaderNames.map((name, index) => {
    if (name === "other-header") return `X-Synthetic-${index}: placeholder`;
    if (name === "arc-seal") {
      arc += 1;
      return `ARC-Seal: i=${arc}; a=rsa-sha256; cv=${arc === 1 ? "none" : "pass"}; d=relay.invalid; s=arc; b=synthetic`;
    }
    if (name === "arc-authentication-results") {
      return `ARC-Authentication-Results: i=${arc}; receiver.invalid 1; dkim=pass header.d=sender.invalid`;
    }
    if (name === "received-spf") return "Received-SPF: pass; receiver=receiver.invalid";
    if (name === "authentication-results") {
      return "Authentication-Results: receiver.invalid 1; SpF=PaSs smtp.mailfrom=sender.invalid; DkIm=PaSs header.d=sender.invalid";
    }
    if (name === "list-id") return "List-Id: <updates.example.invalid>";
    throw new Error(`unexpected shape header: ${name}`);
  });
  return `${lines.join("\r\n")}\r\n\r\nSynthetic body ignored`;
}

function collapseOtherHeaderRuns(names: readonly string[]): string[] {
  const collapsed: string[] = [];
  for (const name of names) {
    if (name === "other-header" && collapsed.at(-1) === name) continue;
    collapsed.push(name);
  }
  return collapsed;
}

function message(headers: InboundCopyMessage["headers"]): InboundCopyMessage {
  return {
    kind: INBOUND_COPY_KIND,
    receiptId: "synthetic-receipt",
    tenantId: "synthetic-tenant",
    receivingChannelId: "0".repeat(32),
    correspondent: { senderDomain: "sender.invalid" },
    receivedAt: "2026-09-27T00:00:00.000Z",
    classification: "dual-delivery",
    headers,
    authenticationEvidencePolicy: "rfc8617-arc",
    verdictProvenance: INBOUND_VERDICT_PROVENANCE,
  };
}

describe("production-captured Google dual-delivery shape", () => {
  it("preserves the direct outer boundary and approved header sequence through extraction", async () => {
    expect(fixture).toMatchObject({
      evidenceClass: "production-captured-shape-only",
      providerPath: "google-workspace",
      classification: "dual-delivery",
    });
    expect(fixture.structure).toMatchObject({
      wrapper: "direct",
      selectedHeaderBoundary: "outer",
      embeddedHeaderNames: null,
    });
    const encoded = new TextEncoder().encode(syntheticMessage());
    const extracted = await extractInboundHeaders(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      }),
      undefined,
      { captureStructure: true },
    );
    expect(extracted.structure).toEqual({
      // The fixture keeps the raw uncollapsed production shape; extraction now collapses each run.
      outerHeaderNames: collapseOtherHeaderRuns(fixture.structure.outerHeaderNames),
      embeddedHeaderNames: null,
      wrapper: "direct",
    });
    expect(fixture.structure.approvedHeaderOrder).toEqual(
      fixture.structure.outerHeaderNames.filter((name) => name !== "other-header"),
    );
    expect(extracted.outer.authenticationResults).toHaveLength(2);
    expect(extracted.outer.arcAuthenticationResults).toHaveLength(3);
    expect(extracted.outer.arcSeals).toHaveLength(3);
    expect(extracted.outer.receivedSpf).toHaveLength(2);
    expect(extracted.outer.listIdDomains).toEqual(["updates.example.invalid"]);

    const parsed = parseInboundAuthenticationEvidence(message(extracted.outer));
    expect(parsed.malformedCount).toBe(0);
    expect(
      parsed.evidence.observations.filter((item) => item.sourceHeader === "authentication-results"),
    ).toHaveLength(4);
    expect(
      parsed.evidence.observations.filter(
        (item) => item.sourceHeader === "arc-authentication-results",
      ),
    ).toHaveLength(3);
    expect(
      parsed.evidence.observations.every((item) => item.provenance === "unverified-channel"),
    ).toBe(true);
    expect(
      extractVerdicts(message(extracted.outer)).some((item) => item.result === "malformed"),
    ).toBe(false);
  });

  it("keeps malformed and hostile synthetic variants visible without an upgraded verdict", () => {
    const base = {
      senderDomain: null,
      recipientDomains: [],
      authenticationResults: [],
      receivedSpf: [],
      arcAuthenticationResults: [],
      arcSeals: [],
      listIdDomains: [],
    };
    const variants = [
      { authenticationResults: ["receiver.invalid 2; spf=pass"] },
      { arcAuthenticationResults: ["i=1; receiver.invalid; arc=none;"] },
      { authenticationResults: ["<!DOCTYPE x [<!ENTITY e 'boom'>]>; dkim=pass"] },
    ];
    for (const variant of variants) {
      const verdicts = extractVerdicts(message({ ...base, ...variant }));
      expect(verdicts).toEqual([
        { method: "authentication", result: "malformed", provenance: "unverified-channel" },
      ]);
    }
  });
});
