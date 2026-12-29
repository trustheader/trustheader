import { describe, expect, it, vi } from "vitest";
import {
  decodePlatformSpfDataset,
  loadPlatformSourceIntelligence,
  PLATFORM_SPF_DATASET_PREFIX,
  type PlatformSpfDataset,
  recognizeKnownForwarderInfrastructure,
  refreshPlatformSourceIntelligence,
} from "../../src/enrichment/platform-refresh";
import { PLATFORM_SEEDS } from "../../src/enrichment/platform-seeds";
import { matchPlatformPrefix, type PlatformSeed } from "../../src/enrichment/sending-platforms";
import { resolveSourceEntityIdentity } from "../../src/features/sources/entities";
import { platformRemediationForEntity } from "../../src/reference-data/platform-remediation";
import {
  createSendingPlatformCatalogueAccessor,
  createSendingPlatformCatalogueSnapshot,
  promoteSendingPlatformCatalogue,
} from "../../src/reference-data/sending-platform-catalogue";
import type { SendingPlatformCatalogueSnapshot } from "../../src/reference-data/sending-platform-catalogue-contract";
import {
  VersionedDatasetCache,
  type VersionedR2Bucket,
  type VersionedR2ObjectBody,
  type VersionedR2PutOptions,
} from "../../src/reference-data/versioned-r2";
import type { Resolver } from "../../src/shared/resolver";

describe("global platform source-intelligence refresh", () => {
  it("reads production seed metadata through the catalogue accessor", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const load = vi.fn(() =>
      createSendingPlatformCatalogueSnapshot(
        [
          {
            entityKey: "catalogue:catalogue-platform",
            providerKey: "catalogue-platform",
            displayName: "Catalogue platform",
            category: "originating-platform" as const,
            spfInclude: "mail.catalogue.example.invalid",
            guidanceUrl: "https://example.invalid/catalogue-platform",
            source: {
              url: "https://example.invalid/catalogue-platform",
              licence: "AGPL-3.0-only",
              redistribution: "project-authored-metadata" as const,
              verifiedAt: "2026-08-28",
            },
          },
        ],
        "2026-08-28T12:00:00.000Z",
      ),
    );
    const query = vi.fn<Resolver["query"]>((name, type) =>
      Promise.resolve(
        type === "TXT" ? response(name, ["v=spf1 ip4:192.0.2.0/24 -all"]) : response(name, []),
      ),
    );

    const result = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver: { query },
      catalogue: { load },
      now: () => new Date("2026-08-28T12:00:00.000Z"),
    });

    expect(result).toMatchObject({ status: "created", platformCount: 1 });
    expect(load).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith("mail.catalogue.example.invalid", "TXT");
  });

  it.each(["::/0", "2001:db8::/32", "::1/128"])(
    "accepts a valid compressed IPv6 prefix: %s",
    (cidr) => {
      expect(() => decodePlatformSpfDataset(datasetBytes(cidr))).not.toThrow();
    },
  );

  it("decodes an older v1 snapshot with no guidance field as null", () => {
    const decoded = decodePlatformSpfDataset(datasetBytes("192.0.2.0/24"));

    expect(decoded.entries[0]?.guidanceUrl).toBeNull();
  });

  it.each([":2001:db8:0:0:0:0:0:1/128", "2001:db8:0:0:0:0:0:1:/128"])(
    "rejects a single leading or trailing IPv6 colon: %s",
    (cidr) => {
      expect(() => decodePlatformSpfDataset(datasetBytes(cidr))).toThrow(/invalid/u);
    },
  );

  it("re-verifies the seed catalogue at runtime and promotes one global snapshot", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const query = vi.fn<Resolver["query"]>((name, type) =>
      Promise.resolve(
        type === "TXT" ? response(name, ["v=spf1 ip4:192.0.2.0/24 -all"]) : response(name, []),
      ),
    );

    const result = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver: { query },
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });

    expect(result).toMatchObject({
      status: "created",
      platformCount: PLATFORM_SEEDS.length,
      candidateRejected: false,
    });
    expect(result.snapshot?.entries).toHaveLength(PLATFORM_SEEDS.length);
    expect(
      result.snapshot?.entries.find((entry) => entry.key === "google-workspace")?.guidanceUrl,
    ).toBe("https://knowledge.workspace.google.com/admin/security/set-up-dkim");
    expect(result.snapshot?.entries.every((entry) => entry.expansion.truncated.length === 0)).toBe(
      true,
    );
    expect(query).toHaveBeenCalledWith("_spf.google.com", "TXT");
    expect(query).toHaveBeenCalledWith("spf.protection.outlook.com", "TXT");
    expect(query).toHaveBeenCalledWith("_netblocks.mimecast.com", "TXT");

    expect([...bucket.objects.keys()]).toEqual([`${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`]);
    const stored = bucket.text(`${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`);
    expect(stored).not.toBeNull();
    expect(stored).not.toContain("tenant");
    expect(decodePlatformSpfDataset(new TextEncoder().encode(stored ?? "")).entries).toHaveLength(
      PLATFORM_SEEDS.length,
    );
  });

  it("attributes the six new sending platforms from promoted SPF evidence", async () => {
    const cases = [
      ["amazonses.com", "amazon-ses", "Amazon SES"],
      ["sendgrid.net", "sendgrid", "Twilio SendGrid"],
      ["mailgun.org", "mailgun", "Mailgun"],
      ["servers.mcsv.net", "mailchimp", "Mailchimp"],
      ["_spf.mlsend.com", "mailerlite", "MailerLite"],
      ["spf.brevo.com", "brevo", "Brevo"],
    ] as const;
    const zone = new Map<string, string>(
      cases.map(([hostname], index) => [hostname, `2001:db8:${index + 1}::/48`]),
    );
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const catalogue = createSendingPlatformCatalogueAccessor({
      bucket,
      cache: new VersionedDatasetCache<SendingPlatformCatalogueSnapshot>(),
    });
    const refreshedAt = "2026-12-29T00:00:00.000Z";
    await promoteSendingPlatformCatalogue({ bucket, refreshedAt });
    const result = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      catalogue,
      resolver: {
        query: (name, type) =>
          Promise.resolve(
            type === "TXT"
              ? response(name, [`v=spf1 ip6:${zone.get(name) ?? "2001:db8:ff::/48"} -all`])
              : response(name, []),
          ),
      },
      now: () => new Date(refreshedAt),
    });

    expect(result.status).toBe("created");
    const snapshot = await loadPlatformSourceIntelligence({ bucket, cache });
    if (snapshot === null) throw new Error("Promoted SPF snapshot is unavailable.");
    for (const [index, [hostname, key, name]] of cases.entries()) {
      const ip = `2001:db8:${index + 1}::1`;
      const matched = snapshot.entries.filter(
        (entry) => matchPlatformPrefix(ip, entry.expansion.prefixes) !== null,
      );
      expect(matched, name).toMatchObject([
        { key, category: "originating-platform", spfInclude: hostname },
      ]);
      const identity = resolveSourceEntityIdentity({
        ip,
        providerKey: matched[0]?.key ?? null,
        ptr: null,
        ptrConfirmed: false,
        asn: 64512,
        networkOperator: "Example network",
      });
      expect(identity, name).toEqual({
        key: `catalogue:${key}`,
        name,
        attribution: "catalogue",
        weak: false,
      });
      expect(platformRemediationForEntity(identity), name).toMatchObject({
        kind: "known",
        platformKey: key,
        name,
        sources: expect.arrayContaining([
          expect.objectContaining({ url: matched[0]?.guidanceUrl }),
        ]),
      });
    }
    expect(
      snapshot.entries.some(
        (entry) => matchPlatformPrefix("2001:db8:ffff::1", entry.expansion.prefixes) !== null,
      ),
    ).toBe(false);
  });

  it("retains the previous global snapshot when a DNS candidate is incomplete", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const platform = seed("refresh-platform", "mail.refresh.example.invalid");
    let online = true;
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name, type) => {
        if (!online) return Promise.reject(new Error("resolver offline"));
        return Promise.resolve(
          type === "TXT" ? response(name, ["v=spf1 ip4:192.0.2.0/24 -all"]) : response(name, []),
        );
      }),
    };

    const first = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [platform],
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });
    online = false;
    const retained = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [platform],
      now: () => new Date("2026-08-21T03:17:00.000Z"),
    });

    expect(first.status).toBe("created");
    expect(retained).toMatchObject({
      status: "retained",
      candidateRejected: true,
      snapshot: first.snapshot,
    });
    expect(bucket.putCalls).toEqual([`${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`]);
    expect(await loadPlatformSourceIntelligence({ bucket, cache })).toEqual(first.snapshot);
  });

  it("restores the N-1 pair when the candidate promotion fails", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const platform = seed("rollback-platform", "mail.rollback.example.invalid");
    let cidr = "192.0.2.0/24";
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name, type) =>
        Promise.resolve(
          type === "TXT" ? response(name, [`v=spf1 ip4:${cidr} -all`]) : response(name, []),
        ),
      ),
    };

    const first = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [platform],
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });
    cidr = "198.51.100.0/24";
    const second = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [platform],
      now: () => new Date("2026-08-21T03:17:00.000Z"),
    });
    bucket.failPutKey = `${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`;
    cidr = "203.0.113.0/24";

    await expect(
      refreshPlatformSourceIntelligence({
        bucket,
        cache,
        resolver,
        seeds: [platform],
        now: () => new Date("2026-08-22T03:17:00.000Z"),
      }),
    ).rejects.toThrow("injected put failure");

    expect(second.status).toBe("promoted");
    expect(
      decodePlatformSpfDataset(
        new TextEncoder().encode(
          bucket.text(`${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`) ?? "",
        ),
      ),
    ).toEqual(second.snapshot);
    expect(
      decodePlatformSpfDataset(
        new TextEncoder().encode(
          bucket.text(`${PLATFORM_SPF_DATASET_PREFIX}/previous.v1.bin`) ?? "",
        ),
      ),
    ).toEqual(first.snapshot);
  });

  it("is a daily global consumer: dynamic mechanisms are resolved again without a tenant key", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const platform = seed("dynamic-platform", "mail.dynamic.example.invalid");
    let address = "192.0.2.10";
    const query = vi.fn<Resolver["query"]>((name, type) => {
      if (type === "TXT") {
        return Promise.resolve(response(name, ["v=spf1 a -all"]));
      }
      if (type === "A") return Promise.resolve(response(name, [address], 1));
      return Promise.resolve(response(name, []));
    });
    const resolver: Resolver = { query };

    await expect(
      refreshPlatformSourceIntelligence({
        bucket,
        cache,
        resolver,
        seeds: [platform],
        now: () => new Date("2026-08-20T03:17:00.000Z"),
      }),
    ).resolves.toMatchObject({ status: "created" });
    address = "198.51.100.10";
    await expect(
      refreshPlatformSourceIntelligence({
        bucket,
        cache,
        resolver,
        seeds: [platform],
        now: () => new Date("2026-08-21T03:17:00.000Z"),
      }),
    ).resolves.toMatchObject({ status: "promoted" });

    expect(query.mock.calls.filter((call) => call[1] === "A")).toHaveLength(2);
    expect([...bucket.objects.keys()]).toEqual([
      `${PLATFORM_SPF_DATASET_PREFIX}/current.v1.bin`,
      `${PLATFORM_SPF_DATASET_PREFIX}/previous.v1.bin`,
    ]);
    expect([...bucket.objects.keys()].every((key) => !key.includes("tenant"))).toBe(true);
  });

  it("recognises known forwarding infrastructure with its runtime provenance", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const forwarder = {
      ...seed("forwarding-gateway", "mail.forwarder.example.invalid"),
      category: "security-gateway" as const,
    };
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name, type) =>
        Promise.resolve(
          type === "TXT" ? response(name, ["v=spf1 ip4:192.0.2.0/24 -all"]) : response(name, []),
        ),
      ),
    };

    await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [forwarder],
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });

    await expect(
      recognizeKnownForwarderInfrastructure("192.0.2.45", { bucket, cache }),
    ).resolves.toEqual({
      status: "matched",
      snapshotRefreshedAt: "2026-08-20T03:17:00.000Z",
      matches: [
        {
          platformKey: "forwarding-gateway",
          platformName: "Test platform",
          category: "security-gateway",
          matchedCidr: "192.0.2.0/24",
          prefixLength: 24,
          provenance: ["mail.forwarder.example.invalid"],
          dynamic: false,
          expansionRefreshedAt: "2026-08-20T03:17:00.000Z",
        },
      ],
    });
  });

  it("distinguishes unavailable intelligence from a completed non-match", async () => {
    const unavailableBucket = new MemoryR2Bucket();
    await expect(
      recognizeKnownForwarderInfrastructure("192.0.2.45", {
        bucket: unavailableBucket,
        cache: new VersionedDatasetCache<PlatformSpfDataset>(),
      }),
    ).resolves.toEqual({
      status: "unavailable",
      snapshotRefreshedAt: null,
      matches: [],
    });

    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver: {
        query: (name, type) =>
          Promise.resolve(
            type === "TXT"
              ? response(name, ["v=spf1 ip4:198.51.100.0/24 -all"])
              : response(name, []),
          ),
      },
      seeds: [
        {
          ...seed("forwarding-gateway", "mail.forwarder.example.invalid"),
          category: "security-gateway",
        },
      ],
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });

    await expect(
      recognizeKnownForwarderInfrastructure("192.0.2.45", { bucket, cache }),
    ).resolves.toEqual({
      status: "not-matched",
      snapshotRefreshedAt: "2026-08-20T03:17:00.000Z",
      matches: [],
    });
  });

  it("tolerates an individual platform DNS failure without discarding the whole global refresh", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<PlatformSpfDataset>();
    const healthy = seed("healthy-platform", "spf.healthy.example.invalid");
    const flaky = seed("flaky-platform", "spf.flaky.example.invalid");
    let flakyOnline = true;
    let healthyCidr = "192.0.2.0/24";
    const resolver: Resolver = {
      query: vi.fn<Resolver["query"]>((name, type) => {
        if (name === "spf.flaky.example.invalid" && !flakyOnline) {
          return Promise.reject(new Error("flaky DNS outage"));
        }
        if (type !== "TXT") return Promise.resolve(response(name, []));
        if (name === "spf.healthy.example.invalid") {
          return Promise.resolve(response(name, [`v=spf1 ip4:${healthyCidr} -all`]));
        }
        return Promise.resolve(response(name, ["v=spf1 ip4:198.51.100.0/24 -all"]));
      }),
    };

    const initial = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [healthy, flaky],
      now: () => new Date("2026-08-20T03:17:00.000Z"),
    });
    expect(initial.status).toBe("created");

    flakyOnline = false;
    healthyCidr = "203.0.113.0/24";
    const partialRefresh = await refreshPlatformSourceIntelligence({
      bucket,
      cache,
      resolver,
      seeds: [healthy, flaky],
      now: () => new Date("2026-08-21T03:17:00.000Z"),
    });

    expect(partialRefresh.status).toBe("promoted");
    expect(partialRefresh.candidateRejected).toBe(false);
    expect(partialRefresh.platformCount).toBe(2);
    expect(
      partialRefresh.snapshot?.entries.find((e) => e.key === "healthy-platform")?.expansion
        .prefixes[0]?.cidr,
    ).toBe("203.0.113.0/24");
    expect(
      partialRefresh.snapshot?.entries.find((e) => e.key === "flaky-platform")?.expansion
        .prefixes[0]?.cidr,
    ).toBe("198.51.100.0/24");
  });
});

function seed(key: string, spfInclude: string | null): PlatformSeed {
  return {
    key,
    name: "Test platform",
    category: "originating-platform",
    spfInclude,
    guidanceUrl: null,
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: {
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Test fixture authored for this repository.",
    },
  };
}

function datasetBytes(cidr: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      format: "platform-spf-v1",
      refreshedAt: "2026-08-20T03:17:00.000Z",
      entries: [
        {
          key: "forwarding-gateway",
          name: "Test platform",
          category: "security-gateway",
          spfInclude: "mail.forwarder.example.invalid",
          verifiedAtRuntime: true,
          expansion: {
            platformKey: "forwarding-gateway",
            refreshedAt: "2026-08-20T03:17:00.000Z",
            prefixes: [
              {
                cidr,
                provenance: ["mail.forwarder.example.invalid"],
                dynamic: false,
              },
            ],
            dynamic: false,
            truncated: [],
            macroOracleRequired: false,
            intentionalNoRanges: false,
          },
        },
      ],
    }),
  );
}

function response(name: string, data: readonly string[], type = 16) {
  return {
    transport: "json" as const,
    resolver: "primary" as const,
    message: {
      Status: 0,
      Answer: data.map((value) => ({
        name,
        type,
        TTL: 60,
        data: value,
      })),
    },
  };
}

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

class MemoryR2Bucket implements VersionedR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  readonly putCalls: string[] = [];
  failPutKey: string | null = null;
  private nextEtag = 1;

  get(key: string): Promise<VersionedR2ObjectBody | null> {
    const stored = this.objects.get(key);
    return Promise.resolve(
      stored === undefined
        ? null
        : {
            etag: stored.etag,
            bytes: () => Promise.resolve(stored.bytes.slice()),
          },
    );
  }

  put(
    key: string,
    value: Uint8Array,
    options: VersionedR2PutOptions = {},
  ): Promise<{ readonly etag: string } | null> {
    this.putCalls.push(key);
    if (this.failPutKey === key) {
      return Promise.reject(new Error("injected put failure"));
    }
    const current = this.objects.get(key);
    const onlyIf = conditional(options.onlyIf);
    if (onlyIf.etagMatches !== undefined && current?.etag !== onlyIf.etagMatches) {
      return Promise.resolve(null);
    }
    if (onlyIf.etagDoesNotMatch === "*" && current !== undefined) {
      return Promise.resolve(null);
    }
    const stored = {
      bytes: value.slice(),
      etag: `etag-${String(this.nextEtag)}`,
    };
    this.nextEtag += 1;
    this.objects.set(key, stored);
    return Promise.resolve({ etag: stored.etag });
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  text(key: string): string | null {
    const value = this.objects.get(key);
    return value === undefined ? null : new TextDecoder().decode(value.bytes);
  }
}

function conditional(value: VersionedR2PutOptions["onlyIf"]): {
  readonly etagMatches?: string;
  readonly etagDoesNotMatch?: string;
} {
  if (!(value instanceof Headers)) return value ?? {};
  const etagMatches = value.get("If-Match");
  const etagDoesNotMatch = value.get("If-None-Match");
  return {
    ...(etagMatches === null ? {} : { etagMatches }),
    ...(etagDoesNotMatch === null ? {} : { etagDoesNotMatch }),
  };
}
