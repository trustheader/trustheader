import { describe, expect, it } from "vitest";

import { buildSpfActivity } from "../../../src/features/spf-activity/model";
import type { DnsResponse, RecordType, Resolver } from "../../../src/shared/resolver";
import { withWireTxt } from "../../fixtures/dns/txt";

const typeCodes: Readonly<Record<RecordType, number>> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  DS: 43,
  RRSIG: 46,
  NSEC: 47,
  DNSKEY: 48,
  NSEC3: 50,
  NSEC3PARAM: 51,
  SPF: 99,
  TLSA: 52,
  CAA: 257,
};

class FixtureResolver implements Resolver {
  readonly calls: string[] = [];

  constructor(private readonly fixtures: Readonly<Record<string, readonly string[] | "error">>) {}

  query(name: string, type: RecordType): Promise<DnsResponse> {
    const normalized = name.toLowerCase().replace(/\.$/u, "");
    this.calls.push(`${normalized}|${type}`);
    const data = this.fixtures[`${normalized}|${type}`] ?? [];
    if (data === "error") return Promise.reject(new Error("DNS unavailable"));
    return Promise.resolve({
      transport: "json",
      resolver: "primary",
      message: {
        Status: 0,
        Answer: data.map((value) => ({
          name: `${normalized}.`,
          type: typeCodes[type],
          TTL: 300,
          data: value,
        })),
      },
    });
  }
}

describe("SPF include activity", () => {
  it("attributes observed entities per mechanism and keeps none-observed as evidence, not certainty", async () => {
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [
        {
          ip: "192.0.2.8",
          entityKey: "catalogue:primary",
          entityName: "Primary sender",
          messageCount: 14,
        },
        {
          ip: "198.51.100.9",
          entityKey: "catalogue:standby",
          entityName: "Standby sender",
          messageCount: 2,
        },
      ],
      resolver: withWireTxt(
        new FixtureResolver({
          "example.invalid|TXT": [
            "v=spf1 include:active.invalid include:quiet.invalid ip4:198.51.100.0/24 -all",
          ],
          "quiet.invalid|TXT": ["v=spf1 ip4:203.0.113.0/24 -all"],
        }),
        "active.invalid",
        ["v=spf1 ip4:192.0.2.", "0/24 -all"],
      ),
    });

    expect(activity.terms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          term: "include:active.invalid",
          evidence: "observed",
          messageCount: 14,
          entities: [expect.objectContaining({ name: "Primary sender", messageCount: 14 })],
        }),
        expect.objectContaining({
          term: "include:quiet.invalid",
          evidence: "none-observed",
          messageCount: 0,
        }),
        expect.objectContaining({
          term: "ip4:198.51.100.0/24",
          evidence: "observed",
          messageCount: 2,
        }),
      ]),
    );
    expect(activity.prunePreview).toMatchObject({
      publishes: false,
      record: "v=spf1 include:active.invalid ip4:198.51.100.0/24 -all",
      removedTerms: ["include:quiet.invalid"],
    });
    expect(activity.caveats.join(" ")).toMatch(/absence of evidence/i);
    expect(activity.caveats.join(" ")).toMatch(/low-volume/i);
    expect(activity.caveats.join(" ")).toMatch(/standby/i);
  });

  it("keeps nested authorising observations but omits include fall-through rows", async () => {
    const root = "v=spf1 include:relay.invalid ~all";
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [
        { ip: "192.0.2.8", entityKey: "relay", entityName: "Relay", messageCount: 1234 },
      ],
      resolver: new FixtureResolver({
        "example.invalid|TXT": [root],
        "relay.invalid|TXT": ["v=spf1 include:leaf.invalid ~all"],
        "leaf.invalid|TXT": ["v=spf1 ip4:192.0.2.8 -all"],
      }),
    });

    expect(
      activity.terms.map(({ term, depth, messageCount }) => [term, depth, messageCount]),
    ).toEqual([
      ["include:relay.invalid", 0, 1234],
      ["include:leaf.invalid", 1, 1234],
      ["ip4:192.0.2.8", 2, 1234],
      ["~all", 0, 0],
    ]);
    expect(activity.sourceRecord).toBe(root);
    expect(activity.prunePreview).toEqual({ record: root, removedTerms: [], publishes: false });
  });

  it("keeps a redirect's terminal policy and an include's positive all visible", async () => {
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [],
      resolver: new FixtureResolver({
        "example.invalid|TXT": ["v=spf1 include:relay.invalid redirect=policy.invalid"],
        "relay.invalid|TXT": ["v=spf1 +all"],
        "policy.invalid|TXT": ["v=spf1 -all"],
      }),
    });

    expect(activity.terms.filter(({ kind }) => kind === "all").map(({ term }) => term)).toEqual([
      "+all",
      "-all",
    ]);
  });

  it("never prunes an unenumerable mechanism or presents it as none observed", async () => {
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 7,
      observations: [],
      resolver: new FixtureResolver({
        "example.invalid|TXT": ["v=spf1 exists:%{i}.dynamic.invalid -all"],
      }),
    });

    expect(activity.terms).toEqual([
      expect.objectContaining({ term: "exists:%{i}.dynamic.invalid", evidence: "unavailable" }),
      expect.objectContaining({ term: "-all", evidence: "not-authorizing" }),
    ]);
    expect(activity.prunePreview).toMatchObject({
      record: "v=spf1 exists:%{i}.dynamic.invalid -all",
      removedTerms: [],
      publishes: false,
    });
  });

  it("keeps an include when its DNS evidence is unavailable", async () => {
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [],
      resolver: new FixtureResolver({
        "example.invalid|TXT": ["v=spf1 include:unavailable.invalid -all"],
        "unavailable.invalid|TXT": "error",
      }),
    });

    expect(activity.terms[0]).toMatchObject({
      term: "include:unavailable.invalid",
      evidence: "unavailable",
      removableFromRoot: false,
    });
    expect(activity.prunePreview).toMatchObject({
      record: "v=spf1 include:unavailable.invalid -all",
      removedTerms: [],
      publishes: false,
    });
  });

  it("memoizes DNS lookups within a single buildSpfActivity request instead of re-walking upstream DNS", async () => {
    const resolver = new FixtureResolver({
      "example.invalid|TXT": ["v=spf1 include:a.example.invalid include:b.example.invalid -all"],
      "a.example.invalid|TXT": ["v=spf1 include:shared.example.invalid -all"],
      "b.example.invalid|TXT": ["v=spf1 include:shared.example.invalid -all"],
      "shared.example.invalid|TXT": ["v=spf1 ip4:192.0.2.0/24 -all"],
    });

    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [
        { ip: "192.0.2.8", entityKey: "shared", entityName: "Shared", messageCount: 10 },
      ],
      resolver,
    });

    expect(activity.terms.length).toBeGreaterThan(0);
    // Each unique (name, type) should only be queried once against the underlying resolver
    const sharedTxtQueries = resolver.calls.filter((call) => call === "shared.example.invalid|TXT");
    expect(sharedTxtQueries).toHaveLength(1);
  });

  it("saturates summed entity and term message counts within Number.MAX_SAFE_INTEGER", async () => {
    const activity = await buildSpfActivity({
      policyDomain: "example.invalid",
      rangeDays: 30,
      observations: [
        {
          ip: "192.0.2.8",
          entityKey: "catalogue:primary",
          entityName: "Primary sender",
          messageCount: Number.MAX_SAFE_INTEGER,
        },
        {
          ip: "192.0.2.9",
          entityKey: "catalogue:primary",
          entityName: "Primary sender",
          messageCount: Number.MAX_SAFE_INTEGER,
        },
        {
          ip: "192.0.2.10",
          entityKey: "catalogue:secondary",
          entityName: "Secondary sender",
          messageCount: 100,
        },
      ],
      resolver: new FixtureResolver({
        "example.invalid|TXT": ["v=spf1 ip4:192.0.2.0/24 -all"],
      }),
    });

    const term = activity.terms.find((entry) => entry.term === "ip4:192.0.2.0/24");
    expect(term?.messageCount).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(term?.messageCount)).toBe(true);
    expect(term?.entities).toEqual([
      {
        key: "catalogue:primary",
        name: "Primary sender",
        messageCount: Number.MAX_SAFE_INTEGER,
      },
      {
        key: "catalogue:secondary",
        name: "Secondary sender",
        messageCount: 100,
      },
    ]);
  });
});
