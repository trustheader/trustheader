import { describe, expect, it } from "vitest";
import addressSpacePlugin from "../../src/assessment/checks/spf/address-space";
import lookupCountPlugin from "../../src/assessment/checks/spf/lookup-count";
import recordPlugin from "../../src/assessment/checks/spf/record";
import secondaryLimitsPlugin from "../../src/assessment/checks/spf/secondary-limits";
import { assessmentRegistry } from "../../src/assessment/index";
import { createAssessmentOrchestrator } from "../../src/assessment/orchestrator";
import { createCheckRegistry } from "../../src/assessment/registry";
import type { DnsResponse, RecordType, ResolveOpts, Resolver } from "../../src/shared/resolver";

const TYPE_CODES: Readonly<Record<RecordType, number>> = {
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

interface DnsFixture {
  readonly status?: number;
  readonly data?: readonly string[];
}

function emptyWireResponse(): ArrayBuffer {
  const buffer = new ArrayBuffer(12);
  const view = new DataView(buffer);
  view.setUint16(2, 0x8180);
  return buffer;
}

function createCountingResolver(initialFixtures: Readonly<Record<string, DnsFixture>>): {
  fixtures: Record<string, DnsFixture>;
  counts: Map<string, number>;
  resolver: Resolver;
} {
  const fixtures: Record<string, DnsFixture> = { ...initialFixtures };
  const counts = new Map<string, number>();

  const resolver: Resolver = {
    query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse> {
      const normalizedName = name.toLowerCase().replace(/\.$/, "");
      const key = `${normalizedName}|${type}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (opts?.transport === "wire") {
        return Promise.resolve({
          transport: "wire",
          resolver: opts.resolver ?? "primary",
          message: emptyWireResponse(),
        });
      }
      const fixture = fixtures[key] ?? {};
      return Promise.resolve({
        transport: "json",
        resolver: opts?.resolver ?? "primary",
        message: {
          Status: fixture.status ?? 0,
          ...(fixture.data === undefined
            ? {}
            : {
                Answer: fixture.data.map((data) => ({
                  name: `${normalizedName}.`,
                  type: TYPE_CODES[type],
                  TTL: 300,
                  data,
                })),
              }),
        },
      });
    },
  };

  return { fixtures, counts, resolver };
}

const stubFetcher: typeof fetch = () => Promise.resolve(new Response("Not found", { status: 404 }));

function spfOnlyRegistry() {
  return createCheckRegistry({
    "./checks/spf/address-space": { default: addressSpacePlugin },
    "./checks/spf/lookup-count": { default: lookupCountPlugin },
    "./checks/spf/record": { default: recordPlugin },
    "./checks/spf/secondary-limits": { default: secondaryLimitsPlugin },
  });
}

describe("SPF analysis sharing within an assessment run", () => {
  it("runs the SPF DNS tree walk once across all 4 SPF checks in a full orchestrator run", async () => {
    const { counts, resolver } = createCountingResolver({
      "sender.test|TXT": {
        data: ["v=spf1 include:_spf.alpha.sender.test a:mailer.sender.test -all"],
      },
      "_spf.alpha.sender.test|TXT": {
        data: ["v=spf1 include:_spf.beta.sender.test -all"],
      },
      "_spf.beta.sender.test|TXT": {
        data: ["v=spf1 ip4:192.0.2.0/24 -all"],
      },
      "mailer.sender.test|A": {
        data: ["198.51.100.10"],
      },
    });

    const orchestrator = createAssessmentOrchestrator(assessmentRegistry);
    const result = await orchestrator.runOnDemand({
      domain: "sender.test",
      resolver,
      fetcher: stubFetcher,
    });

    expect(result.completeness).toBe("complete");
    expect(result.findings.map(({ checkId }) => checkId)).toEqual(
      assessmentRegistry.checks.map(({ id }) => id),
    );

    const spfFindings = result.findings.filter(({ checkId }) => checkId.startsWith("spf-"));
    expect(spfFindings).toMatchObject([
      {
        checkId: "spf-record",
        status: "pass",
        observed: "One valid SPF TXT record",
      },
      {
        checkId: "spf-lookup-count",
        status: "pass",
        observed: "3 lookup terms",
      },
      {
        checkId: "spf-address-space",
        status: "pass",
        observed: "257 IPv4 and 0 IPv6 addresses statically enumerable",
      },
      {
        checkId: "spf-policy-strength",
        status: "info",
        observed: "-all",
      },
    ]);

    for (const key of [
      "sender.test|SPF",
      "_spf.alpha.sender.test|TXT",
      "_spf.alpha.sender.test|SPF",
      "_spf.beta.sender.test|TXT",
      "_spf.beta.sender.test|SPF",
      "mailer.sender.test|A",
      "mailer.sender.test|AAAA",
    ]) {
      expect(counts.get(key), `expected ${key} to be queried once`).toBe(1);
    }
  });

  it("preserves identical findings and order across all 4 SPF checks while querying once per run", async () => {
    const fixtures: Record<string, DnsFixture> = {
      "sender.test|TXT": {
        data: ["v=spf1 include:_spf.partner.test -all"],
      },
      "_spf.partner.test|TXT": {
        data: ["v=spf1 ip4:198.51.100.0/24 -all"],
      },
    };
    const registry = spfOnlyRegistry();

    const standaloneResolver = createCountingResolver(fixtures).resolver;
    const standaloneCtx = { domain: "sender.test", resolver: standaloneResolver };
    const expectedFindings = [
      await recordPlugin.check.run(standaloneCtx),
      await lookupCountPlugin.check.run(standaloneCtx),
      await addressSpacePlugin.check.run(standaloneCtx),
      await secondaryLimitsPlugin.check.run(standaloneCtx),
    ];

    const shared = createCountingResolver(fixtures);
    const runCtx = { domain: "sender.test", resolver: shared.resolver };
    const runFindings = await registry.run(runCtx);

    expect(runFindings).toEqual(expectedFindings);
    expect(shared.counts.get("sender.test|TXT")).toBe(1);
    expect(shared.counts.get("sender.test|SPF")).toBe(1);
    expect(shared.counts.get("_spf.partner.test|TXT")).toBe(1);
    expect(shared.counts.get("_spf.partner.test|SPF")).toBe(1);

    // Reusing the same context object for a second assessment run must re-read DNS.
    shared.fixtures["_spf.partner.test|TXT"] = {
      data: ["v=spf1 ip4:198.51.100.0/25 -all"],
    };
    const secondRunFindings = await registry.run(runCtx);

    expect(secondRunFindings.find(({ checkId }) => checkId === "spf-address-space")).toMatchObject({
      status: "pass",
      observed: "128 IPv4 and 0 IPv6 addresses statically enumerable",
    });
    expect(shared.counts.get("sender.test|TXT")).toBe(2);
    expect(shared.counts.get("sender.test|SPF")).toBe(2);
    expect(shared.counts.get("_spf.partner.test|TXT")).toBe(2);
    expect(shared.counts.get("_spf.partner.test|SPF")).toBe(2);
  });

  it("shares absent SPF results across dependent checks in a single run", async () => {
    const { counts, resolver } = createCountingResolver({});
    const findings = await spfOnlyRegistry().run({ domain: "absent.test", resolver });

    expect(findings.map(({ checkId, status }) => ({ checkId, status }))).toEqual([
      { checkId: "spf-record", status: "fail" },
      { checkId: "spf-lookup-count", status: "skipped" },
      { checkId: "spf-address-space", status: "skipped" },
      { checkId: "spf-policy-strength", status: "skipped" },
    ]);
    expect(counts.get("absent.test|TXT")).toBe(1);
    expect(counts.get("absent.test|SPF")).toBe(1);
  });

  it("isolates SPF caches across concurrent domain assessment runs", async () => {
    const { counts, resolver } = createCountingResolver({
      "alpha.test|TXT": { data: ["v=spf1 ip4:192.0.2.0/24 -all"] },
      "beta.test|TXT": { data: ["v=spf1 ip4:198.51.100.0/25 ~all"] },
    });
    const registry = spfOnlyRegistry();

    const [alphaFindings, betaFindings] = await Promise.all([
      registry.run({ domain: "alpha.test", resolver }),
      registry.run({ domain: "beta.test", resolver }),
    ]);

    expect(alphaFindings.find(({ checkId }) => checkId === "spf-address-space")).toMatchObject({
      observed: "256 IPv4 and 0 IPv6 addresses statically enumerable",
    });
    expect(betaFindings.find(({ checkId }) => checkId === "spf-address-space")).toMatchObject({
      observed: "128 IPv4 and 0 IPv6 addresses statically enumerable",
    });
    expect(counts.get("alpha.test|TXT")).toBe(1);
    expect(counts.get("beta.test|TXT")).toBe(1);
  });
});
