import { describe, expect, it, vi } from "vitest";

import {
  extractVerdicts,
  isInboundCopyMessage,
  persistInboundCopyMessage,
} from "../../../src/ingest/inbound/queue";
import type { InboundCopyMessage } from "../../../src/ingest/inbound/types";

const message: InboundCopyMessage = {
  kind: "inbound-copy",
  receiptId: "receipt-synthetic",
  tenantId: "tenant-a",
  correspondent: { senderDomain: "source.invalid" },
  receivedAt: "2026-08-24T12:00:00.000Z",
  classification: "dual-delivery",
  headers: {
    senderDomain: "source.invalid",
    recipientDomains: ["tenant.invalid"],
    authenticationResults: ["receiver.invalid; spf=pass"],
    receivedSpf: [],
    arcAuthenticationResults: [],
    arcSeals: [],
    listIdDomains: [],
  },
  verdictProvenance: "unverified-channel",
};

describe("inbound metadata queue processing", () => {
  it("recognises the closed body-free discriminator and persists extracted verdicts", async () => {
    const batch = vi.fn(async () => undefined);
    const prepare = vi.fn(() => ({ bind: vi.fn(() => ({})) }));
    expect(isInboundCopyMessage(message)).toBe(true);
    expect(extractVerdicts(message)).toEqual([
      { method: "spf", result: "pass", provenance: "unverified-channel" },
    ]);
    await persistInboundCopyMessage({ batch, prepare } as never, message);
    expect(batch).toHaveBeenCalledOnce();
  });

  it("fails closed for a bare result instead of inferring the Microsoft dialect", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: { ...message.headers, authenticationResults: ["spf=pass"] },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });

  it("records a bounded malformed verdict instead of creating a poison queue item", () => {
    expect(
      extractVerdicts({
        ...message,
        headers: { ...message.headers, authenticationResults: ["receiver.invalid; spf="] },
      }),
    ).toEqual([
      { method: "authentication", result: "malformed", provenance: "unverified-channel" },
    ]);
  });
});
