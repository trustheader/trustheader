import { describe, expect, it, vi } from "vitest";
import { PLATFORM_SEEDS } from "../../src/enrichment/platform-seeds";
import {
  expandPlatformSpf,
  matchPlatformPrefix,
  type PlatformSeed,
  refreshPlatformSpf,
} from "../../src/enrichment/sending-platforms";
import type { Resolver } from "../../src/shared/resolver";
import { withWireTxt } from "../fixtures/dns/txt";

describe("sending-platform SPF expansion", () => {
  it("detects a platform prefix from unquoted resolver TXT rdata", async () => {
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>(() =>
        Promise.resolve(response(["v=spf1 ip4:192.0.2.0/24 -all"])),
      ),
    };

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
    });

    expect(result.prefixes).toEqual([
      {
        cidr: "192.0.2.0/24",
        provenance: ["mail.example.invalid"],
        dynamic: false,
      },
    ]);
  });

  it("concatenates split TXT character-strings without inserting a space", async () => {
    const resolver = withWireTxt(
      { query: () => Promise.resolve(response([])) },
      "mail.example.invalid",
      ["v=spf1 ip4:192.0.", "2.0/24 -all"],
    );

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
    });

    expect(result.prefixes).toEqual([
      {
        cidr: "192.0.2.0/24",
        provenance: ["mail.example.invalid"],
        dynamic: false,
      },
    ]);
  });

  it("uses the observed IP as a reversed macro oracle instead of treating it as enumerable", async () => {
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name) =>
        Promise.resolve(
          name === "2.0.0.192.oracle.example.invalid"
            ? response(["v=spf1 ip4:192.0.2.0/24 -all"])
            : response(["v=spf1 include:%{ir}.oracle.example.invalid -all"]),
        ),
      ),
    };

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
      observedIp: "192.0.0.2",
    });

    expect(result.macroOracleRequired).toBe(true);
    expect(result.prefixes).toContainEqual({
      cidr: "192.0.2.0/24",
      provenance: ["mail.example.invalid", "2.0.0.192.oracle.example.invalid"],
      dynamic: false,
    });
  });

  it.each([
    ["%{i2r.}", "0.192.oracle.example.invalid"],
    ["%{I2R.}", "0.192.oracle.example.invalid"],
  ])(
    "applies the valid %s i-macro transformer before the oracle lookup",
    async (macro, expectedName) => {
      const query = vi.fn<Resolver["query"]>((name) =>
        Promise.resolve(
          name === expectedName
            ? response(["v=spf1 ip4:192.0.2.0/24 -all"])
            : response([`v=spf1 include:${macro}.oracle.example.invalid -all`]),
        ),
      );
      const resolver: Resolver = {
        query,
      };

      const result = await expandPlatformSpf(seed("mail.example.invalid"), {
        resolver,
        observedIp: "192.0.2.1",
      });

      expect(result.prefixes).toHaveLength(1);
      expect(query).toHaveBeenCalledWith(expectedName, "TXT");
    },
  );

  it("expands an IPv6 i macro to exactly 32 nibbles before reversal", async () => {
    const expanded = "1.0.b.c.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2";
    const expectedName = `${expanded}.oracle.example.invalid`;
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        name === expectedName
          ? response(["v=spf1 ip6:2001:db8::/32 -all"])
          : response(["v=spf1 include:%{ir}.oracle.example.invalid -all"]),
      ),
    );
    const resolver: Resolver = {
      query,
    };

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
      observedIp: "2001:db8::cb01",
    });

    expect(expanded.split(".")).toHaveLength(32);
    expect(result.prefixes).toHaveLength(1);
    expect(query).toHaveBeenCalledWith(expectedName, "TXT");
  });

  it("rejects a zero-valued i-macro part transformer without querying it", async () => {
    const query = vi
      .fn<Resolver["query"]>()
      .mockResolvedValueOnce(response(["v=spf1 include:%{i0}.oracle.example.invalid -all"]))
      .mockRejectedValue(new Error("Unexpected transformed lookup"));
    const resolver: Resolver = { query };

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
      observedIp: "192.0.2.1",
    });

    expect(result.truncated).toContain("invalid-record");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("marks a cycle and a lookup-budget exhaustion as explicit truncation", async () => {
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name) =>
        Promise.resolve(
          response([
            name === "first.example.invalid"
              ? "v=spf1 include:second.example.invalid -all"
              : "v=spf1 include:first.example.invalid -all",
          ]),
        ),
      ),
    };

    await expect(
      expandPlatformSpf(seed("first.example.invalid"), { resolver }),
    ).resolves.toMatchObject({ truncated: ["cycle"] });
    await expect(
      expandPlatformSpf(seed("first.example.invalid"), {
        resolver,
        lookupBudget: 1,
      }),
    ).resolves.toMatchObject({ truncated: ["lookup-budget"] });
  });

  it("chooses the most-specific matching prefix and retains its tree provenance", () => {
    expect(
      matchPlatformPrefix("192.0.2.42", [
        {
          cidr: "192.0.0.0/16",
          provenance: ["shared.example.invalid"],
          dynamic: false,
        },
        {
          cidr: "192.0.2.0/24",
          provenance: ["mail.example.invalid"],
          dynamic: false,
        },
      ]),
    ).toEqual({
      prefix: {
        cidr: "192.0.2.0/24",
        provenance: ["mail.example.invalid"],
        dynamic: false,
      },
      prefixLength: 24,
    });
  });

  it.each([
    ["192.0.2.42", "192.0.2.0"],
    ["192.0.2.42", "192.0.2.0/"],
    ["128.0.0.42", "128.0.0.0/33"],
    ["192.0.2.42", "192.0.2.0/-1"],
    ["192.0.2.42", "192.0.2.0/24/extra"],
    ["2001:db8::1", "2001:db8::/129"],
  ])("rejects invalid or missing CIDR prefix length %s in %s", (address, cidr) => {
    expect(
      matchPlatformPrefix(address, [
        { cidr, provenance: ["mail.example.invalid"], dynamic: false },
      ]),
    ).toBeNull();
  });

  it("distinguishes an absent SPF record from an invalid one", async () => {
    const absent = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver: { query: vi.fn(() => Promise.resolve(response([]))) },
    });
    const invalid = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver: {
        query: vi.fn(() => Promise.resolve(response(["v=spf1 ip4:not-an-ip -all"]))),
      },
    });

    expect(absent.truncated).toEqual(["no-record"]);
    expect(invalid.truncated).toEqual(["invalid-record"]);
  });

  it("does not follow redirect when an all mechanism already terminates evaluation", async () => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        response([
          name === "mail.example.invalid"
            ? "v=spf1 -all redirect=ranges.example.invalid"
            : "v=spf1 ip4:192.0.2.0/24 -all",
        ]),
      ),
    );
    const resolver: Resolver = {
      query,
    };

    const result = await expandPlatformSpf(seed("mail.example.invalid"), {
      resolver,
    });

    expect(result.prefixes).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("preserves cidr4 and cidr6 prefix lengths on a: and mx: mechanisms", async () => {
    const query = vi.fn<Resolver["query"]>((name, type) => {
      if (name === "mail.example.invalid" && type === "TXT") {
        return Promise.resolve(
          response(["v=spf1 a:out.example.invalid/24 mx:mx.example.invalid/25//64 -all"]),
        );
      }
      if (name === "out.example.invalid" && type === "A") {
        return Promise.resolve({
          transport: "json" as const,
          resolver: "primary" as const,
          message: { Status: 0, Answer: [{ name, type: 1, TTL: 300, data: "192.0.2.42" }] },
        });
      }
      if (name === "mx.example.invalid" && type === "MX") {
        return Promise.resolve({
          transport: "json" as const,
          resolver: "primary" as const,
          message: {
            Status: 0,
            Answer: [{ name, type: 15, TTL: 300, data: "10 smtp.example.invalid." }],
          },
        });
      }
      if (name === "smtp.example.invalid" && type === "A") {
        return Promise.resolve({
          transport: "json" as const,
          resolver: "primary" as const,
          message: { Status: 0, Answer: [{ name, type: 1, TTL: 300, data: "198.51.100.130" }] },
        });
      }
      if (name === "smtp.example.invalid" && type === "AAAA") {
        return Promise.resolve({
          transport: "json" as const,
          resolver: "primary" as const,
          message: { Status: 0, Answer: [{ name, type: 28, TTL: 300, data: "2001:db8:1:2::99" }] },
        });
      }
      return Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: { Status: 0, Answer: [] },
      });
    });

    const result = await expandPlatformSpf(seed("mail.example.invalid"), { resolver: { query } });
    expect(result.prefixes.map((p) => p.cidr)).toEqual([
      "192.0.2.0/24",
      "198.51.100.128/25",
      "2001:db8:1:2::/64",
    ]);
  });

  it("keeps seed metadata as contributed data with no unlicensed range dataset", () => {
    expect(
      PLATFORM_SEEDS.some(
        (seed) =>
          seed.spfInclude === null &&
          seed.category === "originating-platform" &&
          seed.publishedRangeSource === null &&
          seed.sourceMetadata.licenceCompatible,
      ),
    ).toBe(true);
    expect(PLATFORM_SEEDS.some((seed) => seed.category === "security-gateway")).toBe(true);
    expect(PLATFORM_SEEDS.find((seed) => seed.key === "mimecast")?.spfInclude).toBe(
      "_netblocks.mimecast.com",
    );
    expect(PLATFORM_SEEDS.find((seed) => seed.key === "google-workspace")?.guidanceUrl).toBe(
      "https://knowledge.workspace.google.com/admin/security/set-up-dkim",
    );
    expect(PLATFORM_SEEDS.find((seed) => seed.key === "microsoft-365")?.guidanceUrl).toBe(
      "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure",
    );
    expect(PLATFORM_SEEDS.find((seed) => seed.key === "postmark")?.guidanceUrl).toBeNull();
    for (const seed of PLATFORM_SEEDS) {
      if (seed.guidanceUrl !== null) {
        expect(seed.sourceMetadata.note).toContain(seed.guidanceUrl);
        expect(seed.sourceMetadata.licenceCompatible).toBe(true);
      }
    }
  });

  it("retains the last global snapshot when a daily refresh is truncated", async () => {
    const previous = {
      platformKey: "test-platform",
      refreshedAt: "2026-08-19T00:00:00.000Z",
      prefixes: [
        {
          cidr: "192.0.2.0/24",
          provenance: ["mail.example.invalid"],
          dynamic: false,
        },
      ],
      dynamic: false,
      truncated: [],
      macroOracleRequired: false,
      intentionalNoRanges: false,
    } as const;
    const store = {
      read: vi.fn(() => Promise.resolve(previous)),
      write: vi.fn(() => Promise.resolve()),
    };

    const result = await refreshPlatformSpf(seed("mail.example.invalid"), store, {
      resolver: {
        query: vi.fn<Resolver["query"]>(() => Promise.reject(new Error("offline"))),
      },
    });

    expect(result).toEqual({ snapshot: previous, refreshed: false });
    expect(store.write).not.toHaveBeenCalled();
  });

  it("writes an intentional empty snapshot for a seed configured without SPF ranges", async () => {
    const store = {
      read: vi.fn(() => Promise.resolve(null)),
      write: vi.fn(() => Promise.resolve()),
    };
    const resolver = { query: vi.fn<Resolver["query"]>() };

    const result = await refreshPlatformSpf(seed(null), store, { resolver });

    expect(result).toMatchObject({
      refreshed: true,
      snapshot: { prefixes: [], intentionalNoRanges: true },
    });
    expect(resolver.query).not.toHaveBeenCalled();
    expect(store.write).toHaveBeenCalledOnce();
  });

  it("retains the last snapshot when a configured SPF expansion unexpectedly yields no ranges", async () => {
    const previous = {
      platformKey: "test-platform",
      refreshedAt: "2026-08-19T00:00:00.000Z",
      prefixes: [
        {
          cidr: "192.0.2.0/24",
          provenance: ["mail.example.invalid"],
          dynamic: false,
        },
      ],
      dynamic: false,
      truncated: [],
      macroOracleRequired: false,
      intentionalNoRanges: false,
    } as const;
    const store = {
      read: vi.fn(() => Promise.resolve(previous)),
      write: vi.fn(() => Promise.resolve()),
    };

    const result = await refreshPlatformSpf(seed("mail.example.invalid"), store, {
      resolver: {
        query: vi.fn(() => Promise.resolve(response(["v=spf1 -all"]))),
      },
    });

    expect(result).toEqual({ snapshot: previous, refreshed: false });
    expect(store.write).not.toHaveBeenCalled();
  });
});

function seed(spfInclude: string | null): PlatformSeed {
  return {
    key: "test-platform",
    name: "Test platform",
    category: "originating-platform",
    spfInclude,
    guidanceUrl: null,
    confidence: "verified-at-runtime",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: {
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Test fixture authored for this repository.",
    },
  };
}

function response(txt: readonly string[]) {
  return {
    transport: "json" as const,
    resolver: "primary" as const,
    message: {
      Status: 0,
      Answer: txt.map((data) => ({
        name: "mail.example.invalid.",
        type: 16,
        TTL: 60,
        data,
      })),
    },
  };
}
