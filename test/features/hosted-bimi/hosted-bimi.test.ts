import { describe, expect, it } from "vitest";

import {
  HOSTED_BIMI_LOGO_LIMIT_BYTES,
  hostedBimiDnsRecord,
  serveHostedBimiAsset,
  storeHostedBimiAsset,
  type HostedBimiAssetRecord,
  type HostedBimiRepository,
} from "../../../src/features/hosted-bimi";

const domain = "brand.example.invalid";
const validLogo =
  '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="100" height="100"/></svg>';

describe("hosted BIMI asset admission", () => {
  it("stores a bounded Tiny P/S logo only under the tenant-owned object key", async () => {
    const bucket = memoryBucket();
    const repository = memoryRepository();
    const result = await storeHostedBimiAsset({
      tenantId: "tenant-a",
      domain,
      kind: "logo",
      request: upload(validLogo, "image/svg+xml"),
      assets: bucket,
      repository,
    });

    expect(result).toMatchObject({ ok: true });
    expect([...bucket.objects.keys()]).toEqual([
      "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
    ]);
    expect(repository.records.get("tenant-a\u0000brand.example.invalid")?.logoSha256).toMatch(
      /^[a-f0-9]{64}$/u,
    );
  });

  it.each([
    [
      "an oversized SVG",
      `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>${"x".repeat(HOSTED_BIMI_LOGO_LIMIT_BYTES)}</title></svg>`,
      "image/svg+xml",
      "exceeds",
    ],
    [
      "a script-bearing SVG",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><script>alert(1)</script></svg>',
      "image/svg+xml",
      "not permitted",
    ],
    [
      "a wrong-profile SVG",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.1"><title>Brand</title></svg>',
      "image/svg+xml",
      "tiny-ps",
    ],
    [
      "a broken certificate chain",
      "-----BEGIN CERTIFICATE-----\nnot-base64\n-----END CERTIFICATE-----",
      "application/pem-certificate-chain",
      "unparseable",
    ],
  ])("rejects %s before it reaches storage", async (_caseName, body, contentType, reason) => {
    const bucket = memoryBucket();
    const result = await storeHostedBimiAsset({
      tenantId: "tenant-a",
      domain,
      kind: contentType === "image/svg+xml" ? "logo" : "certificate",
      request: upload(body, contentType),
      assets: bucket,
      repository: memoryRepository(),
    });

    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    expect(bucket.objects.size).toBe(0);
  });

  it("generates only HTTPS BIMI locations and never has a DNS writer", () => {
    expect(hostedBimiDnsRecord("https://public.example.invalid", domain)).toBe(
      "v=BIMI1; l=https://public.example.invalid/bimi/brand.example.invalid/logo.svg; a=https://public.example.invalid/bimi/brand.example.invalid/mark.pem",
    );
  });

  it("serves only a complete, unambiguous active tenant asset pair from the public path", async () => {
    const bucket = memoryBucket();
    const repository = memoryRepository();
    const record = repository.records.get("tenant-a\u0000brand.example.invalid");
    if (record === undefined) throw new Error("test setup failed");
    repository.records.set("tenant-a\u0000brand.example.invalid", {
      ...record,
      logoKey: "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      certificateKey: "hosted-bimi/tenant-a/brand.example.invalid/mark.pem",
    });
    bucket.objects.set(
      "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      new TextEncoder().encode(validLogo),
    );

    const response = await serveHostedBimiAsset({
      request: new Request("https://public.example.invalid/bimi/brand.example.invalid/logo.svg"),
      assets: bucket,
      repository,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/svg+xml");
    await expect(response?.text()).resolves.toBe(validLogo);
  });

  it("does not disclose an asset when more than one active tenant owns the same domain", async () => {
    const bucket = memoryBucket();
    const repository = memoryRepository();
    const record = repository.records.get("tenant-a\u0000brand.example.invalid");
    if (record === undefined) throw new Error("test setup failed");
    repository.records.set("tenant-a\u0000brand.example.invalid", {
      ...record,
      logoKey: "a",
      certificateKey: "b",
    });
    repository.records.set("tenant-b\u0000brand.example.invalid", {
      ...record,
      tenantId: "tenant-b",
      logoKey: "c",
      certificateKey: "d",
    });

    const response = await serveHostedBimiAsset({
      request: new Request("https://public.example.invalid/bimi/brand.example.invalid/logo.svg"),
      assets: bucket,
      repository,
    });

    expect(response?.status).toBe(404);
  });
});

function upload(body: string, contentType: string): Request {
  return new Request("https://app.example.invalid/upload", {
    method: "PUT",
    headers: { "content-type": contentType },
    body,
  });
}

function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key: string, value: ArrayBufferView) {
      objects.set(
        key,
        new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)),
      );
      return { key } as R2Object;
    },
    async get(key: string) {
      const value = objects.get(key);
      if (value === undefined) return null;
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(value);
            controller.close();
          },
        }),
        httpEtag: '"synthetic"',
      } as R2ObjectBody;
    },
  };
}

function memoryRepository(): HostedBimiRepository & {
  records: Map<string, HostedBimiAssetRecord>;
} {
  const records = new Map<string, HostedBimiAssetRecord>();
  const key = (tenantId: string, value: string) => `${tenantId}\u0000${value}`;
  records.set(key("tenant-a", domain), {
    tenantId: "tenant-a",
    domain,
    logoKey: null,
    certificateKey: null,
    logoSha256: null,
    certificateSha256: null,
  });
  return {
    records,
    find: async (tenantId, value) => records.get(key(tenantId, value)) ?? null,
    findPublic: async (value) => {
      const matches = [...records.values()].filter(
        (record) => record.domain === value && record.logoKey !== null,
      );
      return matches.length === 1 ? (matches[0] ?? null) : null;
    },
    save: async (record) => {
      records.set(key(record.tenantId, record.domain), record);
    },
  };
}
