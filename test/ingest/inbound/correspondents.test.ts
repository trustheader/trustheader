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
        firstContact: true,
        forwardedVolume: 1,
        listVolume: 1,
        verdictMix: { pass: 1, fail: 0, none: 0, notAssessable: 0 },
        arcEvidence: [
          expect.objectContaining({
            receivedAt: "2026-08-26T10:01:00.000Z",
            postureExclusion: "forwarded",
          }),
          expect.objectContaining({
            listIdDomains: ["list.invalid"],
            postureExclusion: "list",
          }),
        ],
      }),
    ]);
  });

  it("rejects a repository response that crosses the tenant boundary", async () => {
    await expect(
      loadCorrespondents(database([{ ...rows()[0], tenant_id: "tenant-b" }]), "tenant-a"),
    ).rejects.toThrow("tenant boundary");
  });

  it("keeps malformed verdicts unavailable and excludes forwarded or list copies from the mix", async () => {
    const correspondents = await loadCorrespondents(
      database([
        evidence("sender.invalid", "2026-08-26T10:00:00.000Z", [{ result: "pass" }], []),
        {
          ...evidence("sender.invalid", "2026-08-26T10:01:00.000Z", [{ result: "fail" }], []),
          verdicts_json: "not-json",
        },
        evidence(
          "sender.invalid",
          "2026-08-26T10:02:00.000Z",
          [{ result: "fail" }],
          ["arc-authentication-results"],
        ),
        evidence(
          "sender.invalid",
          "2026-08-26T10:02:00.000Z",
          [{ result: "fail" }],
          [],
          ["list.invalid"],
        ),
      ]),
      "tenant-a",
    );

    const sender = correspondents.find((item) => item.domain === "sender.invalid");
    expect(sender).toMatchObject({
      domain: "sender.invalid",
      volume: 4,
      forwardedVolume: 1,
      listVolume: 1,
      verdictMix: { pass: 1, fail: 0, none: 0, notAssessable: 1 },
    });
    expect(sender?.arcEvidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ authenticationResults: ["arc-authentication-results"] }),
        expect.objectContaining({ listIdDomains: ["list.invalid"] }),
      ]),
    );
  });

  it("does not turn a correspondent row with no evidence into a verdict or first-contact claim", async () => {
    const correspondents = await loadCorrespondents(
      database([
        {
          tenant_id: "tenant-a",
          sender_domain: "waiting.invalid",
          first_seen_at: "2026-08-26T10:00:00.000Z",
          last_seen_at: "2026-08-26T10:00:00.000Z",
          evidence_id: null,
          received_at: null,
          dimensions_json: null,
          verdicts_json: null,
          first_contact: null,
        },
      ]),
      "tenant-a",
    );

    expect(correspondents).toEqual([
      expect.objectContaining({
        domain: "waiting.invalid",
        volume: 0,
        firstContact: false,
        forwardedVolume: 0,
        listVolume: 0,
        verdictMix: { pass: 0, fail: 0, none: 0, notAssessable: 0 },
        arcEvidence: [],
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
  const firstSeenAt = senderDomain === "sender.invalid" ? "2026-08-26T10:00:00.000Z" : receivedAt;
  return {
    tenant_id: "tenant-a",
    sender_domain: senderDomain,
    first_seen_at: firstSeenAt,
    last_seen_at: senderDomain === "sender.invalid" ? "2026-08-26T10:02:00.000Z" : receivedAt,
    evidence_id: crypto.randomUUID(),
    received_at: receivedAt,
    dimensions_json: JSON.stringify({
      arcAuthenticationResults: arc,
      arcSeals: [],
      listIdDomains,
    }),
    verdicts_json: JSON.stringify(verdicts.map(({ result }) => ({ method: "dmarc", result }))),
    first_contact: receivedAt === firstSeenAt ? 1 : 0,
  };
}
