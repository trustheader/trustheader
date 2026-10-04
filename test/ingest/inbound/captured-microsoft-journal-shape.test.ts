import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { classifyInboundCopy } from "../../../src/ingest/inbound/classify";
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
  readFileSync("test/fixtures/ingest/inbound/microsoft-journal-wrapper.json", "utf8"),
) as {
  evidenceClass: string;
  providerPath: string;
  classification: string;
  structure: InboundCaptureStructure & { embeddedHeaderNames: string[] };
};

const BOUNDARY = "synthetic-journal-boundary";

function headerLines(names: readonly string[], otherHeaders: readonly string[]): string[] {
  let other = 0;
  return names.map((name) => {
    if (name === "other-header") return otherHeaders[other++] ?? "X-Synthetic: placeholder";
    if (name === "arc-seal") {
      return "ARC-Seal: i=1; a=rsa-sha256; cv=none; d=journal.invalid; s=arc; b=synthetic";
    }
    if (name === "arc-authentication-results") {
      return "ARC-Authentication-Results: i=1; journal.invalid; spf=pass smtp.mailfrom=journal.invalid";
    }
    if (name === "received-spf") return "Received-SPF: pass; receiver=receiver.invalid";
    if (name === "authentication-results") {
      return "Authentication-Results: receiver.invalid; spf=pass smtp.mailfrom=sender.invalid; dkim=none";
    }
    throw new Error(`unexpected shape header: ${name}`);
  });
}

// One synthetic header stands in for each collapsed run of non-approved names. The outer
// block's last run carries the multipart Content-Type that makes the journal wrapper.
function syntheticJournalReport(): string {
  const outer = headerLines(fixture.structure.outerHeaderNames, [
    "Received: from journal.invalid by receiver.invalid",
    "X-Synthetic-Outer: placeholder",
    `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
  ]);
  const embedded = headerLines(fixture.structure.embeddedHeaderNames, [
    "Received: from sender.invalid by receiver.invalid",
    "From: <someone@sender.invalid>",
  ]);
  return [
    ...outer,
    "",
    `--${BOUNDARY}`,
    "Content-Type: text/plain",
    "",
    "Synthetic journal summary ignored",
    `--${BOUNDARY}`,
    "Content-Type: message/rfc822",
    "",
    ...embedded,
    "",
    "Synthetic body ignored",
    `--${BOUNDARY}--`,
    "",
  ].join("\r\n");
}

function message(headers: InboundCopyMessage["headers"]): InboundCopyMessage {
  return {
    kind: INBOUND_COPY_KIND,
    receiptId: "synthetic-receipt",
    tenantId: "synthetic-tenant",
    receivingChannelId: "0".repeat(32),
    correspondent: { senderDomain: "sender.invalid" },
    receivedAt: "2026-10-04T00:00:00.000Z",
    classification: "journal-wrapper",
    headers,
    authenticationEvidencePolicy: "rfc8617-arc-microsoft-365",
    verdictProvenance: INBOUND_VERDICT_PROVENANCE,
  };
}

describe("production-captured Microsoft journal-wrapper shape", () => {
  it("selects the embedded original, whose plain Authentication-Results survive the journal hop", async () => {
    expect(fixture).toMatchObject({
      evidenceClass: "production-captured-shape-only",
      providerPath: "microsoft-365",
      classification: "journal-wrapper",
    });
    expect(fixture.structure).toMatchObject({
      wrapper: "multipart-message-rfc822",
      selectedHeaderBoundary: "embedded",
    });
    expect(fixture.structure.approvedHeaderOrder).toEqual(
      fixture.structure.embeddedHeaderNames.filter((name) => name !== "other-header"),
    );

    const encoded = new TextEncoder().encode(syntheticJournalReport());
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
      outerHeaderNames: fixture.structure.outerHeaderNames,
      embeddedHeaderNames: fixture.structure.embeddedHeaderNames,
      wrapper: "multipart-message-rfc822",
    });
    expect(extracted.embedded).not.toBeNull();

    const classified = classifyInboundCopy(extracted, new Set(), new Set());
    expect(classified.classification).toBe("journal-wrapper");
    // The journal envelope's own ARC hop is not evidence about the original message.
    expect(classified.evidence).toBe(extracted.embedded);
    expect(classified.evidence.authenticationResults).toHaveLength(1);
    expect(classified.evidence.receivedSpf).toHaveLength(1);
    expect(classified.evidence.arcAuthenticationResults).toHaveLength(0);
    expect(classified.evidence.arcSeals).toHaveLength(0);

    const parsed = parseInboundAuthenticationEvidence(message(classified.evidence));
    expect(parsed.malformedCount).toBe(0);
    expect(
      parsed.evidence.observations.filter((item) => item.sourceHeader === "authentication-results"),
    ).not.toHaveLength(0);
    expect(
      parsed.evidence.observations.every((item) => item.provenance === "unverified-channel"),
    ).toBe(true);
    expect(
      extractVerdicts(message(classified.evidence)).some((item) => item.result === "malformed"),
    ).toBe(false);
  });

  it("keeps malformed and hostile embedded variants visible without an upgraded verdict", () => {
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
      { authenticationResults: ["<!DOCTYPE x [<!ENTITY e 'boom'>]>; dkim=pass"] },
    ];
    for (const variant of variants) {
      expect(extractVerdicts(message({ ...base, ...variant }))).toEqual([
        { method: "authentication", result: "malformed", provenance: "unverified-channel" },
      ]);
    }
  });
});
