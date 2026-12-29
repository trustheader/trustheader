import { describe, expect, it } from "vitest";
import { PLATFORM_SEEDS } from "../../src/enrichment/platform-seeds";
import { PLATFORM_REMEDIATIONS } from "../../src/reference-data/platform-remediation";

import {
  canonicalSendingPlatformCataloguePayload,
  createSendingPlatformCatalogueAccessor,
  createSendingPlatformCatalogueSnapshot,
  decodeSendingPlatformCatalogue,
  encodeSendingPlatformCatalogue,
  promoteSendingPlatformCatalogue,
  SENDING_PLATFORM_CATALOGUE_PREFIX,
  SENDING_PLATFORM_CATALOGUE_RECORDS,
} from "../../src/reference-data/sending-platform-catalogue";
import type { SendingPlatformCatalogueSnapshot } from "../../src/reference-data/sending-platform-catalogue-contract";
import {
  VersionedDatasetCache,
  type VersionedR2Bucket,
  type VersionedR2ObjectBody,
  type VersionedR2PutOptions,
} from "../../src/reference-data/versioned-r2";

describe("sending-platform catalogue", () => {
  it("accepts one-character DNS labels and rejects labels longer than 63 characters", async () => {
    const base = SENDING_PLATFORM_CATALOGUE_RECORDS[0];
    if (base === undefined) throw new Error("catalogue fixture is missing");

    await expect(
      createSendingPlatformCatalogueSnapshot(
        [{ ...base, spfInclude: "a.example" }],
        "2026-08-28T00:00:00.000Z",
      ),
    ).resolves.toMatchObject({ records: [{ spfInclude: "a.example" }] });
    await expect(
      createSendingPlatformCatalogueSnapshot(
        [{ ...base, spfInclude: `${"a".repeat(64)}.example` }],
        "2026-08-28T00:00:00.000Z",
      ),
    ).rejects.toThrow("record is invalid");
  });

  it("bundles only immutable project-authored metadata, not provider range data", () => {
    for (const record of SENDING_PLATFORM_CATALOGUE_RECORDS) {
      expect(record.source).toMatchObject({
        licence: "AGPL-3.0-only",
        redistribution: "project-authored-metadata",
      });
      expect(record.source.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(record.source.url).toMatch(/^https:\/\//u);
      expect(Object.isFrozen(record)).toBe(true);
      expect(Object.isFrozen(record.source)).toBe(true);
    }
  });

  it("keeps the promoted catalogue, source attribution seeds and remediation in step", () => {
    const keys = SENDING_PLATFORM_CATALOGUE_RECORDS.map((record) => record.providerKey).sort();
    expect(PLATFORM_SEEDS.map((seed) => seed.key).sort()).toEqual(keys);
    expect(Object.keys(PLATFORM_REMEDIATIONS).sort()).toEqual(keys);
    for (const record of SENDING_PLATFORM_CATALOGUE_RECORDS) {
      expect(PLATFORM_SEEDS.find(({ key }) => key === record.providerKey)).toMatchObject({
        name: record.displayName,
        category: record.category,
        spfInclude: record.spfInclude,
        guidanceUrl: record.guidanceUrl,
        publishedRangeSource: null,
        generalInfrastructureRanges: "excluded",
      });
      expect(PLATFORM_REMEDIATIONS[record.providerKey]?.name).toBe(record.displayName);
    }
  });

  it("uses one deterministic canonical payload and content version regardless of input order", async () => {
    const first = await createSendingPlatformCatalogueSnapshot(
      SENDING_PLATFORM_CATALOGUE_RECORDS,
      "2026-08-28T12:00:00.000Z",
    );
    const second = await createSendingPlatformCatalogueSnapshot(
      [...SENDING_PLATFORM_CATALOGUE_RECORDS].reverse(),
      "2026-08-29T12:00:00.000Z",
    );

    expect(canonicalSendingPlatformCataloguePayload(first.records)).toEqual(
      canonicalSendingPlatformCataloguePayload(second.records),
    );
    expect(first.versionKey).toBe(second.versionKey);
    expect(first.records.map((record) => record.providerKey)).toEqual(
      SENDING_PLATFORM_CATALOGUE_RECORDS.map(({ providerKey }) => providerKey).toSorted(
        (left, right) => left.localeCompare(right),
      ),
    );
  });

  it("rejects a record whose entity key or provider metadata does not match the frozen contract", async () => {
    const original = SENDING_PLATFORM_CATALOGUE_RECORDS[0];
    if (original === undefined) throw new Error("Seed catalogue is unexpectedly empty.");
    const malformed: typeof original = {
      ...original,
      entityKey: "catalogue:wrong-key" as const,
    };

    await expect(
      createSendingPlatformCatalogueSnapshot([malformed], "2026-08-28T12:00:00.000Z"),
    ).rejects.toThrow(/entity key/u);
  });

  it("promotes current/N-1 and the sole accessor falls back to the retained valid snapshot", async () => {
    const bucket = new MemoryR2Bucket();
    const cache = new VersionedDatasetCache<SendingPlatformCatalogueSnapshot>();
    const first = await promoteSendingPlatformCatalogue({
      bucket,
      cache,
      records: SENDING_PLATFORM_CATALOGUE_RECORDS,
      refreshedAt: "2026-08-28T12:00:00.000Z",
    });
    const changed = SENDING_PLATFORM_CATALOGUE_RECORDS.map((record) =>
      record.providerKey === "postmark"
        ? { ...record, guidanceUrl: "https://example.invalid/help" }
        : record,
    );
    const second = await promoteSendingPlatformCatalogue({
      bucket,
      cache,
      records: changed,
      refreshedAt: "2026-08-29T12:00:00.000Z",
    });

    expect(first.status).toBe("created");
    expect(second.status).toBe("promoted");
    expect([...bucket.objects.keys()]).toEqual([
      `${SENDING_PLATFORM_CATALOGUE_PREFIX}/current.v1.bin`,
      `${SENDING_PLATFORM_CATALOGUE_PREFIX}/previous.v1.bin`,
    ]);
    const accessor = createSendingPlatformCatalogueAccessor({
      bucket,
      cache: new VersionedDatasetCache<SendingPlatformCatalogueSnapshot>(),
    });
    expect((await accessor.load())?.versionKey).toBe(second.snapshot.versionKey);

    const currentKey = `${SENDING_PLATFORM_CATALOGUE_PREFIX}/current.v1.bin`;
    const corrupted = JSON.parse(
      new TextDecoder().decode(bucket.objects.get(currentKey)?.bytes ?? new Uint8Array()),
    ) as { versionKey: string };
    corrupted.versionKey = `sha256-v1:${"0".repeat(64)}`;
    bucket.replace(currentKey, new TextEncoder().encode(JSON.stringify(corrupted)));
    const fallback = createSendingPlatformCatalogueAccessor({
      bucket,
      cache: new VersionedDatasetCache<SendingPlatformCatalogueSnapshot>(),
    });
    expect((await fallback.load())?.versionKey).toBe(first.snapshot.versionKey);
  });

  it("rejects an encoded snapshot whose record shape is widened with a second provider identity", async () => {
    const snapshot = await createSendingPlatformCatalogueSnapshot(
      SENDING_PLATFORM_CATALOGUE_RECORDS,
      "2026-08-28T12:00:00.000Z",
    );
    const widened = JSON.parse(
      new TextDecoder().decode(encodeSendingPlatformCatalogue(snapshot)),
    ) as {
      records: Array<Record<string, unknown>>;
    };
    widened.records[0] = { ...widened.records[0], key: "duplicate-provider-identity" };

    expect(() =>
      decodeSendingPlatformCatalogue(new TextEncoder().encode(JSON.stringify(widened))),
    ).toThrow(/record shape/u);
  });
});

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

class MemoryR2Bucket implements VersionedR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  private nextEtag = 1;

  get(key: string): Promise<VersionedR2ObjectBody | null> {
    const stored = this.objects.get(key);
    return Promise.resolve(
      stored === undefined
        ? null
        : { etag: stored.etag, bytes: () => Promise.resolve(stored.bytes.slice()) },
    );
  }

  put(
    key: string,
    value: Uint8Array,
    options: VersionedR2PutOptions = {},
  ): Promise<{ readonly etag: string } | null> {
    const current = this.objects.get(key);
    const onlyIf = conditional(options.onlyIf);
    if (onlyIf.etagMatches !== undefined && current?.etag !== onlyIf.etagMatches) {
      return Promise.resolve(null);
    }
    if (onlyIf.etagDoesNotMatch === "*" && current !== undefined) return Promise.resolve(null);
    const stored = { bytes: value.slice(), etag: `etag-${String(this.nextEtag)}` };
    this.nextEtag += 1;
    this.objects.set(key, stored);
    return Promise.resolve({ etag: stored.etag });
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  replace(key: string, bytes: Uint8Array): void {
    const current = this.objects.get(key);
    if (current === undefined) throw new Error("Missing object to replace.");
    this.objects.set(key, { bytes, etag: current.etag });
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
