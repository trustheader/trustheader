import { describe, expect, it } from "vitest";
import { withWireTxt, wireTxtAnswer } from "../../../fixtures/dns/txt";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";
import organisationalDomainCheck, {
  compareDiscoveryWithPsl,
  summarizeDiscoveryMethods,
  treeWalkTargets,
  walkDmarcTree,
} from "../../../../src/assessment/checks/dmarc/discovery";

describe("RFC 9989 DMARC tree walk", () => {
  it("truncates a deep name to seven labels after the initial query and caps at eight", async () => {
    const domain = "a.b.c.d.e.f.g.h.i.j.mail.example.com";
    const resolver = mappedResolver({});

    const result = await walkDmarcTree(domain, resolver);

    expect(result.queryNames).toEqual([
      "_dmarc.a.b.c.d.e.f.g.h.i.j.mail.example.com",
      "_dmarc.g.h.i.j.mail.example.com",
      "_dmarc.h.i.j.mail.example.com",
      "_dmarc.i.j.mail.example.com",
      "_dmarc.j.mail.example.com",
      "_dmarc.mail.example.com",
      "_dmarc.example.com",
      "_dmarc.com",
    ]);
    expect(resolver.queries).toHaveLength(8);
    expect(result.stoppedBy).toBe("query-cap");
  });

  it("also removes one label when the starting name has exactly eight labels", () => {
    expect(treeWalkTargets("a.b.c.d.e.f.g.example")).toEqual([
      "a.b.c.d.e.f.g.example",
      "b.c.d.e.f.g.example",
      "c.d.e.f.g.example",
      "d.e.f.g.example",
      "e.f.g.example",
      "f.g.example",
      "g.example",
      "example",
    ]);
  });

  it("stops at psd=n and selects that domain as the organisational domain", async () => {
    const resolver = mappedResolver({
      "_dmarc.mail.example.test": ["v=DMARC1; p=reject; psd=n"],
    });

    const result = await walkDmarcTree("a.mail.example.test", resolver);

    expect(result.queryNames).toEqual(["_dmarc.a.mail.example.test", "_dmarc.mail.example.test"]);
    expect(result.stoppedBy).toBe("psd-n");
    expect(result.organisationalDomain).toBe("mail.example.test");
    expect(result.policyDomain).toBe("mail.example.test");
  });

  it("stops at psd=y and selects the domain one label below it", async () => {
    const resolver = mappedResolver({
      "_dmarc.example.test": ["v=DMARC1; p=none; psd=y"],
    });

    const result = await walkDmarcTree("a.mail.example.test", resolver);

    expect(result.stoppedBy).toBe("psd-y");
    expect(result.organisationalDomain).toBe("mail.example.test");
  });

  it("selects the shortest valid record for organisation but the longest for policy", async () => {
    const resolver = mappedResolver({
      "_dmarc.mail.example.test": ["v=DMARC1; p=reject"],
      "_dmarc.example.test": ["v=DMARC1; p=quarantine"],
    });

    const result = await walkDmarcTree("a.mail.example.test", resolver);

    expect(result.policyDomain).toBe("mail.example.test");
    expect(result.policyRecord?.effectivePolicy).toBe("reject");
    expect(result.organisationalDomain).toBe("example.test");
  });

  it("discards multiple records at one target and continues the walk", async () => {
    const resolver = mappedResolver({
      "_dmarc.a.example.test": ["v=DMARC1; p=reject", "v=DMARC1; p=none"],
      "_dmarc.example.test": ["v=DMARC1; p=quarantine; psd=n"],
    });

    const result = await walkDmarcTree("a.example.test", resolver);

    expect(result.ambiguousDomains).toEqual(["a.example.test"]);
    expect(result.policyDomain).toBe("example.test");
    expect(result.policyRecord?.effectivePolicy).toBe("quarantine");
  });

  it("skips syntactically invalid DMARC records during the tree walk instead of stopping on them", async () => {
    const resolver = mappedResolver({
      "_dmarc.sub.example.test": ["v=DMARC1; p=bogus; psd=n"],
      "_dmarc.example.test": ["v=DMARC1; p=reject; psd=n"],
    });

    const result = await walkDmarcTree("sub.example.test", resolver);

    expect(result.recordLocations.map(({ domain }) => domain)).toEqual(["example.test"]);
    expect(result.organisationalDomain).toBe("example.test");
    expect(result.policyDomain).toBe("example.test");
    expect(result.policyRecord?.effectivePolicy).toBe("reject");
  });

  it("falls back to the subject when the walk finds no policy records", async () => {
    const result = await walkDmarcTree("unconfigured.example.test", mappedResolver({}));

    expect(result.policyDomain).toBeNull();
    expect(result.organisationalDomain).toBe("unconfigured.example.test");
  });

  it("does not misreport a transient DNS response as a missing policy", async () => {
    const resolver = mappedResolver(
      {
        "_dmarc.example.test": ["v=DMARC1; p=reject; psd=n"],
      },
      ["_dmarc.mail.example.test"],
    );

    const result = await walkDmarcTree("mail.example.test", resolver);

    expect(result.conclusive).toBe(false);
    expect(result.failures).toEqual([
      {
        domain: "mail.example.test",
        queryName: "_dmarc.mail.example.test",
        reason: "dns-error",
      },
    ]);
    expect(result.policyDomain).toBe("example.test");
    expect(result.organisationalDomain).toBe("example.test");
    expect(result.queryNames).toEqual(["_dmarc.mail.example.test", "_dmarc.example.test"]);
  });

  it("treats an out-of-range wire TXT length as an inconclusive lookup", async () => {
    const resolver = withWireTxt(
      mappedResolver({}),
      "_dmarc.example.test",
      ["v=DMARC1; p=reject"],
      async (query, chunks) => {
        const bytes = await wireTxtAnswer(query, chunks).arrayBuffer();
        new Uint8Array(bytes)[query.byteLength + 12] = 255;
        return new Response(bytes);
      },
    );

    const result = await walkDmarcTree("example.test", resolver);

    expect(result.conclusive).toBe(false);
    expect(result.failures).toEqual([
      {
        domain: "example.test",
        queryName: "_dmarc.example.test",
        reason: "dns-error",
      },
    ]);
  });
});

describe("legacy discovery comparison and receiver migration reporting", () => {
  it("surfaces an organisational-domain divergence", () => {
    expect(compareDiscoveryWithPsl("division.example.test", "example.test")).toEqual({
      treeWalkOrganisationalDomain: "division.example.test",
      pslOrganisationalDomain: "example.test",
      diverges: true,
    });
    expect(compareDiscoveryWithPsl("example.test", "example.test").diverges).toBe(false);
  });

  it("tracks psl and treewalk report evidence per receiver", () => {
    expect(
      summarizeDiscoveryMethods([
        { receiver: "receiver-b", discoveryMethod: "treewalk" },
        { receiver: "receiver-a", discoveryMethod: "psl" },
        { receiver: "receiver-a", discoveryMethod: "treewalk" },
        { receiver: "receiver-a", discoveryMethod: "treewalk" },
      ]),
    ).toEqual([
      { receiver: "receiver-a", psl: 1, treewalk: 2, total: 3 },
      { receiver: "receiver-b", psl: 0, treewalk: 1, total: 1 },
    ]);
  });
});

describe("organisational-domain check plugin", () => {
  it("uses the permanent check ID with no prerequisite", async () => {
    const resolver = mappedResolver({
      "_dmarc.example.test": ["v=DMARC1; p=reject; psd=n"],
    });

    const finding = await organisationalDomainCheck.check.run({
      domain: "mail.example.test",
      resolver,
    });

    expect(organisationalDomainCheck.check.id).toBe("dmarc-organisational-domain");
    expect(organisationalDomainCheck.prerequisites).toEqual([]);
    expect(finding.status).toBe("skipped");
    expect(finding.observed).toContain("example.test");
    expect(finding.detail).toContain("not asserted as a pass");
  });

  it("surfaces divergence against an injected immutable public-suffix index", async () => {
    const resolver = mappedResolver({
      "_dmarc.division.example.test": ["v=DMARC1; p=reject; psd=n"],
    });

    const finding = await organisationalDomainCheck.check.run({
      domain: "division.example.test",
      resolver,
      publicSuffixIndex: {
        ruleCount: 1,
        organisationalDomain: () => "example.test",
      },
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("divergence is surfaced explicitly");
    expect(finding.detail).toContain("example.test");
  });

  it("treats a corrupt injected suffix index as an unavailable comparison", async () => {
    const resolver = mappedResolver({
      "_dmarc.example.test": ["v=DMARC1; p=reject; psd=n"],
    });

    const finding = await organisationalDomainCheck.check.run({
      domain: "mail.example.test",
      resolver,
      publicSuffixIndex: {
        ruleCount: 1,
        organisationalDomain: () => {
          throw new Error("corrupt index");
        },
      },
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("comparison was skipped");
  });

  it("reports a partial walk as error while retaining ancestor evidence", async () => {
    const resolver = mappedResolver(
      {
        "_dmarc.example.test": ["v=DMARC1; p=reject; psd=n"],
      },
      ["_dmarc.mail.example.test"],
    );

    const finding = await organisationalDomainCheck.check.run({
      domain: "mail.example.test",
      resolver,
    });

    expect(finding.status).toBe("error");
    expect(finding.observed).toContain("example.test");
    expect(finding.observed).toContain("partial");
    expect(finding.detail).toContain("_dmarc.mail.example.test");
    expect(finding.detail).toContain("ancestor evidence was retained");
  });
});

function mappedResolver(
  records: Readonly<Record<string, readonly string[]>>,
  failingNames: readonly string[] = [],
): Resolver & { queries: string[] } {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      if (failingNames.includes(name)) {
        return Promise.resolve({
          transport: "json",
          resolver: "primary",
          message: { Status: 2, Answer: [] },
        });
      }
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: {
          Status: 0,
          Answer: (records[name] ?? []).map((record) => ({
            name,
            type: 16,
            TTL: 300,
            data: record,
          })),
        },
      });
    },
  };
}
