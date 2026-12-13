import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import addressSpacePlugin from "../../../../src/assessment/checks/spf/address-space";
import {
  analyzeSpf,
  type SpfAssessmentContext,
} from "../../../../src/assessment/checks/spf/analyzer";
import lookupCountPlugin from "../../../../src/assessment/checks/spf/lookup-count";
import { parseIpv4, parseIpv6, parseSpfRecord } from "../../../../src/assessment/checks/spf/parser";
import recordPlugin from "../../../../src/assessment/checks/spf/record";
import { buildSpfLookupRemediation } from "../../../../src/assessment/checks/spf/remediation";
import secondaryLimitsPlugin, {
  exceedsSecondaryLimits,
} from "../../../../src/assessment/checks/spf/secondary-limits";
import type { DnsResponse, RecordType, Resolver } from "../../../../src/shared/resolver";
import { withWireTxt } from "../../../fixtures/dns/txt";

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

interface Fixture {
  readonly status?: number;
  readonly data?: readonly string[];
}

class FixtureResolver implements Resolver {
  readonly calls: string[] = [];

  constructor(private readonly fixtures: Readonly<Record<string, Fixture>>) {}

  query(name: string, type: RecordType): Promise<DnsResponse> {
    const normalizedName = name.toLowerCase().replace(/\.$/, "");
    const key = `${normalizedName}|${type}`;
    this.calls.push(key);
    const fixture = this.fixtures[key] ?? {};
    return Promise.resolve({
      transport: "json",
      resolver: "primary",
      message: {
        Status: fixture.status ?? 0,
        ...(fixture.data === undefined
          ? {}
          : {
              Answer: fixture.data.map((data) => ({
                name: `${normalizedName}.`,
                type: typeCodes[type],
                TTL: 300,
                data,
              })),
            }),
      },
    });
  }
}

function txt(...chunks: readonly string[]): string {
  return chunks.join("");
}

function context(
  fixtures: Readonly<Record<string, Fixture>>,
  overrides: Partial<SpfAssessmentContext> = {},
): SpfAssessmentContext {
  return {
    domain: "sender.test",
    resolver: new FixtureResolver(fixtures),
    ...overrides,
  };
}

const overlongSpfRecord = [
  "v=spf1",
  ...Array.from({ length: 32 }, (_, index) => `ip4:192.0.2.${index % 10}`),
  "-all",
].join(" ");

const txtDecodingCases = [
  { name: "a JSON single string", source: "v=spf1 -all", chunks: null, expectedState: "valid" },
  {
    name: "a wire single string",
    source: "v=spf1 -all",
    chunks: ["v=spf1 -all"],
    expectedState: "valid",
  },
  {
    name: "wire strings split within a CIDR",
    source: "v=spf1 ip4:192.0.2.0/24 -all",
    chunks: ["v=spf1 ip4:192.0.2.", "0/24 -all"],
    expectedState: "valid",
  },
  {
    name: "a wire record longer than 255 bytes split across strings",
    source: overlongSpfRecord,
    chunks: [overlongSpfRecord.slice(0, 255), overlongSpfRecord.slice(255)],
    expectedState: "valid",
  },
  {
    name: "malformed SPF grammar",
    source: "v=spf1 include",
    chunks: null,
    expectedState: "malformed",
  },
  {
    name: "literal surrounding quotes in JSON",
    source: '"v=spf1 -all"',
    chunks: null,
    expectedState: "absent",
  },
  {
    name: "literal surrounding quotes on wire",
    source: '"v=spf1 -all"',
    chunks: ['"v=spf1 -all"'],
    expectedState: "absent",
  },
  {
    name: "a literal BOM in JSON",
    source: "\uFEFFv=spf1 -all",
    chunks: null,
    expectedState: "absent",
  },
  {
    name: "a literal BOM on wire",
    source: "\uFEFFv=spf1 -all",
    chunks: ["\uFEFFv=spf1 -all"],
    expectedState: "absent",
  },
] as const;

describe("SPF record parsing and retrieval", () => {
  it("parses the complete mechanism, modifier, qualifier, CIDR and macro grammar", () => {
    const parsed = parseSpfRecord(
      "v=spf1 +include:_spf.sender.test a:mail.sender.test/24//64 mx//64 ptr:ptr.sender.test ip4:192.0.2.0/24 ip6:2001:db8::/48 exists:%{ir}._spf.%{d} ?all redirect=_spf2.sender.test exp=why.%{d} x-note=value",
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.mechanisms.map(({ kind }) => kind)).toEqual([
      "include",
      "a",
      "mx",
      "ptr",
      "ip4",
      "ip6",
      "exists",
      "all",
    ]);
    expect(parsed.record.modifiers.map(({ name }) => name)).toEqual(["redirect", "exp", "x-note"]);
    expect(parsed.record.hasMacro).toBe(true);
  });

  it("keeps an equals macro delimiter inside a mechanism term", () => {
    const parsed = parseSpfRecord("v=spf1 exists:%{ir=}._spf.sender.test -all");

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.mechanisms[0]).toMatchObject({
      kind: "exists",
      domainSpec: "%{ir=}._spf.sender.test",
    });
    expect(parsed.record.modifiers).toEqual([]);
  });

  it.each([
    "v=spf1 include",
    "v=spf1 ip4:192.0.2.999",
    "v=spf1 a/33",
    "v=spf1 redirect=one.test redirect=two.test",
    "v=spf1 exists:%{z}.example.test",
  ])("rejects malformed grammar: %s", (record) => {
    expect(parseSpfRecord(record).ok).toBe(false);
  });

  it.each([
    `v=spf1 a:${"a".repeat(64)}.sender.test -all`,
    "v=spf1 a:-mail.sender.test -all",
    "v=spf1 a:mail-.sender.test -all",
  ])("rejects an invalid non-terminal domain-spec label: %s", (record) => {
    expect(parseSpfRecord(record).ok).toBe(false);
  });

  it.each(txtDecodingCases)("decodes $name", async ({ source, chunks, expectedState }) => {
    const input = context({ "sender.test|TXT": { data: [source] } });
    const resolver =
      chunks === null ? input.resolver : withWireTxt(input.resolver, "sender.test", chunks);
    const analysis = await analyzeSpf({ ...input, resolver });

    expect(analysis.recordState).toBe(expectedState);
    expect(analysis.root?.record?.source).toBe(expectedState === "valid" ? source : undefined);
  });

  it("keeps the overlong fixture split into DNS character-strings", () => {
    expect(overlongSpfRecord.length).toBeGreaterThan(255);
  });

  it("distinguishes absent, malformed, duplicate and legacy records", async () => {
    const [absent, malformed, duplicate, legacy] = await Promise.all([
      analyzeSpf(context({})),
      analyzeSpf(context({ "sender.test|TXT": { data: [txt("v=spf1 include")] } })),
      analyzeSpf(
        context({
          "sender.test|TXT": {
            data: [txt("v=spf1 -all"), txt("v=spf1 ip4:192.0.2.1 -all")],
          },
        }),
      ),
      analyzeSpf(
        context({
          "sender.test|SPF": { data: [txt("v=spf1 -all")] },
        }),
      ),
    ]);

    expect(absent.recordState).toBe("absent");
    expect(malformed.recordState).toBe("malformed");
    expect(duplicate.recordState).toBe("multiple");
    expect(legacy.legacySpfRr).toBe(true);
    expect(legacy.recordState).toBe("absent");
  });
});

describe("SPF recursive lookup analysis", () => {
  it("counts exactly the RFC lookup terms and excludes all, IP literals, and exp", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [
            txt(
              "v=spf1 include:include.test a mx ptr exists:exists.test ip4:192.0.2.1 ip6:2001:db8::1 exp=why.sender.test redirect=redirect.test",
            ),
          ],
        },
        "include.test|TXT": { data: [txt("v=spf1 -all")] },
        "redirect.test|TXT": { data: [txt("v=spf1 -all")] },
      }),
    );

    expect(analysis.lookupCount).toBe(6);
    expect(analysis.root?.terms.filter(({ lookup }) => lookup).map(({ kind }) => kind)).toEqual([
      "include",
      "a",
      "mx",
      "ptr",
      "exists",
      "redirect",
    ]);
  });

  it.each([10, 11])("uses one global lookup budget for %i terms", async (count) => {
    const terms = Array.from(
      { length: count },
      (_, index) => `a:host${String(index + 1)}.sender.test`,
    ).join(" ");
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": { data: [txt(`v=spf1 ${terms} -all`)] },
      }),
    );

    expect(analysis.lookupCount).toBe(count);
    expect(analysis.lookupLimitExceeded).toBe(count === 11);
  });

  it("shares the counter through nested includes and exposes the tree", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 include:one.test -all")],
        },
        "one.test|TXT": { data: [txt("v=spf1 include:two.test -all")] },
        "two.test|TXT": { data: [txt("v=spf1 a:mail.two.test -all")] },
        "mail.two.test|A": { data: ["192.0.2.10"] },
      }),
    );

    expect(analysis.lookupCount).toBe(3);
    expect(analysis.root?.terms[0]?.child?.domain).toBe("one.test");
    expect(analysis.root?.terms[0]?.child?.terms[0]?.child?.domain).toBe("two.test");
  });

  it("follows redirect only when no all mechanism makes it unreachable", async () => {
    const redirected = await analyzeSpf(
      context({
        "sender.test|TXT": { data: [txt("v=spf1 redirect=target.test")] },
        "target.test|TXT": { data: [txt("v=spf1 a -all")] },
      }),
    );
    const ignored = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 -all redirect=target.test")],
        },
        "target.test|TXT": { data: [txt("v=spf1 a -all")] },
      }),
    );

    expect(redirected.lookupCount).toBe(2);
    expect(redirected.root?.terms.at(-1)?.child?.domain).toBe("target.test");
    expect(redirected.policyStrength).toBe("fail");
    expect(ignored.lookupCount).toBe(0);
    expect(ignored.root?.terms.at(-1)?.outcome).toBe("ignored");
  });

  it("bounds recursive cycles as a permanent analysis error", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 include:one.test -all")],
        },
        "one.test|TXT": {
          data: [txt("v=spf1 include:sender.test -all")],
        },
      }),
    );

    expect(analysis.recursionLoop).toBe(true);
    expect(analysis.lookupCount).toBe(2);
  });

  it("flags ptr as deprecated even when the global budget stops before it", async () => {
    const expensive = Array.from(
      { length: 10 },
      (_, index) => `a:host${String(index)}.sender.test`,
    ).join(" ");
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": { data: [txt(`v=spf1 ${expensive} ptr -all`)] },
      }),
    );

    expect(analysis.lookupLimitExceeded).toBe(true);
    expect(analysis.ptrDeprecated).toBe(true);
    expect(analysis.ptrAddressLimitStatus).toBe("not-assessable");
  });
});

describe("SPF secondary limits and policy strength", () => {
  it.each([
    { addressCount: 9, expectedStatus: "within-limit" },
    { addressCount: 10, expectedStatus: "within-limit" },
    { addressCount: 11, expectedStatus: "exceeded" },
  ] as const)(
    "checks a ptr mechanism with $addressCount address queries against its own limit",
    async ({ addressCount, expectedStatus }) => {
      const ptrHostnames = Array.from(
        { length: addressCount },
        (_, index) => `host${String(index)}.sender.test.`,
      );
      const resolver = new FixtureResolver({
        "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
        "1.2.0.192.in-addr.arpa|PTR": { data: ptrHostnames },
      });

      const analysis = await analyzeSpf({
        domain: "sender.test",
        resolver,
        observedSourceIps: ["192.0.2.1"],
      });

      expect(analysis.ptrAddressLimitStatus).toBe(expectedStatus);
      expect(resolver.calls).toContain("1.2.0.192.in-addr.arpa|PTR");
      expect(resolver.calls.some((call) => /\|(A|AAAA)$/.test(call))).toBe(false);
    },
  );

  it("uses the IPv6 reverse name without issuing discarded forward queries", async () => {
    const reverseName = "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa";
    const resolver = new FixtureResolver({
      "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
      [`${reverseName}|PTR`]: { data: ["mail.sender.test."] },
    });

    const analysis = await analyzeSpf({
      domain: "sender.test",
      resolver,
      observedSourceIps: ["2001:db8::1"],
    });

    expect(analysis.ptrAddressLimitStatus).toBe("within-limit");
    expect(resolver.calls).toContain(`${reverseName}|PTR`);
    expect(resolver.calls).not.toContain("mail.sender.test|AAAA");
  });

  it.each([
    { addressCount: 9, exceeded: false, expectedQueries: 18 },
    { addressCount: 10, exceeded: false, expectedQueries: 20 },
    { addressCount: 11, exceeded: true, expectedQueries: 0 },
  ])(
    "checks an mx mechanism with $addressCount address targets against its own limit",
    async ({ addressCount, exceeded, expectedQueries }) => {
      const mxRecords = Array.from(
        { length: addressCount },
        (_, index) => `${String(index)} mx${String(index)}.sender.test.`,
      );
      const resolver = new FixtureResolver({
        "sender.test|TXT": { data: [txt("v=spf1 mx ptr -all")] },
        "sender.test|MX": { data: mxRecords },
      });
      const analysis = await analyzeSpf({ domain: "sender.test", resolver });

      expect(analysis.mxAddressLimitExceeded).toBe(exceeded);
      expect(analysis.ptrAddressLimitStatus).toBe("not-assessable");
      expect(analysis.ptrDeprecated).toBe(true);
      expect(
        resolver.calls.filter((call) => /^mx\d+\.sender\.test\|(A|AAAA)$/.test(call)),
      ).toHaveLength(expectedQueries);
    },
  );

  it("applies the mx address-query limit independently to each mechanism", async () => {
    const mxRecords = Array.from(
      { length: 6 },
      (_, index) => `${String(index)} mx${String(index)}.sender.test.`,
    );
    const resolver = new FixtureResolver({
      "sender.test|TXT": {
        data: [txt("v=spf1 mx:one.sender.test mx:two.sender.test -all")],
      },
      "one.sender.test|MX": { data: mxRecords },
      "two.sender.test|MX": { data: mxRecords },
    });

    const analysis = await analyzeSpf({ domain: "sender.test", resolver });

    expect(analysis.mxAddressLimitExceeded).toBe(false);
    expect(
      resolver.calls.filter((call) => /^mx\d+\.sender\.test\|(A|AAAA)$/.test(call)),
    ).toHaveLength(24);
  });

  it("memoizes ptr cardinality across repeated ptr mechanisms", async () => {
    const ptrHostnames = Array.from(
      { length: 6 },
      (_, index) => `host${String(index)}.sender.test.`,
    );
    const resolver = new FixtureResolver({
      "sender.test|TXT": {
        data: [txt("v=spf1 ptr:one.sender.test ptr:two.sender.test -all")],
      },
      "1.2.0.192.in-addr.arpa|PTR": { data: ptrHostnames },
    });

    const analysis = await analyzeSpf({
      domain: "sender.test",
      resolver,
      observedSourceIps: ["192.0.2.1"],
    });

    expect(analysis.ptrAddressLimitStatus).toBe("within-limit");
    expect(resolver.calls.filter((call) => call.endsWith("|PTR"))).toEqual([
      "1.2.0.192.in-addr.arpa|PTR",
    ]);
  });

  it("keeps exceeded evidence when a later observed source is inconclusive", async () => {
    const ptrHostnames = Array.from(
      { length: 11 },
      (_, index) => `host${String(index)}.sender.test.`,
    );
    const resolver = new FixtureResolver({
      "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
      "1.2.0.192.in-addr.arpa|PTR": { data: ptrHostnames },
    });

    const analysis = await analyzeSpf({
      domain: "sender.test",
      resolver,
      observedSourceIps: ["192.0.2.1", "not-an-address"],
    });

    expect(analysis.ptrAddressLimitStatus).toBe("exceeded");
  });

  it("rejects hostile PTR values before they can become resolver names", async () => {
    const resolver = new FixtureResolver({
      "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
      "1.2.0.192.in-addr.arpa|PTR": {
        data: ["valid.sender.test.", "bad_name.sender.test.", "-bad.test."],
      },
    });

    const analysis = await analyzeSpf({
      domain: "sender.test",
      resolver,
      observedSourceIps: ["192.0.2.1"],
    });

    expect(analysis.ptrAddressLimitStatus).toBe("within-limit");
    expect(resolver.calls).toEqual([
      "sender.test|TXT",
      "sender.test|SPF",
      "1.2.0.192.in-addr.arpa|PTR",
    ]);
  });

  it("bounds source evidence and refuses to claim a complete result after truncation", async () => {
    const observedSourceIps = Array.from(
      { length: 21 },
      (_, index) => `192.0.2.${String(index + 1)}`,
    );
    const resolver = new FixtureResolver({
      "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
    });

    const analysis = await analyzeSpf({
      domain: "sender.test",
      resolver,
      observedSourceIps,
    });

    expect(analysis.ptrAddressLimitStatus).toBe("not-assessable");
    expect(resolver.calls.filter((call) => call.endsWith("|PTR"))).toHaveLength(20);
  });

  it("does not classify ptr > 10 as a critical secondary-limit permerror per RFC 7208 section 5.5", () => {
    expect(
      exceedsSecondaryLimits({
        mxAddressLimitExceeded: false,
        ptrAddressLimitStatus: "exceeded",
        voidLookupLimitExceeded: false,
      }),
    ).toBe(false);
    expect(
      exceedsSecondaryLimits({
        mxAddressLimitExceeded: false,
        ptrAddressLimitStatus: "not-assessable",
        voidLookupLimitExceeded: false,
      }),
    ).toBe(false);
  });

  it("fails broken or dangling include and redirect targets per RFC 7208 sections 5.2 and 6.1", async () => {
    const includeFinding = await recordPlugin.check.run(
      context({
        "sender.test|TXT": { data: [txt("v=spf1 include:missing.example.invalid -all")] },
      }),
    );
    expect(includeFinding.status).toBe("fail");
    expect(includeFinding.detail).toContain("missing.example.invalid");

    const redirectFinding = await recordPlugin.check.run(
      context({
        "sender.test|TXT": { data: [txt("v=spf1 redirect=broken.example.invalid")] },
        "broken.example.invalid|TXT": { data: [txt("v=spf1 notamech -all")] },
      }),
    );
    expect(redirectFinding.status).toBe("fail");
    expect(redirectFinding.detail).toContain("broken.example.invalid");
  });

  it("skips root-label A/AAAA lookups when mx evaluates a RFC 7505 Null MX record", async () => {
    const resolver = new FixtureResolver({
      "sender.test|TXT": { data: [txt("v=spf1 mx -all")] },
      "sender.test|MX": { data: ["0 ."] },
    });
    const analysis = await analyzeSpf({ domain: "sender.test", resolver });
    expect(analysis.recordState).toBe("valid");
    expect(resolver.calls.filter((call) => call === "|A" || call === "|AAAA")).toEqual([]);
  });

  it("validates macro domain-spec endings per RFC 7208 section 7.1", () => {
    expect(parseSpfRecord("v=spf1 include:%{i}._ip.example.invalid -all").ok).toBe(true);
    expect(parseSpfRecord("v=spf1 include:%{d} -all").ok).toBe(true);
    expect(parseSpfRecord("v=spf1 include:%{i}bad -all").ok).toBe(false);
    expect(parseSpfRecord("v=spf1 include:%{i}.123 -all").ok).toBe(false);
  });

  it("counts void terms globally and exceeds the recommended default at three", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 a:one.test a:two.test exists:three.test -all")],
        },
      }),
    );

    expect(analysis.voidLookupCount).toBe(3);
    expect(analysis.voidLookupLimitExceeded).toBe(true);
  });

  it.each([
    ["+all", "critical"],
    ["?all", "gap"],
    [undefined, "gap"],
    ["~all", "softfail"],
    ["-all", "fail"],
  ] as const)("classifies %s policy as %s", async (all, expected) => {
    const suffix = all ?? "ip4:192.0.2.1";
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": { data: [txt(`v=spf1 ${suffix}`)] },
      }),
    );

    expect(analysis.policyStrength).toBe(expected);
  });
});

describe("SPF authorization-space analysis", () => {
  it("unions the full tree without double-counting overlapping prefixes", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.0/24 ip4:192.0.2.0/25 include:child.test -all")],
        },
        "child.test|TXT": {
          data: [txt("v=spf1 ip4:198.51.100.0/24 -all")],
        },
      }),
    );

    expect(analysis.authorizedIpv4Addresses).toBe("512");
    expect(analysis.authorizedIpv6Addresses).toBe("0");
  });

  it("flags /8-scale prefixes with the threshold and count explained", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [txt("v=spf1 ip4:10.0.0.0/8 ip6:2001:db8::/32 -all")],
        },
      }),
    );

    expect(analysis.overBroadPrefixes.map(({ source }) => source)).toEqual([
      "ip4:10.0.0.0/8",
      "ip6:2001:db8::/32",
    ]);
  });

  it("reports IP-macro authorization as dynamic and non-enumerable", async () => {
    const resolver = new FixtureResolver({
      "sender.test|TXT": {
        data: [txt("v=spf1 exists:%{ir}._spf.%{d} -all")],
      },
    });
    const analysis = await analyzeSpf({ domain: "sender.test", resolver });

    expect(analysis.dynamicAuthorization).toBe(true);
    expect(analysis.hasMacro).toBe(true);
    expect(analysis.nonEnumerableTerms).toContain("exists:%{ir}._spf.%{d}");
    expect(resolver.calls).not.toContain("%{ir}._spf.%{d}|A");
  });

  it("detects likely flattened records and records the staleness risk", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [
            txt(
              "v=spf1 ip4:192.0.2.1 ip4:192.0.2.2 ip4:192.0.2.3 ip4:192.0.2.4 ip4:192.0.2.5 -all",
            ),
          ],
        },
      }),
    );

    expect(analysis.likelyFlattened).toBe(true);
    expect(analysis.flatteningDetail).toContain("stale");
  });
});

describe("SPF lookup-budget remediation", () => {
  it("projects a nested include and redirect tree into an attributable, stale flattening proposal", async () => {
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [
            txt(
              "v=spf1 include:transactional.sender.test include:marketing.sender.test include:saas.sender.test redirect=baseline.sender.test",
            ),
          ],
        },
        "transactional.sender.test|TXT": {
          data: [
            txt("v=spf1 include:relay.transactional.test include:platform.transactional.test -all"),
          ],
        },
        "marketing.sender.test|TXT": {
          data: [txt("v=spf1 include:bounce.marketing.test include:delivery.marketing.test -all")],
        },
        "saas.sender.test|TXT": {
          data: [txt("v=spf1 include:automation.saas.test include:billing.saas.test -all")],
        },
        "baseline.sender.test|TXT": {
          data: [txt("v=spf1 include:legacy.baseline.test -all")],
        },
        "relay.transactional.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.10 -all")],
        },
        "platform.transactional.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.11 -all")],
        },
        "bounce.marketing.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.12 -all")],
        },
        "delivery.marketing.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.13 -all")],
        },
        "automation.saas.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.14 -all")],
        },
        "billing.saas.test|TXT": { data: [txt("v=spf1 ip4:192.0.2.15 -all")] },
        "legacy.baseline.test|TXT": {
          data: [txt("v=spf1 ip4:192.0.2.16 -all")],
        },
      }),
    );

    const remediation = buildSpfLookupRemediation(analysis);

    expect(analysis.lookupCount).toBe(11);
    expect(remediation.lookupCostAttribution).toEqual([
      {
        term: "include:transactional.sender.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 2,
        totalLookupTerms: 3,
      },
      {
        term: "include:marketing.sender.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 2,
        totalLookupTerms: 3,
      },
      {
        term: "include:saas.sender.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 2,
        totalLookupTerms: 3,
      },
      {
        term: "redirect=baseline.sender.test",
        kind: "redirect",
        directLookupTerms: 1,
        descendantLookupTerms: 1,
        totalLookupTerms: 2,
      },
      {
        term: "include:relay.transactional.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:platform.transactional.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:bounce.marketing.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:delivery.marketing.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:automation.saas.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:billing.saas.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
      {
        term: "include:legacy.baseline.test",
        kind: "include",
        directLookupTerms: 1,
        descendantLookupTerms: 0,
        totalLookupTerms: 1,
      },
    ]);
    expect(remediation.proposal).toMatchObject({
      record:
        "v=spf1 ip4:192.0.2.10 ip4:192.0.2.11 ip4:192.0.2.12 ip4:192.0.2.13 ip4:192.0.2.14 ip4:192.0.2.15 -all",
      lookupTerms: 0,
      safeToPublish: false,
      droppedObservedSourceIps: [],
      frozenInfrastructureOwners: [
        "transactional.sender.test",
        "marketing.sender.test",
        "saas.sender.test",
        "baseline.sender.test",
      ],
    });
    expect(remediation.proposal.changes).toContain(
      "Replace the reachable include and redirect policy tree with its currently resolved literal address space.",
    );
    expect(remediation.proposal.changes).toContain(
      "Remove redirect=baseline.sender.test, which currently consumes 2 lookup terms including descendants.",
    );
    expect(remediation.proposal.stoppedAuthorization).toContain(
      "Future address-space changes under transactional.sender.test stop being authorised until this record is refreshed.",
    );
    expect(remediation.proposal.stoppedAuthorization).toContain(
      "Authorization supplied by include:legacy.baseline.test was not enumerated after the lookup budget was exceeded and is absent from this draft.",
    );
    expect(remediation.proposal.stalenessRisk).toContain("frozen");
  });

  it("refuses a safe label when a report-observed active source is outside the proposal", async () => {
    const analysis = await analyzeSpf(
      context(
        {
          "sender.test|TXT": {
            data: [
              txt(
                "v=spf1 include:one.sender.test include:two.sender.test include:three.sender.test include:four.sender.test include:five.sender.test include:six.sender.test include:seven.sender.test include:eight.sender.test include:nine.sender.test include:ten.sender.test include:eleven.sender.test -all",
              ),
            ],
          },
          ...Object.fromEntries(
            Array.from({ length: 11 }, (_, index) => [
              `${
                [
                  "one",
                  "two",
                  "three",
                  "four",
                  "five",
                  "six",
                  "seven",
                  "eight",
                  "nine",
                  "ten",
                  "eleven",
                ][index]
              }.sender.test|TXT`,
              { data: [txt(`v=spf1 ip4:192.0.2.${String(index + 1)} -all`)] },
            ]),
          ),
        },
        { observedSourceIps: ["203.0.113.99"] },
      ),
    );

    const remediation = buildSpfLookupRemediation(analysis);

    expect(remediation.proposal.safeToPublish).toBe(false);
    expect(remediation.proposal.droppedObservedSourceIps).toEqual(["203.0.113.99"]);
    expect(remediation.proposal.safetyReasons).toContain(
      "Observed active source 203.0.113.99 is not retained by the proposed record.",
    );
  });

  it("does not describe frozen or stopped authorization when no record can be proposed", async () => {
    const names = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
    const analysis = await analyzeSpf(
      context({
        "sender.test|TXT": {
          data: [
            txt(
              `v=spf1 exists:%{i}.auth.sender.test ${names.map((name) => `include:${name}.sender.test`).join(" ")} -all`,
            ),
          ],
        },
        ...Object.fromEntries(
          names.map((name, index) => [
            `${name}.sender.test|TXT`,
            { data: [txt(`v=spf1 ip4:192.0.2.${String(index + 1)} -all`)] },
          ]),
        ),
      }),
    );

    const remediation = buildSpfLookupRemediation(analysis);

    expect(analysis.lookupLimitExceeded).toBe(true);
    expect(remediation.proposal.record).toBeNull();
    expect(remediation.proposal.frozenInfrastructureOwners).toEqual([]);
    expect(remediation.proposal.stoppedAuthorization).toEqual([]);
    expect(remediation.proposal.stalenessRisk).toBeNull();
    expect(remediation.proposal.safetyReasons).toContain(
      "Cannot prove a complete literal replacement while these terms remain non-enumerable: exists:%{i}.auth.sender.test.",
    );
  });

  it("exposes remediation when the resolver returns the root SPF record unquoted", async () => {
    const names = [
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
    ];
    const assessmentContext = context({
      "sender.test|TXT": {
        data: [`v=spf1 ${names.map((name) => `include:${name}.sender.test`).join(" ")} -all`],
      },
      ...Object.fromEntries(
        names.map((name, index) => [
          `${name}.sender.test|TXT`,
          { data: [txt(`v=spf1 ip4:192.0.2.${String(index + 1)} -all`)] },
        ]),
      ),
    });
    const recordFinding = await recordPlugin.check.run(assessmentContext);
    const finding = await lookupCountPlugin.check.run(assessmentContext);

    expect(recordFinding.status).toBe("pass");
    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("Lookup-cost attribution:");
    expect(finding.detail).toContain("Review-only remediation:");
    expect(finding.detail).toContain("DNS lookup budget: 11 / 10 terms.");
    expect(finding.detail).toContain("Draft lookup terms: 0.");
    expect(finding.detail).toContain("not safe to publish automatically");
    expect(finding.detail).toContain(
      "include:one.sender.test: 1 lookup term (1 direct + 0 descendants).",
    );
    expect(finding.detail).not.toContain("Global lookup tree:");
    expect(finding.detail).not.toContain('{"');
  });
});

describe("SPF check plugins", () => {
  it.each([
    [recordPlugin, "spf-record", []],
    [lookupCountPlugin, "spf-lookup-count", ["spf-record"]],
    [secondaryLimitsPlugin, "spf-policy-strength", ["spf-record"]],
    [addressSpacePlugin, "spf-address-space", ["spf-record", "spf-lookup-count"]],
  ] as const)("exports %s through defineCheck", (plugin, expectedId, prerequisites) => {
    expect(plugin.check.id).toBe(expectedId);
    expect(plugin.prerequisites).toEqual(prerequisites);
    expect(Object.isFrozen(plugin)).toBe(true);
  });

  it("returns skipped rather than pass for an unusable context", async () => {
    await expect(recordPlugin.check.run({})).resolves.toMatchObject({
      checkId: "spf-record",
      status: "skipped",
    });
  });

  it("reports policy strength and the display-name spoofing boundary honestly", async () => {
    const finding = await secondaryLimitsPlugin.check.run(
      context({
        "sender.test|TXT": { data: [txt("v=spf1 -all")] },
      }),
    );

    expect(finding.status).toBe("info");
    expect(finding.detail).toContain("display-name spoofing");
  });

  it("reports an observed ptr address-limit breach as a deprecation warning rather than a permerror failure", async () => {
    const ptrHostnames = Array.from(
      { length: 11 },
      (_, index) => `host${String(index)}.sender.test.`,
    );
    const finding = await secondaryLimitsPlugin.check.run(
      context(
        {
          "sender.test|TXT": { data: [txt("v=spf1 ptr -all")] },
          "1.2.0.192.in-addr.arpa|PTR": { data: ptrHostnames },
        },
        { observedSourceIps: ["192.0.2.1"] },
      ),
    );

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("ptr address limit status=exceeded");
  });
});

const spfQualifierArb = fc.constantFrom("", "+", "-", "?", "~");
const spfLabelArb = fc.stringMatching(/^[a-z0-9]{1,7}$/);
const spfDomainArb = fc.tuple(spfLabelArb, spfLabelArb).map(([a, b]) => `${a}.${b}.example.test`);
const spfIpv4Arb = fc
  .tuple(
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .map(([a, b, c, d]) => `${String(a)}.${String(b)}.${String(c)}.${String(d)}`);
const spfIpv6Arb = fc
  .array(
    fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16)),
    { minLength: 8, maxLength: 8 },
  )
  .map((groups) => groups.join(":"));

const spfMechanismSpecArb = fc.oneof(
  fc.tuple(spfQualifierArb).map(([q]) => ({ term: `${q}all`, kind: "all", q, macro: false })),
  fc
    .tuple(spfQualifierArb, spfDomainArb)
    .map(([q, d]) => ({ term: `${q}include:${d}`, kind: "include", q, macro: false })),
  fc
    .tuple(
      spfQualifierArb,
      fc.option(spfDomainArb, { nil: undefined }),
      fc.option(fc.integer({ min: 0, max: 32 }), { nil: undefined }),
      fc.option(fc.integer({ min: 0, max: 128 }), { nil: undefined }),
    )
    .map(([q, d, c4, c6]) => ({
      term: `${q}a${d ? `:${d}` : ""}${c4 !== undefined ? `/${String(c4)}` : ""}${c6 !== undefined ? `//${String(c6)}` : ""}`,
      kind: "a",
      q,
      macro: false,
    })),
  fc
    .tuple(
      spfQualifierArb,
      fc.option(spfDomainArb, { nil: undefined }),
      fc.option(fc.integer({ min: 0, max: 32 }), { nil: undefined }),
    )
    .map(([q, d, c4]) => ({
      term: `${q}mx${d ? `:${d}` : ""}${c4 !== undefined ? `/${String(c4)}` : ""}`,
      kind: "mx",
      q,
      macro: false,
    })),
  fc
    .tuple(spfQualifierArb, fc.option(spfDomainArb, { nil: undefined }))
    .map(([q, d]) => ({ term: `${q}ptr${d ? `:${d}` : ""}`, kind: "ptr", q, macro: false })),
  fc
    .tuple(
      spfQualifierArb,
      spfIpv4Arb,
      fc.option(fc.integer({ min: 0, max: 32 }), { nil: undefined }),
    )
    .map(([q, ip, c4]) => ({
      term: `${q}ip4:${ip}${c4 !== undefined ? `/${String(c4)}` : ""}`,
      kind: "ip4",
      q,
      macro: false,
    })),
  fc
    .tuple(
      spfQualifierArb,
      spfIpv6Arb,
      fc.option(fc.integer({ min: 0, max: 128 }), { nil: undefined }),
    )
    .map(([q, ip, c6]) => ({
      term: `${q}ip6:${ip}${c6 !== undefined ? `/${String(c6)}` : ""}`,
      kind: "ip6",
      q,
      macro: false,
    })),
  fc
    .tuple(spfQualifierArb, fc.constantFrom("s", "l", "d", "i", "h"), spfDomainArb)
    .map(([q, m, d]) => ({
      term: `${q}exists:%{${m}}.${d}`,
      kind: "exists",
      q,
      macro: true,
    })),
);

describe("SPF parser properties", () => {
  it("parses arbitrary valid mechanism, qualifier, CIDR, macro, and modifier combinations", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("v=spf1", "V=SPF1"),
        fc.array(spfMechanismSpecArb, { maxLength: 6 }),
        fc.option(spfDomainArb, { nil: undefined }),
        fc.option(spfDomainArb, { nil: undefined }),
        fc.constantFrom(" ", "  "),
        (version, mechs, redirect, exp, sep) => {
          const mods: string[] = [];
          if (redirect !== undefined) mods.push(`redirect=${redirect}`);
          if (exp !== undefined) mods.push(`exp=${exp}`);
          const terms = [...mechs.map((m) => m.term), ...mods];
          const source = terms.length === 0 ? version : `${version}${sep}${terms.join(sep)}`;
          const parsed = parseSpfRecord(source);

          expect(parsed.ok).toBe(true);
          if (!parsed.ok) return;
          expect(parsed.record.mechanisms.map((m) => m.kind)).toEqual(mechs.map((m) => m.kind));
          expect(parsed.record.mechanisms.map((m) => m.qualifier)).toEqual(
            mechs.map((m) => (m.q === "" ? "+" : m.q)),
          );
          expect(parsed.record.modifiers.length).toBe(mods.length);
          expect(parsed.record.hasMacro).toBe(mechs.some((m) => m.macro));
        },
      ),
      { numRuns: 40 },
    );
  });

  it("validates IPv4 and IPv6 literals consistently and rejects invalid octets, prefixes, or colons", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        (a, b, c, d) => {
          const literal = `${String(a)}.${String(b)}.${String(c)}.${String(d)}`;
          const expected = ((a * 256 + b) * 256 + c) * 256 + d;
          expect(parseIpv4(literal)).toBe(expected);
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(spfIpv6Arb, (v6) => {
        expect(parseIpv6(v6)).toBe(true);
        expect(parseIpv6(`${v6}:::1`)).toBe(false);
      }),
      { numRuns: 30 },
    );
  });

  it("rejects non-ASCII, tab separators, duplicate redirect/exp, and never throws on arbitrary input", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("v=spf1\t-all"),
          fc.constant("v=spf1 a:\u0007.example.test -all"),
          fc.integer({ min: 256, max: 999 }).map((o) => `v=spf1 ip4:192.0.2.${String(o)} -all`),
          fc.integer({ min: 33, max: 99 }).map((c) => `v=spf1 ip4:192.0.2.0/${String(c)} -all`),
          fc.constantFrom("c", "r", "t").map((m) => `v=spf1 a:%{${m}}.example.test -all`),
          spfDomainArb.map((d) => `v=spf1 redirect=${d} redirect=${d}`),
          spfDomainArb.map((d) => `v=spf1 exp=${d} exp=${d}`),
        ),
        (bad) => {
          expect(parseSpfRecord(bad).ok).toBe(false);
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(fc.string(), (arbitrary) => {
        const parsed = parseSpfRecord(arbitrary);
        expect(typeof parsed.ok).toBe("boolean");
      }),
      { numRuns: 40 },
    );
  });
});
