import { describe, expect, it } from "vitest";

import { loadCorrespondents } from "../../../src/features/inbound/correspondents";
import type { SourceDatabase } from "../../../src/features/sources/repository";

describe("wave 50 correspondent aggregation", () => {
  it("uses the DMARC result and retains first-contact evidence after later copies", async () => {
    const correspondents = await loadCorrespondents(
      database([
        evidence("2026-09-01T10:00:00.000Z", 1, [
          { method: "spf", result: "pass", provenance: "unverified-channel" },
          { method: "dmarc", result: "fail", provenance: "unverified-channel" },
        ]),
        evidence("2026-09-01T11:00:00.000Z", 0, [
          { method: "dmarc", result: "pass", provenance: "unverified-channel" },
        ]),
      ]),
      "<tenant>",
    );

    expect(correspondents).toEqual([
      expect.objectContaining({
        firstContact: true,
        verdictMix: { pass: 1, fail: 1, none: 0, notAssessable: 0 },
      }),
    ]);
  });
});

function database(result: readonly unknown[]): SourceDatabase {
  return {
    all: async <T>() => result as readonly T[],
    first: async () => null,
    run: async () => {},
  };
}

function evidence(
  receivedAt: string,
  firstContact: 0 | 1,
  verdicts: readonly Readonly<Record<string, string>>[],
) {
  return {
    tenant_id: "<tenant>",
    sender_domain: "<sender-domain>",
    first_seen_at: "2026-09-01T10:00:00.000Z",
    last_seen_at: "2026-09-01T11:00:00.000Z",
    evidence_id: `evidence-${receivedAt}`,
    received_at: receivedAt,
    dimensions_json: JSON.stringify({
      arcAuthenticationResults: [],
      arcSeals: [],
      listIdDomains: [],
    }),
    verdicts_json: JSON.stringify(verdicts),
    first_contact: firstContact,
  };
}
