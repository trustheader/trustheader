import { describe, expect, it } from "vitest";

import { loadCorrespondents } from "../../../src/features/inbound/correspondents";
import type { SourceDatabase } from "../../../src/features/sources/repository";

describe("inbound correspondent read model", () => {
  it("aggregates evidence truthfully while keeping forwarded and mailing-list populations out of verdict mix", async () => {
    const correspondents = await loadCorrespondents(database(rows()), "tenant-a");

    expect(correspondents).toEqual([
      expect.objectContaining({
        domain: "first.invalid",
        volume: 1,
        firstContact: true,
        verdictMix: { pass: 0, fail: 0, none: 0, notAssessable: 1 },
      }),
      expect.objectContaining({
        domain: "sender.invalid",
        volume: 3,
        firstContact: false,
        forwardedVolume: 1,
        listVolume: 1,
        verdictMix: { pass: 1, fail: 0, none: 0, notAssessable: 0 },
        arcEvidence: [
          expect.objectContaining({ receivedAt: "2026-08-26T10:01:00.000Z" }),
          expect.objectContaining({ listIdDomains: ["list.invalid"] }),
        ],
      }),
    ]);
  });

  it("rejects a repository response that crosses the tenant boundary", async () => {
    await expect(
      loadCorrespondents(database([{ ...rows()[0], tenant_id: "tenant-b" }]), "tenant-a"),
    ).rejects.toThrow("tenant boundary");
  });
});

function database(result: readonly unknown[]): SourceDatabase {
  return {
    all: async <T>() => result as readonly T[],
    first: async () => null,
    run: async () => {},
  };
}

function rows() {
  return [
    evidence("sender.invalid", "2026-08-26T10:00:00.000Z", [{ result: "pass" }], []),
    evidence(
      "sender.invalid",
      "2026-08-26T10:01:00.000Z",
      [{ result: "fail" }],
      ["receiver.invalid; dkim=pass"],
    ),
    evidence(
      "sender.invalid",
      "2026-08-26T10:02:00.000Z",
      [{ result: "none" }],
      [],
      ["list.invalid"],
    ),
    evidence("first.invalid", "2026-08-26T11:00:00.000Z", [{ result: "temperror" }], []),
  ];
}

function evidence(
  senderDomain: string,
  receivedAt: string,
  verdicts: readonly { readonly result: string }[],
  arc: readonly string[],
  listIdDomains: readonly string[] = [],
) {
  return {
    tenant_id: "tenant-a",
    sender_domain: senderDomain,
    first_seen_at: senderDomain === "sender.invalid" ? "2026-08-26T10:00:00.000Z" : receivedAt,
    last_seen_at: senderDomain === "sender.invalid" ? "2026-08-26T10:02:00.000Z" : receivedAt,
    evidence_id: crypto.randomUUID(),
    received_at: receivedAt,
    dimensions_json: JSON.stringify({
      arcAuthenticationResults: arc,
      arcSeals: [],
      listIdDomains,
    }),
    verdicts_json: JSON.stringify(verdicts),
  };
}
